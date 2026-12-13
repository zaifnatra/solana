//! Run with MTL_TEST_DATABASE_URL pointing at a disposable PostgreSQL server.
//! The URL must use a local socket or loopback TCP with permission to create
//! test databases.

use mtl_service::pg;
use postgres::{Config, NoTls};
use std::{path::Path, str::FromStr};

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
