//! Guards migration numbering so parallel schema changes cannot collide silently.
//!
//! Each `service/migrations/NNN.sql` is wired in by hand: applied in `AppState::open`,
//! accepted by its newer-schema guard, by `audit::check_database`, and by the
//! `mtl-audit export` schema range. These tests read the migrations folder at run
//! time, so they cover whatever files a branch adds.
//! When two branches add the same number, rename the later one to the next free
//! number and update its `PRAGMA user_version` (see docs/DATABASE.md).

use mtl_service::AppState;
use rusqlite::Connection;
use std::{fs, path::PathBuf, process::Command};

fn migrations() -> Vec<(u32, String)> {
    let directory = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("migrations");
    let mut files: Vec<(u32, String)> = fs::read_dir(&directory)
        .expect("read service/migrations")
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|e| e == "sql"))
        .map(|path| {
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            let stem = name.strip_suffix(".sql").unwrap();
            assert!(
                stem.len() == 3 && stem.bytes().all(|b| b.is_ascii_digit()),
                "{name}: migration files are named NNN.sql, such as 005.sql"
            );
            (stem.parse().unwrap(), fs::read_to_string(&path).unwrap())
        })
        .collect();
    files.sort_by_key(|(number, _)| *number);
    files
}

fn user_version(db: &Connection) -> u32 {
    db.query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap()
}

/// The values of every `PRAGMA user_version = N` statement in a migration.
fn declared_versions(sql: &str) -> Vec<u32> {
    sql.lines()
        .map(|line| line.trim().to_ascii_lowercase())
        .filter_map(|line| {
            let rest = line.strip_prefix("pragma user_version")?;
            let value = rest.trim_start().strip_prefix('=')?;
            Some(value.trim().trim_end_matches(';').trim().parse().unwrap())
        })
        .collect()
}

#[test]
fn migrations_are_numbered_without_gaps_or_duplicates() {
    let numbers: Vec<u32> = migrations().iter().map(|(n, _)| *n).collect();
    let expected: Vec<u32> = (1..=numbers.len() as u32).collect();
    assert_eq!(
        numbers, expected,
        "migrations must be numbered 001..N with no gaps; renumber the newest file"
    );
}

#[test]
fn each_migration_sets_its_own_user_version_once() {
    for (number, sql) in migrations() {
        assert_eq!(
            declared_versions(&sql),
            vec![number],
            "{number:03}.sql must contain exactly one `PRAGMA user_version = {number};`"
        );
    }
}

#[test]
fn a_new_database_reaches_the_latest_migration() {
    let latest = migrations().len() as u32;
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("fresh.sqlite3");
    AppState::open(&path, 100).unwrap_or_else(|e| {
        panic!(
            "opening a new database failed ({e:?}); a new migration must also be accepted \
             by the newer-schema guard in AppState::open and by audit::check_database"
        )
    });
    assert_eq!(
        user_version(&Connection::open(&path).unwrap()),
        latest,
        "AppState::open must apply {latest:03}.sql; wire the new file into it"
    );
    AppState::open(&path, 100).unwrap_or_else(|e| {
        panic!(
            "reopening a version {latest} database failed ({e:?}); \
             move the newer-schema guard in AppState::open to {latest}"
        )
    });
}

#[test]
fn every_older_schema_upgrades_to_the_latest() {
    let files = migrations();
    let latest = files.len() as u32;
    for start in 1..latest {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("old.sqlite3");
        {
            let db = Connection::open(&path).unwrap();
            for (_, sql) in files.iter().take(start as usize) {
                db.execute_batch(sql).unwrap();
            }
            assert_eq!(user_version(&db), start);
        }
        AppState::open(&path, 100)
            .unwrap_or_else(|e| panic!("upgrading a version {start} database failed: {e:?}"));
        assert_eq!(
            user_version(&Connection::open(&path).unwrap()),
            latest,
            "a version {start} database did not reach version {latest}"
        );
    }
}

#[test]
fn the_audit_tool_reads_the_latest_schema() {
    let latest = migrations().len();
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("latest.sqlite3");
    AppState::open(&path, 100).unwrap();
    let path = path.to_str().unwrap();
    let tool = env!("CARGO_BIN_EXE_mtl-audit");
    let run = |args: &[&str]| Command::new(tool).args(args).output().unwrap();

    let check = run(&["check-db", path]);
    assert!(
        check.status.success(),
        "mtl-audit check-db rejected a version {latest} database: {}",
        String::from_utf8_lossy(&check.stderr)
    );
    // No account exists, so export fails, but it must get past the schema check.
    let export = run(&["export", path, "nobody"]);
    let stderr = String::from_utf8_lossy(&export.stderr);
    assert!(
        stderr.contains("unknown account"),
        "mtl-audit export must accept a version {latest} database \
         (update its schema range in src/bin/mtl-audit.rs): {stderr}"
    );
}

#[test]
fn a_database_newer_than_the_latest_migration_is_rejected() {
    let newer = migrations().len() as u32 + 1;
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("newer.sqlite3");
    Connection::open(&path)
        .unwrap()
        .execute_batch(&format!("PRAGMA user_version = {newer};"))
        .unwrap();
    assert!(
        AppState::open(&path, 100).is_err(),
        "a version {newer} database must be rejected; move the newer-schema guard in AppState::open"
    );
}
