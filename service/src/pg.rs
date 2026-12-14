//! PostgreSQL connection pooling, schema setup and serializable write retries.
//! The service selects this backend when MTL_DATABASE_URL is configured; SQLite
//! remains available during the migration and cutover transition.

use crate::metrics::{DatabaseRetry, Metrics};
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
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// Every clone shares both the bounded connections and their observations.
#[derive(Clone)]
pub struct PgPool {
    connections: Pool<PostgresConnectionManager<MakeTlsConnector>>,
    metrics: Metrics,
}

impl PgPool {
    pub fn get(&self) -> Result<PgConnection, r2d2::Error> {
        let started = Instant::now();
        // Requests must fail promptly under saturation even though opening the
        // initial pool is allowed a longer wait for connection establishment.
        let result = self.connections.get_timeout(Duration::from_secs(1));
        self.metrics
            .record_db_pool_wait(started.elapsed().as_secs_f64());
        result
    }

    pub fn metrics(&self) -> Metrics {
        self.metrics.clone()
    }

    pub fn state(&self) -> r2d2::State {
        self.connections.state()
    }

    /// Pool gauges do not acquire a connection, so they work during saturation.
    pub fn render_pool_metrics(&self, out: &mut String) {
        use std::fmt::Write;
        let state = self.state();
        let _ = writeln!(
            out,
            "# HELP mtl_db_pool_connections PostgreSQL pool connections by state.\n# TYPE mtl_db_pool_connections gauge\nmtl_db_pool_connections{{state=\"idle\"}} {}\nmtl_db_pool_connections{{state=\"in_use\"}} {}",
            state.idle_connections,
            state.connections.saturating_sub(state.idle_connections)
        );
    }
}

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
    let connections = Pool::builder()
        .max_size(pool_size)
        .min_idle(Some(1))
        // r2d2 also uses this timeout while building its first idle connection.
        // Cold startup can take longer than the request checkout budget.
        .connection_timeout(Duration::from_secs(30))
        .build(manager)?;
    let metrics = Metrics::default();
    metrics.enable_database();
    Ok(PgPool {
        connections,
        metrics,
    })
}

/// Apply the schema 5 baseline to an empty database and any subsequent
/// PostgreSQL migrations in one transaction.
pub fn migrate(pool: &PgPool) -> PgResult<()> {
    let mut connection = pool.get()?;
    let mut tx = connection.transaction()?;
    let exists: Option<String> = tx
        .query_one("SELECT to_regclass('schema_migrations')::text", &[])?
        .get(0);
    let version: i32 = if exists.is_none() {
        tx.batch_execute(include_str!("../migrations/pg/005_baseline.sql"))?;
        5
    } else {
        tx.query_one(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            &[],
        )?
        .get(0)
    };
    if !(5..=6).contains(&version) {
        return Err(format!("Unsupported PostgreSQL schema version: {version}").into());
    }
    if version < 6 {
        tx.batch_execute(include_str!("../migrations/pg/006_trades_symbol_time.sql"))?;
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
    if version != 6 {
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

fn retry_reason(error: &postgres::Error) -> Option<DatabaseRetry> {
    match error.code() {
        Some(code) if *code == SqlState::T_R_SERIALIZATION_FAILURE => {
            Some(DatabaseRetry::Serialization)
        }
        Some(code) if *code == SqlState::T_R_DEADLOCK_DETECTED => Some(DatabaseRetry::Deadlock),
        _ => None,
    }
}

/// Rerun the complete write transaction on serialization failure or deadlock.
/// The closure must have no effects outside PostgreSQL before commit. The return
/// value includes the retry count; observations are recorded in the shared pool
/// even when retries are exhausted or the final attempt returns a domain error.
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
            Err(WriteError::Database(error)) => {
                let Some(reason) = retry_reason(&error) else {
                    return Err(WriteError::Database(error));
                };
                if retry == 2 {
                    return Err(WriteError::Busy);
                }
                pool.metrics.record_db_retry(reason);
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
