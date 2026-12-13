//! Run with MTL_TEST_DATABASE_URL pointing at a disposable PostgreSQL server.
//! The URL must use a local socket or loopback TCP with permission to create
//! test databases.

use mtl_service::pg;
use postgres::{Client, Config, NoTls};
use std::{
    path::Path,
    str::FromStr,
    sync::{Arc, Barrier},
    thread,
};

#[test]
fn postgres_baseline_is_atomic_and_reentrant() {
    let Ok(base_url) = std::env::var("MTL_TEST_DATABASE_URL") else {
        return;
    };
    let name = format!("mtl_test_{}", uuid::Uuid::new_v4().simple());
    let mut admin_config = Config::from_str(&base_url).unwrap();
    admin_config.dbname("postgres");
    let mut admin = admin_config.connect(NoTls).unwrap();
    admin
        .batch_execute(&format!("CREATE DATABASE {name}"))
        .unwrap();

    let test_url = format!("{base_url} dbname={name}");
    let pool = pg::connect(&test_url, None, 2, true).unwrap();
    {
        let mut connection = pool.get().unwrap();
        connection
            .batch_execute("CREATE TABLE accounts(id text)")
            .unwrap();
    }
    assert!(pg::migrate(&pool).is_err());
    {
        let mut connection = pool.get().unwrap();
        let migration_table: Option<String> = connection
            .query_one("SELECT to_regclass('schema_migrations')::text", &[])
            .unwrap()
            .get(0);
        assert!(
            migration_table.is_none(),
            "failed migration left partial schema"
        );
        connection.batch_execute("DROP TABLE accounts").unwrap();
    }
    pg::migrate(&pool).unwrap();
    pg::migrate(&pool).unwrap();
    {
        let mut connection = pool.get().unwrap();
        let version: i32 = connection
            .query_one("SELECT version FROM schema_migrations", &[])
            .unwrap()
            .get(0);
        let markets: i64 = connection
            .query_one("SELECT COUNT(*) FROM markets", &[])
            .unwrap()
            .get(0);
        let artists: i64 = connection
            .query_one("SELECT COUNT(*) FROM artists", &[])
            .unwrap()
            .get(0);
        assert_eq!((version, markets, artists), (5, 8, 5));
    }
    drop(pool);
    admin
        .batch_execute(&format!("DROP DATABASE {name} WITH (FORCE)"))
        .unwrap();
}

#[test]
fn plaintext_requires_explicit_local_test() {
    let url = "host=/tmp/mtl-nonexistent dbname=postgres sslmode=disable";
    assert!(pg::connect(url, None, 1, false).is_err());
    assert!(pg::connect("host=example.com sslmode=disable", None, 1, true).is_err());
    assert!(pg::connect("host=example.com sslmode=prefer", None, 1, false).is_err());
    assert!(pg::connect("host=example.com sslmode=require", None, 1, false).is_err());
}

#[test]
fn tls_requires_a_valid_ca_and_matching_hostname() {
    let (Ok(url), Ok(ca_file), Ok(wrong_host_url)) = (
        std::env::var("MTL_TEST_TLS_DATABASE_URL"),
        std::env::var("MTL_TEST_TLS_CA_FILE"),
        std::env::var("MTL_TEST_TLS_WRONG_HOST_URL"),
    ) else {
        return;
    };
    pg::connect(&url, Some(Path::new(&ca_file)), 1, false)
        .unwrap_or_else(|error| panic!("valid TLS connection failed: {error:?}"));
    assert!(pg::connect(&wrong_host_url, Some(Path::new(&ca_file)), 1, false).is_err());
}

#[test]
fn serializable_writes_prevent_double_spend() {
    let Ok(base_url) = std::env::var("MTL_TEST_DATABASE_URL") else {
        return;
    };
    let name = format!("mtl_test_{}", uuid::Uuid::new_v4().simple());
    let mut admin_config = Config::from_str(&base_url).unwrap();
    admin_config.dbname("postgres");
    let mut admin = admin_config.connect(NoTls).unwrap();
    admin
        .batch_execute(&format!("CREATE DATABASE {name}"))
        .unwrap();
    let pool = pg::connect(&format!("{base_url} dbname={name}"), None, 2, true).unwrap();
    pg::migrate(&pool).unwrap();
    {
        let mut connection = pool.get().unwrap();
        connection
            .execute(
                "INSERT INTO accounts(id,token_hash,cash,created_at) VALUES($1,$2,$3,$4)",
                &[&"a", &"hash", &100_i64, &0_i64],
            )
            .unwrap();
    }
    let barrier = Arc::new(Barrier::new(2));
    let handles: Vec<_> = (0..2)
        .map(|_| {
            let pool = pool.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                let mut first_attempt = true;
                pg::serializable(&pool, |tx| {
                    let cash: i64 = tx
                        .query_one("SELECT cash FROM accounts WHERE id=$1", &[&"a"])?
                        .get(0);
                    if first_attempt {
                        first_attempt = false;
                        barrier.wait();
                    }
                    if cash < 80 {
                        return Err(pg::WriteError::Domain("insufficient funds"));
                    }
                    tx.execute(
                        "UPDATE accounts SET cash=$1 WHERE id=$2",
                        &[&(cash - 80), &"a"],
                    )?;
                    Ok(())
                })
            })
        })
        .collect();
    let outcomes: Vec<_> = handles
        .into_iter()
        .map(|handle| handle.join().unwrap())
        .collect();
    assert_eq!(outcomes.iter().filter(|result| result.is_ok()).count(), 1);
    assert_eq!(
        outcomes
            .iter()
            .filter(|result| matches!(result, Err(pg::WriteError::Domain("insufficient funds"))))
            .count(),
        1
    );
    {
        let mut connection = pool.get().unwrap();
        let cash: i64 = connection
            .query_one("SELECT cash FROM accounts WHERE id='a'", &[])
            .unwrap()
            .get(0);
        assert_eq!(cash, 20);
    }
    drop(pool);
    admin
        .batch_execute(&format!("DROP DATABASE {name} WITH (FORCE)"))
        .unwrap();
}

fn disposable_database() -> Option<(Client, pg::PgPool, String)> {
    let base_url = std::env::var("MTL_TEST_DATABASE_URL").ok()?;
    let name = format!("mtl_test_{}", uuid::Uuid::new_v4().simple());
    let mut admin_config = Config::from_str(&base_url).unwrap();
    admin_config.dbname("postgres");
    let mut admin = admin_config.connect(NoTls).unwrap();
    admin
        .batch_execute(&format!("CREATE DATABASE {name}"))
        .unwrap();
    let pool = pg::connect(&format!("{base_url} dbname={name}"), None, 2, true).unwrap();
    pg::migrate(&pool).unwrap();
    Some((admin, pool, name))
}

#[test]
fn serializable_writes_enforce_signup_cap() {
    let Some((mut admin, pool, name)) = disposable_database() else {
        return;
    };
    let barrier = Arc::new(Barrier::new(2));
    let handles: Vec<_> = (0..2)
        .map(|index| {
            let pool = pool.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                let mut first_attempt = true;
                pg::serializable(&pool, |tx| {
                    let count: i64 = tx.query_one("SELECT COUNT(*) FROM accounts", &[])?.get(0);
                    if first_attempt {
                        first_attempt = false;
                        barrier.wait();
                    }
                    if count >= 1 {
                        return Err(pg::WriteError::Domain("account cap"));
                    }
                    tx.execute(
                        "INSERT INTO accounts(id,token_hash,cash,created_at) VALUES($1,$2,0,0)",
                        &[&format!("account-{index}"), &format!("hash-{index}")],
                    )?;
                    Ok(())
                })
            })
        })
        .collect();
    let outcomes: Vec<_> = handles
        .into_iter()
        .map(|handle| handle.join().unwrap())
        .collect();
    assert_eq!(outcomes.iter().filter(|result| result.is_ok()).count(), 1);
    assert_eq!(
        outcomes
            .iter()
            .filter(|result| matches!(result, Err(pg::WriteError::Domain("account cap"))))
            .count(),
        1
    );
    {
        let mut connection = pool.get().unwrap();
        let count: i64 = connection
            .query_one("SELECT COUNT(*) FROM accounts", &[])
            .unwrap()
            .get(0);
        assert_eq!(count, 1);
    }
    drop(pool);
    admin
        .batch_execute(&format!("DROP DATABASE {name} WITH (FORCE)"))
        .unwrap();
}

#[test]
fn serializable_writes_keep_audit_sequence_gap_free() {
    let Some((mut admin, pool, name)) = disposable_database() else {
        return;
    };
    {
        let mut connection = pool.get().unwrap();
        connection
            .execute(
                "INSERT INTO accounts(id,token_hash,cash,created_at) VALUES('a','hash',0,0)",
                &[],
            )
            .unwrap();
    }
    let barrier = Arc::new(Barrier::new(2));
    let handles: Vec<_> = (0..2)
        .map(|index| {
            let pool = pool.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                let trade_id = format!("trade-{index}");
                let hash = format!("{:064x}", index + 1);
                let mut first_attempt = true;
                pg::serializable(&pool, |tx| {
                    let head = tx.query_opt(
                        "SELECT sequence,entry_hash FROM trade_audit WHERE account_id='a' ORDER BY sequence DESC LIMIT 1",
                        &[],
                    )?;
                    let (sequence, previous_hash) = match head {
                        Some(row) => (row.get::<_, i64>(0) + 1, row.get::<_, String>(1)),
                        None => (1, "0".repeat(64)),
                    };
                    if first_attempt {
                        first_attempt = false;
                        barrier.wait();
                    }
                    tx.execute(
                        "INSERT INTO trades(id,account_id,idempotency_key,request_json,symbol,side,quantity,gross_lamports,fee_lamports,total_lamports,created_at) VALUES($1,'a',$2,'{}','ECHO','buy',1,1,0,1,0)",
                        &[&trade_id, &trade_id],
                    )?;
                    tx.execute(
                        "INSERT INTO trade_audit(account_id,sequence,trade_id,previous_hash,entry_hash) VALUES('a',$1,$2,$3,$4)",
                        &[&sequence, &trade_id, &previous_hash, &hash],
                    )?;
                    Ok::<(), pg::WriteError<()>>(())
                })
            })
        })
        .collect();
    let retries: u8 = handles
        .into_iter()
        .map(|handle| handle.join().unwrap().unwrap().1)
        .sum();
    assert!(
        retries >= 1,
        "concurrent audit appends did not exercise retry"
    );
    {
        let mut connection = pool.get().unwrap();
        let rows = connection
            .query(
                "SELECT sequence,previous_hash,entry_hash FROM trade_audit ORDER BY sequence",
                &[],
            )
            .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].get::<_, i64>(0), 1);
        assert_eq!(rows[1].get::<_, i64>(0), 2);
        assert_eq!(rows[0].get::<_, String>(1), "0".repeat(64));
        assert_eq!(rows[1].get::<_, String>(1), rows[0].get::<_, String>(2));
    }
    drop(pool);
    admin
        .batch_execute(&format!("DROP DATABASE {name} WITH (FORCE)"))
        .unwrap();
}
