//! PostgreSQL connection and schema setup. The HTTP handlers are moved to this
//! pool in phase 3; the SQLite path remains active until that move is complete.

use native_tls::{Certificate, TlsConnector};
use postgres::{Config, config::SslMode};
use postgres_native_tls::MakeTlsConnector;
use r2d2::{Pool, PooledConnection};
use r2d2_postgres::PostgresConnectionManager;
use std::{error::Error, fs, path::Path, str::FromStr, time::Duration};

pub type PgPool = Pool<PostgresConnectionManager<MakeTlsConnector>>;
pub type PgConnection = PooledConnection<PostgresConnectionManager<MakeTlsConnector>>;
type PgResult<T> = Result<T, Box<dyn Error + Send + Sync>>;

/// Open a bounded pool. `sslmode=require` plus native TLS's default certificate
/// and hostname checks is equivalent to libpq's `verify-full` mode, which the
/// Rust driver does not parse. Plaintext is reserved for an explicit local test.
pub fn connect(
    database_url: &str,
    ca_file: Option<&Path>,
    pool_size: u32,
    allow_insecure_local: bool,
) -> PgResult<PgPool> {
    if !(1..=16).contains(&pool_size) {
        return Err("PostgreSQL pool size must be between 1 and 16".into());
    }
    let config = Config::from_str(database_url)?;
    match config.get_ssl_mode() {
        SslMode::Require if ca_file.is_some() => {}
        SslMode::Disable
            if allow_insecure_local
                && config.get_hostaddrs().is_empty()
                && !config.get_hosts().is_empty()
                && config.get_hosts().iter().all(|host| match host {
                    postgres::config::Host::Unix(_) => true,
                    postgres::config::Host::Tcp(host) =>
                        matches!(host.as_str(), "127.0.0.1" | "::1" | "localhost"),
                }) => {}
        _ => return Err("PostgreSQL requires sslmode=require and a CA file; plaintext is permitted only for an explicit local test".into()),
    }
    let mut tls = TlsConnector::builder();
    if let Some(ca_file) = ca_file {
        tls.add_root_certificate(Certificate::from_pem(&fs::read(ca_file)?)?);
    }
    let manager = PostgresConnectionManager::new(config, MakeTlsConnector::new(tls.build()?));
    Ok(Pool::builder()
        .max_size(pool_size)
        .min_idle(Some(1))
        .connection_timeout(Duration::from_secs(1))
        .build(manager)?)
}

/// Apply the schema 5 baseline only to an empty database. Future PostgreSQL
/// migrations continue from version 6 and use the same transaction boundary.
pub fn migrate(pool: &PgPool) -> PgResult<()> {
    let mut connection = pool.get()?;
    let mut tx = connection.transaction()?;
    let exists: Option<String> = tx
        .query_one("SELECT to_regclass('schema_migrations')::text", &[])?
        .get(0);
    if exists.is_none() {
        tx.batch_execute(include_str!("../migrations/pg/005_baseline.sql"))?;
    } else {
        let version: i32 = tx
            .query_one(
                "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
                &[],
            )?
            .get(0);
        if version != 5 {
            return Err(format!("Unsupported PostgreSQL schema version: {version}").into());
        }
    }
    tx.commit()?;
    Ok(())
}
