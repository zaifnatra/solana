//! Offline audit tools. Database commands never migrate or write the database.
use mtl_service::{
    audit::{self, AuditResult, Checkpoint},
    pg, pg_audit,
};
use postgres::IsolationLevel;
use rusqlite::{Connection, OpenFlags};
use std::{
    fs::File,
    io::{self, BufReader, Read, Write},
    path::Path,
};

fn postgres_pool() -> AuditResult<pg::PgPool> {
    let url = std::env::var("MTL_DATABASE_URL")?;
    let ca = std::env::var("MTL_DATABASE_CA_FILE").ok();
    let allow_local = std::env::var("MTL_ALLOW_INSECURE_LOCAL_DB").as_deref() == Ok("1");
    pg::connect(&url, ca.as_deref().map(Path::new), 1, allow_local)
}

fn run(args: &[String]) -> AuditResult<()> {
    match args {
        [command] if command == "check-db" => {
            let pool = postgres_pool()?;
            let mut db = pool.get()?;
            let mut tx = db.build_transaction()
                .isolation_level(IsolationLevel::RepeatableRead)
                .read_only(true)
                .start()?;
            pg_audit::check_database(&mut tx)?;
            tx.commit()?;
            println!("Audit journal verified (internal consistency; no external checkpoint).");
        }
        [command, account] if command == "export" => {
            let pool = postgres_pool()?;
            let mut db = pool.get()?;
            let mut tx = db.build_transaction()
                .isolation_level(IsolationLevel::RepeatableRead)
                .read_only(true)
                .start()?;
            let through = pg_audit::checkpoint(&mut tx, account)?.sequence;
            let mut after = 0;
            let mut out = io::BufWriter::new(io::stdout().lock());
            loop {
                let page = pg_audit::page(&mut tx, account, after, through)?;
                serde_json::to_writer(&mut out, &page)?;
                writeln!(out)?;
                after = page.next_after;
                if !page.has_more { break; }
            }
            out.flush()?;
            tx.commit()?;
        }
        [command, path] if command == "check-db" => {
            let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let tx = db.transaction()?;
            audit::check_database(&tx)?;
            println!("Audit journal verified (internal consistency; no external checkpoint).");
        }
        [command, path, account] if command == "export" => {
            let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let tx = db.transaction()?;
            let version: u32 = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
            if !(3..=5).contains(&version) { return Err("export requires database schema 3 through 5".into()); }
            let through = audit::checkpoint(&tx, account)?.sequence;
            let mut after = 0;
            let mut out = io::BufWriter::new(io::stdout().lock());
            loop {
                let page = audit::page(&tx, account, after, through)?;
                serde_json::to_writer(&mut out, &page)?;
                writeln!(out)?;
                after = page.next_after;
                if !page.has_more { break; }
            }
            out.flush()?;
        }
        [command, path, rest @ ..] if command == "verify" && rest.len() <= 1 => {
            let anchor: Option<Checkpoint> = if let Some(path) = rest.first() {
                let mut bytes = Vec::new();
                File::open(path)?.take(4097).read_to_end(&mut bytes)?;
                if bytes.len() > 4096 { return Err("checkpoint exceeds size limit".into()); }
                Some(serde_json::from_slice(&bytes)?)
            } else { None };
            let checkpoint = audit::verify(BufReader::new(File::open(path)?), anchor.as_ref())?;
            if anchor.is_none() { eprintln!("Verified internal consistency only. Retain this checkpoint independently to detect future rewrites."); }
            println!("{}", serde_json::to_string(&checkpoint)?);
        }
        _ => return Err("Usage: mtl-audit check-db [SQLITE_DATABASE] | export [SQLITE_DATABASE] ACCOUNT_ID | verify EXPORT.jsonl [CHECKPOINT.json] (PostgreSQL commands use MTL_DATABASE_URL)".into()),
    }
    Ok(())
}
fn main() {
    if let Err(error) = run(&std::env::args().skip(1).collect::<Vec<_>>()) {
        eprintln!("Audit verification failed: {error}");
        std::process::exit(1);
    }
}
