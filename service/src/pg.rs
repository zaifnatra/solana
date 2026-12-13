//! PostgreSQL connection and schema setup. The HTTP handlers are moved to this
//! pool in phase 3; the SQLite path remains active until that move is complete.

use native_tls::{Certificate, TlsConnector};
use postgres::{Config, IsolationLevel, Transaction, config::SslMode, error::SqlState};
use postgres_native_tls::MakeTlsConnector;
use r2d2::{Pool, PooledConnection};
use r2d2_postgres::PostgresConnectionManager;
use std::{
    error::Error,
    fs,
    path::Path,
    str::FromStr,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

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

/// Runtime roles must not apply migrations. Refuse to serve an absent or
/// unexpected schema before any HTTP listener is bound.
pub fn verify_schema(pool: &PgPool) -> PgResult<()> {
    let mut connection = pool.get()?;
    let version: i32 = connection
        .query_one(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            &[],
        )?
        .get(0);
    if version != 5 {
        return Err(format!("Unsupported PostgreSQL schema version: {version}").into());
    }
    Ok(())
}

#[derive(Debug)]
pub enum WriteError<E> {
    Database(postgres::Error),
    Domain(E),
    Busy,
}

impl<E> From<postgres::Error> for WriteError<E> {
    fn from(error: postgres::Error) -> Self {
        Self::Database(error)
    }
}

fn retryable(error: &postgres::Error) -> bool {
    matches!(
        error.code(),
        Some(code) if *code == SqlState::T_R_SERIALIZATION_FAILURE
            || *code == SqlState::T_R_DEADLOCK_DETECTED
    )
}

/// Rerun the complete write transaction on serialization failure or deadlock.
/// The closure must have no effects outside PostgreSQL before commit. The return
/// value includes the retry count so the HTTP layer can record it in metrics.
pub fn serializable<T, E>(
    pool: &PgPool,
    mut work: impl FnMut(&mut Transaction<'_>) -> Result<T, WriteError<E>>,
) -> Result<(T, u8), WriteError<E>> {
    for retry in 0..3_u8 {
        let mut connection = pool.get().map_err(|_| WriteError::Busy)?;
        let mut tx = connection
            .build_transaction()
            .isolation_level(IsolationLevel::Serializable)
            .start()?;
        let result = work(&mut tx);
        let outcome = match result {
            Ok(value) => tx.commit().map(|()| value).map_err(WriteError::Database),
            Err(error) => {
                drop(tx);
                Err(error)
            }
        };
        drop(connection);
        match outcome {
            Ok(value) => return Ok((value, retry)),
            Err(WriteError::Database(error)) if retryable(&error) => {
                if retry == 2 {
                    return Err(WriteError::Busy);
                }
                let nanos = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_or(0, |time| time.subsec_nanos());
                thread::sleep(Duration::from_millis(
                    (1_u64 << retry) + u64::from(nanos % 4),
                ));
            }
            Err(error) => return Err(error),
        }
    }
    Err(WriteError::Busy)
}
