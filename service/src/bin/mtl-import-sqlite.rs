//! Offline, all-or-nothing import. Never print database errors or row contents.
use mtl_service::{INITIAL_CASH, audit, curve, pg, pg_audit};
use postgres::{
    GenericClient,
    binary_copy::BinaryCopyInWriter,
    types::{ToSql, Type},
};
use rusqlite::{Connection, OpenFlags, types::ValueRef};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path, time::Instant};
type Result<T> = audit::AuditResult<T>;
struct Table {
    name: &'static str,
    columns: &'static str,
    order: &'static str,
    identity: Option<&'static str>,
}
const TABLES: &[Table] = &[
    Table {
        name: "accounts",
        columns: "id,token_hash,cash,created_at",
        order: "id COLLATE {binary}",
        identity: None,
    },
    Table {
        name: "markets",
        columns: "symbol,name,genre,supply,reserve",
        order: "symbol COLLATE {binary}",
        identity: None,
    },
    Table {
        name: "holdings",
        columns: "account_id,symbol,quantity",
        order: "account_id COLLATE {binary},symbol COLLATE {binary}",
        identity: None,
    },
    Table {
        name: "profiles",
        columns: "account_id,display_name,bio",
        order: "account_id COLLATE {binary}",
        identity: None,
    },
    Table {
        name: "artists",
        columns: "symbol,owner_id,username,description,bio,image_url,website_url,music_url,is_demo,registration_json,created_at,featured_release_id",
        order: "symbol COLLATE {binary}",
        identity: None,
    },
    Table {
        name: "follows",
        columns: "account_id,symbol,created_at",
        order: "account_id COLLATE {binary},symbol COLLATE {binary}",
        identity: None,
    },
    Table {
        name: "trades",
        columns: "id,seq,account_id,idempotency_key,request_json,symbol,side,quantity,gross_lamports,fee_lamports,total_lamports,created_at",
        order: "seq",
        identity: Some("seq"),
    },
    Table {
        name: "releases",
        columns: "id,seq,symbol,title,description,preview_url,created_at,idempotency_key,request_json",
        order: "seq",
        identity: Some("seq"),
    },
    Table {
        name: "trade_audit",
        columns: "account_id,sequence,trade_id,previous_hash,entry_hash",
        order: "account_id COLLATE {binary},sequence",
        identity: None,
    },
    Table {
        name: "analytics_outbox",
        columns: "sequence,event_id,schema_version,event_type,occurred_at_ms,payload_json,published_at_ms,publish_attempts",
        order: "sequence",
        identity: Some("sequence"),
    },
];
impl Table {
    fn select(&self, sqlite: bool) -> String {
        let columns = if sqlite && self.identity == Some("seq") {
            self.columns.replace(",seq,", ",rowid AS seq,")
        } else {
            self.columns.to_owned()
        };
        let order = self
            .order
            .replace("{binary}", if sqlite { "BINARY" } else { "\"C\"" });
        format!("SELECT {columns} FROM {} ORDER BY {order}", self.name)
    }
}
#[derive(Debug, PartialEq, Serialize)]
enum Cell {
    Null,
    Integer(i64),
    Text(String),
}
impl Cell {
    fn integer(&self) -> Result<i64> {
        if let Self::Integer(value) = self {
            Ok(*value)
        } else {
            Err("expected integer".into())
        }
    }
    fn text(&self) -> Result<&str> {
        if let Self::Text(value) = self {
            Ok(value)
        } else {
            Err("expected text".into())
        }
    }
}
fn sqlite_row(row: &rusqlite::Row<'_>, count: usize) -> Result<Vec<Cell>> {
    (0..count)
        .map(|index| {
            Ok(match row.get_ref(index)? {
                ValueRef::Null => Cell::Null,
                ValueRef::Integer(value) => Cell::Integer(value),
                ValueRef::Text(value) => Cell::Text(std::str::from_utf8(value)?.to_owned()),
                _ => return Err("unexpected SQLite storage type".into()),
            })
        })
        .collect()
}
fn postgres_row(row: &postgres::Row) -> Result<Vec<Cell>> {
    row.columns()
        .iter()
        .enumerate()
        .map(|(index, column)| {
            Ok(match *column.type_() {
                Type::TEXT => row
                    .try_get::<_, Option<String>>(index)?
                    .map(Cell::Text)
                    .unwrap_or(Cell::Null),
                Type::INT8 => row
                    .try_get::<_, Option<i64>>(index)?
                    .map(Cell::Integer)
                    .unwrap_or(Cell::Null),
                Type::INT4 => row
                    .try_get::<_, Option<i32>>(index)?
                    .map(|v| Cell::Integer(v.into()))
                    .unwrap_or(Cell::Null),
                Type::BOOL => row
                    .try_get::<_, Option<bool>>(index)?
                    .map(|v| Cell::Integer(i64::from(v)))
                    .unwrap_or(Cell::Null),
                _ => return Err("unexpected PostgreSQL type".into()),
            })
        })
        .collect()
}
fn parameter(cell: &Cell, kind: &Type) -> Result<Box<dyn ToSql + Sync>> {
    Ok(match *kind {
        Type::TEXT => Box::new(if *cell == Cell::Null {
            None
        } else {
            Some(cell.text()?.to_owned())
        }),
        Type::INT8 => Box::new(if *cell == Cell::Null {
            None
        } else {
            Some(cell.integer()?)
        }),
        Type::INT4 => Box::new(if *cell == Cell::Null {
            None
        } else {
            Some(i32::try_from(cell.integer()?)?)
        }),
        Type::BOOL => Box::new(match cell.integer()? {
            0 => false,
            1 => true,
            _ => return Err("invalid boolean".into()),
        }),
        _ => return Err("unexpected parameter type".into()),
    })
}
#[derive(Debug, PartialEq)]
struct Snapshot {
    tables: BTreeMap<&'static str, (u64, Vec<u8>)>,
    cash: i128,
    fees: i128,
    reserves: i128,
}
#[derive(Default)]
struct Scan {
    tables: BTreeMap<&'static str, (u64, Vec<u8>)>,
    cash: i128,
    fees: i128,
    markets: BTreeMap<String, (i64, i64)>,
    holdings: BTreeMap<String, i128>,
}
fn add(total: &mut i128, value: i64) -> Result<()> {
    if value < 0 {
        return Err("negative accounting value".into());
    }
    *total = total
        .checked_add(value.into())
        .ok_or("accounting overflow")?;
    Ok(())
}
impl Scan {
    fn row(&mut self, table: &Table, row: &[Cell]) -> Result<()> {
        match table.name {
            "accounts" => add(&mut self.cash, row[2].integer()?)?,
            "trades" => add(&mut self.fees, row[9].integer()?)?,
            "markets" => {
                self.markets.insert(
                    row[0].text()?.to_owned(),
                    (row[3].integer()?, row[4].integer()?),
                );
            }
            "holdings" => add(
                self.holdings.entry(row[1].text()?.to_owned()).or_default(),
                row[2].integer()?,
            )?,
            _ => {}
        }
        Ok(())
    }
    fn finish(self) -> Result<Snapshot> {
        let mut reserves = 0;
        for (symbol, (supply, reserve)) in &self.markets {
            if self.holdings.get(symbol).copied().unwrap_or(0) != i128::from(*supply) {
                return Err("holdings do not match market supply".into());
            }
            if curve::buy_cost(0, u64::try_from(*supply)?) != Some(u64::try_from(*reserve)?) {
                return Err("reserve does not match curve area".into());
            }
            add(&mut reserves, *reserve)?;
        }
        if self
            .holdings
            .keys()
            .any(|symbol| !self.markets.contains_key(symbol))
        {
            return Err("holding without market".into());
        }
        let issued = i128::from(self.tables["accounts"].0)
            .checked_mul(i128::from(INITIAL_CASH))
            .ok_or("issued overflow")?;
        let accounted = self
            .cash
            .checked_add(reserves)
            .and_then(|v| v.checked_add(self.fees))
            .ok_or("accounting overflow")?;
        if issued != accounted {
            return Err("practice SOL accounting mismatch".into());
        }
        Ok(Snapshot {
            tables: self.tables,
            cash: self.cash,
            fees: self.fees,
            reserves,
        })
    }
}
fn hash_row(hash: &mut Sha256, row: &[Cell]) -> Result<()> {
    let bytes = serde_json::to_vec(row)?;
    hash.update((bytes.len() as u64).to_be_bytes());
    hash.update(bytes);
    Ok(())
}
fn scan_sqlite(db: &Connection) -> Result<Snapshot> {
    let mut scan = Scan::default();
    for table in TABLES {
        let mut stmt = db.prepare(&table.select(true))?;
        let columns = stmt.column_count();
        let mut rows = stmt.query([])?;
        let mut hash = Sha256::new();
        let mut count = 0;
        while let Some(row) = rows.next()? {
            let row = sqlite_row(row, columns)?;
            scan.row(table, &row)?;
            hash_row(&mut hash, &row)?;
            count += 1;
        }
        scan.tables
            .insert(table.name, (count, hash.finalize().to_vec()));
    }
    scan.finish()
}
fn scan_postgres(db: &mut impl GenericClient) -> Result<Snapshot> {
    use postgres::fallible_iterator::FallibleIterator;
    let mut scan = Scan::default();
    for table in TABLES {
        let mut rows = db.query_raw(
            &table.select(false),
            std::iter::empty::<&(dyn ToSql + Sync)>(),
        )?;
        let mut hash = Sha256::new();
        let mut count = 0;
        while let Some(row) = rows.next()? {
            let row = postgres_row(&row)?;
            scan.row(table, &row)?;
            hash_row(&mut hash, &row)?;
            count += 1;
        }
        scan.tables
            .insert(table.name, (count, hash.finalize().to_vec()));
    }
    scan.finish()
}
fn verify_source(db: &Connection) -> Result<Snapshot> {
    let version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version != 5 {
        return Err("source must have schema version 5".into());
    }
    let mut integrity = db.prepare("PRAGMA integrity_check")?;
    let results = integrity
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if results != ["ok"] {
        return Err("SQLite integrity check failed".into());
    }
    if db
        .prepare("PRAGMA foreign_key_check")?
        .query([])?
        .next()?
        .is_some()
    {
        return Err("SQLite foreign key check failed".into());
    }
    // Refuse schema-5 files with extra data that this importer would silently omit.
    let mut names = db.prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'",
    )?;
    let names = names
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if names.len() != TABLES.len()
        || names
            .iter()
            .any(|name| !TABLES.iter().any(|t| t.name == name))
    {
        return Err("unexpected source tables".into());
    }
    for table in TABLES {
        let mut stmt = db.prepare(&format!("PRAGMA table_xinfo({})", table.name))?;
        let mut actual = stmt
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut expected: Vec<_> = table
            .columns
            .split(',')
            .filter(|c| *c != "seq")
            .map(str::to_owned)
            .collect();
        actual.sort();
        expected.sort();
        if actual != expected {
            return Err("unexpected source columns".into());
        }
    }
    audit::check_database(db)?;
    scan_sqlite(db)
}
fn copy_table(
    source: &Connection,
    target: &mut postgres::Transaction<'_>,
    table: &Table,
) -> Result<()> {
    let description = target.prepare(&format!(
        "SELECT {} FROM {} LIMIT 0",
        table.columns, table.name
    ))?;
    let types: Vec<Type> = description
        .columns()
        .iter()
        .map(|column| column.type_().clone())
        .collect();
    // Binary COPY streams bounded batches and preserves supplied identity values.
    // Avoid a network round trip per receipt during the cutover window.
    let sink = target.copy_in(&format!(
        "COPY {} ({}) FROM STDIN BINARY",
        table.name, table.columns
    ))?;
    let mut writer = BinaryCopyInWriter::new(sink, &types);
    let mut stmt = source.prepare(&table.select(true))?;
    let mut rows = stmt.query([])?;
    let mut count = 0;
    while let Some(row) = rows.next()? {
        let mut values = sqlite_row(row, types.len())?;
        if table.name == "artists" {
            *values.last_mut().ok_or("missing artist fields")? = Cell::Null;
        }
        let params = values
            .iter()
            .zip(&types)
            .map(|(value, kind)| parameter(value, kind))
            .collect::<Result<Vec<_>>>()?;
        let params: Vec<&(dyn ToSql + Sync)> = params.iter().map(|value| value.as_ref()).collect();
        writer.write(&params)?;
        count += 1;
    }
    if writer.finish()? != count {
        return Err("copy row count mismatch".into());
    }
    Ok(())
}

fn run(path: &str, phase: &mut &'static str) -> Result<()> {
    let started = Instant::now();
    let mut source = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    source.pragma_update(None, "query_only", true)?;
    let source = source.transaction()?;
    *phase = "source validation";
    let expected = verify_source(&source)?;
    // No target connection until source integrity and accounting pass.
    *phase = "target connection";
    let url = std::env::var("MTL_DATABASE_URL")?;
    let ca = std::env::var("MTL_DATABASE_CA_FILE").ok();
    let local = std::env::var("MTL_ALLOW_INSECURE_LOCAL_DB").as_deref() == Ok("1");
    let pool = pg::connect(&url, ca.as_deref().map(Path::new), 1, local)?;
    let mut connection = pool.get()?;
    let mut target = connection.transaction()?;
    *phase = "target schema initialization";
    target.batch_execute("SET LOCAL lock_timeout = '5s'")?;
    let schema: String = target
        .query_one("SELECT current_schema()::text", &[])?
        .try_get(0)?;
    target.query_one(
        "SELECT pg_advisory_xact_lock(734821, hashtext($1))",
        &[&schema],
    )?;
    let occupied: bool = target.query_one("SELECT EXISTS(SELECT 1 FROM pg_class WHERE relnamespace=(SELECT oid FROM pg_namespace WHERE nspname=$1)) OR EXISTS(SELECT 1 FROM pg_proc WHERE pronamespace=(SELECT oid FROM pg_namespace WHERE nspname=$1)) OR EXISTS(SELECT 1 FROM pg_type WHERE typnamespace=(SELECT oid FROM pg_namespace WHERE nspname=$1))", &[&schema])?.get(0);
    if occupied {
        return Err("target schema must be empty and unmigrated".into());
    }
    target.batch_execute(&format!(
        "SET LOCAL search_path = \"{}\", pg_catalog",
        schema.replace('"', "\"\"")
    ))?;
    target.batch_execute(include_str!("../../migrations/pg/005_baseline.sql"))?;
    // Only seeds created in this transaction are removed; never pre-existing data.
    target.batch_execute("DELETE FROM artists; DELETE FROM markets")?;
    *phase = "row copy";
    for table in TABLES {
        copy_table(&source, &mut target, table)?;
    }
    *phase = "featured release restoration";
    let mut stmt = source.prepare(
        "SELECT symbol,featured_release_id FROM artists WHERE featured_release_id IS NOT NULL",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        target.execute(
            "UPDATE artists SET featured_release_id=$2 WHERE symbol=$1",
            &[&row.get::<_, String>(0)?, &row.get::<_, String>(1)?],
        )?;
    }
    *phase = "identity restart";
    for table in TABLES {
        if let Some(column) = table.identity {
            let maximum: i64 = target
                .query_one(
                    &format!("SELECT COALESCE(MAX({column}),0) FROM {}", table.name),
                    &[],
                )?
                .get(0);
            // Preserve AUTOINCREMENT's high-water mark even after deleted events.
            let high_water = if table.name == "analytics_outbox" {
                source.query_row("SELECT COALESCE(MAX(seq),0) FROM sqlite_sequence WHERE name='analytics_outbox'", [], |r| r.get::<_, i64>(0))?.max(maximum)
            } else {
                maximum
            };
            let next = high_water
                .max(0)
                .checked_add(1)
                .ok_or("identity exhausted")?;
            // ALTER RESTART is transactional; setval is not.
            target.batch_execute(&format!(
                "ALTER TABLE {} ALTER COLUMN {column} RESTART WITH {next}",
                table.name
            ))?;
        }
    }
    *phase = "destination verification";
    let actual = scan_postgres(&mut target)?;
    if expected != actual {
        return Err("source/destination row or accounting mismatch".into());
    }
    pg_audit::check_database(&mut target)?;
    let mut accounts = source.prepare("SELECT id FROM accounts")?;
    let mut rows = accounts.query([])?;
    while let Some(row) = rows.next()? {
        let account: String = row.get(0)?;
        let source_head = audit::checkpoint(&source, &account)?;
        let target_head = pg_audit::checkpoint(&mut target, &account)?;
        if source_head.sequence != target_head.sequence || source_head.hash != target_head.hash {
            return Err("audit checkpoint mismatch".into());
        }
    }
    *phase = "commit";
    target.commit()?;
    println!(
        "Import committed; schema=5 elapsed_ms={}",
        started.elapsed().as_millis()
    );
    for (table, (count, _)) in actual.tables {
        println!("{table}: {count} rows");
    }
    println!(
        "cash_lamports={} reserve_lamports={} fee_lamports={}",
        actual.cash, actual.reserves, actual.fees
    );
    Ok(())
}
fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args.len() != 1 {
        eprintln!("Usage: mtl-import-sqlite SNAPSHOT.sqlite3");
        std::process::exit(2);
    }
    let mut phase = "source opening";
    if run(&args[0], &mut phase).is_err() {
        // Driver errors may contain row values, token hashes or connection secrets.
        eprintln!(
            "Import failed during {phase}; no success confirmed. Check schema 5, source integrity/accounting, target emptiness and connection configuration. If the connection was lost during commit, inspect the target before retrying; never clear it automatically."
        );
        std::process::exit(1);
    }
}
