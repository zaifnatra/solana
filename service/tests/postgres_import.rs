//! Disposable schema-5 import rehearsals. PostgreSQL tests require MTL_TEST_DATABASE_URL.
use mtl_service::{AppState, INITIAL_CASH, Trade, audit, curve};
use postgres::{Client, Config, NoTls};
use rusqlite::{Connection, params};
use std::{
    path::{Path, PathBuf},
    process::{Command, Output},
    str::FromStr,
};
use tempfile::TempDir;

const ACCOUNT: &str = "private-account-canary";
const TOKEN_HASH: &str = "private-token-hash-canary";
const REQUEST: &str = "{ \"symbol\" : \"ECHO\", \"side\":\"buy\", \"quantity\":100 }";
const PAYLOAD: &str = "{ \"event\": \"preserve bytes\", \"nested\": [1,null] }";
struct Target {
    admin: Client,
    db: Client,
    name: String,
    url: String,
}
impl Target {
    fn new() -> Option<Self> {
        let base = std::env::var("MTL_TEST_DATABASE_URL").ok()?;
        let name = format!("mtl_import_{}", uuid::Uuid::new_v4().simple());
        let mut config = Config::from_str(&base).unwrap();
        config.dbname("postgres");
        let mut admin = config.connect(NoTls).unwrap();
        admin
            .batch_execute(&format!(
                "CREATE DATABASE {name} TEMPLATE template0 ENCODING 'UTF8'"
            ))
            .unwrap();
        config.dbname(&name);
        let db = config.connect(NoTls).unwrap();
        Some(Self {
            admin,
            db,
            url: format!("{base} dbname={name}"),
            name,
        })
    }
    fn import(&self, path: &Path) -> Output {
        Command::new(env!("CARGO_BIN_EXE_mtl-import-sqlite"))
            .arg(path)
            .env("MTL_DATABASE_URL", &self.url)
            .env("MTL_ALLOW_INSECURE_LOCAL_DB", "1")
            .env_remove("MTL_DATABASE_CA_FILE")
            .output()
            .unwrap()
    }
    fn assert_empty(&mut self) {
        let count: i64 = self
            .db
            .query_one(
                "SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace",
                &[],
            )
            .unwrap()
            .get(0);
        assert_eq!(
            count, 0,
            "failed import must roll back all tables and identities"
        );
        let count: i64 = self
            .db
            .query_one(
                "SELECT count(*) FROM pg_proc WHERE pronamespace='public'::regnamespace",
                &[],
            )
            .unwrap()
            .get(0);
        assert_eq!(count, 0, "failed import must roll back trigger functions");
    }
}
impl Drop for Target {
    fn drop(&mut self) {
        self.admin
            .batch_execute(&format!("DROP DATABASE {} WITH (FORCE)", self.name))
            .unwrap();
    }
}
struct Source {
    _dir: TempDir,
    path: PathBuf,
}
impl Source {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("snapshot.sqlite3");
        drop(AppState::open(&path, 100).unwrap());
        let db = Connection::open(&path).unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE;")
            .unwrap();
        let buy = curve::buy_cost(0, 100).unwrap();
        let sell = curve::sell_refund(100, 40).unwrap();
        let reserve = buy - sell;
        let fees = curve::fee(buy) + curve::fee(sell);
        db.execute(
            "INSERT INTO accounts VALUES(?1,?2,?3,1000)",
            params![ACCOUNT, TOKEN_HASH, INITIAL_CASH - reserve - fees],
        )
        .unwrap();
        db.execute(
            "INSERT INTO accounts VALUES('empty-account','unused-token-hash',?1,1000)",
            [INITIAL_CASH],
        )
        .unwrap();
        db.execute(
            "INSERT INTO profiles VALUES(?1,'Sensitive profile name','private-profile-canary')",
            [ACCOUNT],
        )
        .unwrap();
        db.execute(
            "UPDATE markets SET supply=60,reserve=?1 WHERE symbol='ECHO'",
            [reserve],
        )
        .unwrap();
        db.execute("INSERT INTO holdings VALUES(?1,'ECHO',60)", [ACCOUNT])
            .unwrap();
        let mut previous = audit::genesis(ACCOUNT);
        for (sequence, rowid, side, quantity, gross) in
            [(1, 7, "buy", 100, buy), (2, 19, "sell", 40, sell)]
        {
            let fee = curve::fee(gross);
            let total = if side == "buy" {
                gross + fee
            } else {
                gross - fee
            };
            let trade = Trade {
                id: format!("receipt-{sequence}"),
                symbol: "ECHO".into(),
                side: side.into(),
                quantity,
                gross_lamports: gross,
                fee_lamports: fee,
                total_lamports: total,
                created_at: 1000,
            };
            db.execute("INSERT INTO trades(rowid,id,account_id,idempotency_key,request_json,symbol,side,quantity,gross_lamports,fee_lamports,total_lamports,created_at) VALUES(?1,?2,?3,?4,?5,'ECHO',?6,?7,?8,?9,?10,1000)", params![rowid,trade.id,ACCOUNT,format!("order-{sequence}"),REQUEST,side,quantity,gross,fee,total]).unwrap();
            let hash = audit::entry_hash(ACCOUNT, sequence, &previous, &trade);
            db.execute(
                "INSERT INTO trade_audit VALUES(?1,?2,?3,?4,?5)",
                params![ACCOUNT, sequence, trade.id, previous, hash],
            )
            .unwrap();
            previous = hash;
            db.execute("INSERT INTO analytics_outbox(sequence,event_id,schema_version,event_type,occurred_at_ms,payload_json,published_at_ms,publish_attempts) VALUES(?1,?2,1,'trade.executed',1000000,?3,?4,?5)", params![if sequence==1 {11} else {29},trade.id,PAYLOAD,if sequence==1 {Some(1000040)} else {None::<i64>}, if sequence==1 {3} else {0}]).unwrap();
        }
        db.execute(
            "UPDATE sqlite_sequence SET seq=80 WHERE name='analytics_outbox'",
            [],
        )
        .unwrap();
        for (rowid, id) in [(9, "release-old"), (17, "release-featured")] {
            db.execute("INSERT INTO releases(rowid,id,symbol,title,description,preview_url,created_at,idempotency_key,request_json) VALUES(?1,?2,'KINJI','Rélease 🎵','private-release-canary','',1000,?2,?3)", params![rowid,id,REQUEST]).unwrap();
        }
        db.execute("UPDATE artists SET featured_release_id='release-featured',owner_id=?1,registration_json=?2 WHERE symbol='KINJI'", params![ACCOUNT,REQUEST]).unwrap();
        db.execute("INSERT INTO follows VALUES(?1,'KINJI',1001)", [ACCOUNT])
            .unwrap();
        audit::check_database(&db).unwrap();
        drop(db);
        Self { _dir: dir, path }
    }
    fn mutate(&self, sql: &str) {
        Connection::open(&self.path)
            .unwrap()
            .execute_batch(sql)
            .unwrap();
    }
}
fn assert_sanitized(output: &Output) {
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    for private in [
        ACCOUNT,
        TOKEN_HASH,
        "private-profile-canary",
        "private-release-canary",
        REQUEST,
        PAYLOAD,
    ] {
        assert!(!text.contains(private), "importer exposed a private value");
    }
}
#[test]
fn preserves_rows_audits_sequences_delivery_and_input_bytes() {
    let Some(mut target) = Target::new() else {
        return;
    };
    let source = Source::new();
    let before = std::fs::read(&source.path).unwrap();
    let output = target.import(&source.path);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_sanitized(&output);
    assert_eq!(before, std::fs::read(&source.path).unwrap());
    let row = target
        .db
        .query_one(
            "SELECT seq,request_json FROM trades WHERE id='receipt-2'",
            &[],
        )
        .unwrap();
    assert_eq!(row.get::<_, i64>(0), 19);
    assert_eq!(row.get::<_, String>(1), REQUEST);
    let row=target.db.query_one("SELECT sequence,payload_json,published_at_ms,publish_attempts FROM analytics_outbox WHERE event_id='receipt-1'", &[]).unwrap();
    assert_eq!(row.get::<_, i64>(0), 11);
    assert_eq!(row.get::<_, String>(1), PAYLOAD);
    assert_eq!(row.get::<_, i64>(2), 1000040);
    assert_eq!(row.get::<_, i32>(3), 3);
    let row = target
        .db
        .query_one(
            "SELECT featured_release_id,registration_json FROM artists WHERE symbol='KINJI'",
            &[],
        )
        .unwrap();
    assert_eq!(row.get::<_, String>(0), "release-featured");
    assert_eq!(row.get::<_, String>(1), REQUEST);
    let row = target
        .db
        .query_one(
            "SELECT title,seq FROM releases ORDER BY seq DESC LIMIT 1",
            &[],
        )
        .unwrap();
    assert_eq!(row.get::<_, String>(0), "Rélease 🎵");
    assert_eq!(row.get::<_, i64>(1), 17);
    for (table, column, expected) in [
        ("trades", "seq", 20),
        ("releases", "seq", 18),
        ("analytics_outbox", "sequence", 81),
    ] {
        let actual: i64 = target
            .db
            .query_one(
                "SELECT nextval(pg_get_serial_sequence($1,$2))",
                &[&table, &column],
            )
            .unwrap()
            .get(0);
        assert_eq!(actual, expected);
    }
    let pool = mtl_service::pg::connect(&target.url, None, 1, true).unwrap();
    mtl_service::pg_audit::verify(&pool).unwrap();
    drop(pool);
    let output = target.import(&source.path);
    assert!(!output.status.success());
    assert_sanitized(&output);
    assert_eq!(
        target
            .db
            .query_one("SELECT count(*) FROM trades", &[])
            .unwrap()
            .get::<_, i64>(0),
        2
    );
}
#[test]
fn rejects_corruption_before_any_target_objects_are_created() {
    let Some(mut target) = Target::new() else {
        return;
    };
    for sql in [
        "PRAGMA user_version=4",
        "PRAGMA user_version=6",
        "UPDATE accounts SET cash=cash+1 WHERE id='private-account-canary'",
        "UPDATE holdings SET quantity=59",
        "UPDATE markets SET reserve=reserve+1 WHERE symbol='ECHO'; UPDATE accounts SET cash=cash-1 WHERE id='private-account-canary'",
        "UPDATE trades SET gross_lamports=gross_lamports+1 WHERE id='receipt-1'",
        "PRAGMA foreign_keys=OFF; UPDATE holdings SET account_id='missing-account'",
        "CREATE TABLE unrecognized(value TEXT); INSERT INTO unrecognized VALUES('data')",
        "ALTER TABLE profiles ADD COLUMN unrecognized TEXT",
        "ALTER TABLE profiles ADD COLUMN hidden TEXT GENERATED ALWAYS AS (bio) VIRTUAL",
        "CREATE TABLE sqliteXextra(value TEXT)",
    ] {
        let source = Source::new();
        source.mutate(sql);
        let before = std::fs::read(&source.path).unwrap();
        let output = target.import(&source.path);
        assert!(!output.status.success(), "accepted invalid fixture: {sql}");
        assert_sanitized(&output);
        target.assert_empty();
        assert_eq!(before, std::fs::read(&source.path).unwrap());
    }
}
#[test]
fn late_postgres_failure_rolls_back_schema_and_all_preceding_rows() {
    let Some(mut target) = Target::new() else {
        return;
    };
    let source = Source::new();
    // SQLite accepts embedded NUL text, while PostgreSQL TEXT rejects it. The
    // failure occurs after accounts, markets and holdings have already copied.
    Connection::open(&source.path)
        .unwrap()
        .execute(
            "UPDATE profiles SET bio=?1",
            ["private-profile-canary\0suffix"],
        )
        .unwrap();
    let before = std::fs::read(&source.path).unwrap();
    let output = target.import(&source.path);
    assert!(!output.status.success());
    assert_sanitized(&output);
    target.assert_empty();
    assert_eq!(before, std::fs::read(&source.path).unwrap());
    source.mutate("UPDATE profiles SET bio='fixed'");
    assert!(target.import(&source.path).status.success());
}
#[test]
fn refuses_seeded_or_unrelated_target_without_modifying_it() {
    let Some(mut target) = Target::new() else {
        return;
    };
    let source = Source::new();
    target
        .db
        .batch_execute(
            "CREATE TABLE keep_me(value TEXT); INSERT INTO keep_me VALUES('must survive')",
        )
        .unwrap();
    assert!(!target.import(&source.path).status.success());
    assert_eq!(
        target
            .db
            .query_one("SELECT value FROM keep_me", &[])
            .unwrap()
            .get::<_, String>(0),
        "must survive"
    );
    target.db.batch_execute("DROP TABLE keep_me").unwrap();
    let pool = mtl_service::pg::connect(&target.url, None, 1, true).unwrap();
    mtl_service::pg::migrate(&pool).unwrap();
    drop(pool);
    assert!(!target.import(&source.path).status.success());
    assert_eq!(
        target
            .db
            .query_one("SELECT count(*) FROM markets", &[])
            .unwrap()
            .get::<_, i64>(0),
        8
    );
    assert_eq!(
        target
            .db
            .query_one("SELECT count(*) FROM accounts", &[])
            .unwrap()
            .get::<_, i64>(0),
        0
    );
}
#[test]
fn imports_empty_snapshot_and_scopes_destination_schema() {
    let Some(mut target) = Target::new() else {
        return;
    };
    target
        .db
        .batch_execute("CREATE TABLE keep_me(value TEXT); CREATE SCHEMA imported")
        .unwrap();
    target
        .url
        .push_str(" options='-c search_path=imported,public'");
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("empty.sqlite3");
    drop(AppState::open(&path, 100).unwrap());
    assert!(target.import(&path).status.success());
    assert_eq!(
        target
            .db
            .query_one("SELECT count(*) FROM imported.accounts", &[])
            .unwrap()
            .get::<_, i64>(0),
        0
    );
    assert_eq!(
        target
            .db
            .query_one("SELECT nextval('imported.trades_seq_seq')", &[])
            .unwrap()
            .get::<_, i64>(0),
        1
    );
    assert!(
        target
            .db
            .query_one("SELECT to_regclass('public.keep_me') IS NOT NULL", &[])
            .unwrap()
            .get::<_, bool>(0)
    );
}
#[test]
fn rejects_missing_or_non_sqlite_input_without_creating_a_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("missing.sqlite3");
    let run = || {
        Command::new(env!("CARGO_BIN_EXE_mtl-import-sqlite"))
            .arg(&path)
            .env_remove("MTL_DATABASE_URL")
            .output()
            .unwrap()
    };
    assert!(!run().status.success());
    assert!(!path.exists());
    std::fs::write(&path, b"not a SQLite database").unwrap();
    let output = run();
    assert!(!output.status.success());
    assert_sanitized(&output);
    assert_eq!(std::fs::read(&path).unwrap(), b"not a SQLite database");
}

#[test]
fn streams_multiple_copy_batches_without_losing_rows() {
    let Some(mut target) = Target::new() else {
        return;
    };
    let source = Source::new();
    let mut db = Connection::open(&source.path).unwrap();
    let tx = db.transaction().unwrap();
    for index in 0..1500 {
        tx.execute(
            "INSERT INTO accounts VALUES(?1,?2,?3,1000)",
            params![
                format!("batch-{index}"),
                format!("batch-token-{index}"),
                INITIAL_CASH
            ],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO profiles VALUES(?1,'Batch supporter',?2)",
            params![format!("batch-{index}"), "Unicode é and spaces ".repeat(20)],
        )
        .unwrap();
    }
    tx.commit().unwrap();
    drop(db);
    let output = target.import(&source.path);
    assert!(output.status.success());
    assert_sanitized(&output);
    assert_eq!(
        target
            .db
            .query_one("SELECT count(*) FROM accounts", &[])
            .unwrap()
            .get::<_, i64>(0),
        1502
    );
    assert_eq!(
        target
            .db
            .query_one("SELECT count(*) FROM profiles", &[])
            .unwrap()
            .get::<_, i64>(0),
        1501
    );
}

#[test]
fn exhausted_identity_or_cross_artist_feature_rolls_back() {
    let Some(mut target) = Target::new() else {
        return;
    };
    for sql in [
        "UPDATE trades SET rowid=9223372036854775807 WHERE id='receipt-2'",
        "DROP TRIGGER artist_feature_belongs_to_artist; UPDATE artists SET featured_release_id='release-featured' WHERE symbol='BLUE'",
    ] {
        let source = Source::new();
        source.mutate(sql);
        let output = target.import(&source.path);
        assert!(!output.status.success());
        assert_sanitized(&output);
        target.assert_empty();
    }
}
