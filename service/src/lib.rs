//! Persistent paper exchange. No private keys, RPC calls, or real funds.
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Semaphore;
use tower_http::trace::TraceLayer;
use uuid::Uuid;

use metrics::{Admission, Metrics, OrderOutcome};

// Compile the same pure Rust math as the Anchor program; there is no second curve implementation.
#[path = "../../engine/programs/sol_proj/src/curve.rs"]
#[rustfmt::skip]
pub mod curve;
mod accounts;
mod artists;
mod trading;
pub(crate) use accounts::{authenticate, token_hash};
pub use trading::{OrderRequest, Quote, QuoteRequest, Side, Trade};
pub(crate) use trading::{TRADE_COLUMNS, trade_row};
pub mod audit;
pub mod metrics;
mod outbox;
pub mod pg;
pub mod pg_audit;
mod pg_portfolio;
mod pg_social;
pub mod pg_trading;
mod portfolio;

pub const INITIAL_CASH: u64 = 100_000_000_000;
pub const MAX_SUPPLY: u64 = 100_000;
pub const MAX_ORDER: u64 = 10_000;

#[derive(Clone)]
/// One serialized SQLite connection shared by request handlers. The semaphore
/// bounds admitted blocking work; it does not provide parallel SQLite writers.
pub struct AppState {
    db: Arc<Mutex<Connection>>,
    capacity: Arc<Semaphore>,
    max_accounts: u64,
    signup_window: Arc<Mutex<(Instant, u32)>>,
    metrics: Metrics,
}

#[derive(Debug)]
pub struct ApiError(StatusCode, &'static str);
type Result<T> = std::result::Result<T, ApiError>;

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut response = (self.0, Json(json!({"error": self.1}))).into_response();
        if self.0 == StatusCode::TOO_MANY_REQUESTS {
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, "60".parse().unwrap());
        }
        response
    }
}
impl From<rusqlite::Error> for ApiError {
    fn from(error: rusqlite::Error) -> Self {
        tracing::error!(%error, "database operation failed");
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Storage operation failed",
        )
    }
}
fn invalid(message: &'static str) -> ApiError {
    ApiError(StatusCode::UNPROCESSABLE_ENTITY, message)
}
fn conflict(message: &'static str) -> ApiError {
    ApiError(StatusCode::CONFLICT, message)
}
fn internal() -> ApiError {
    ApiError(StatusCode::INTERNAL_SERVER_ERROR, "Service unavailable")
}
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock before epoch")
        .as_secs()
}

impl AppState {
    /// Open storage, atomically apply missing migrations, and verify receipt chains.
    /// Call before binding HTTP: newer schemas or audit failures must fail startup.
    pub fn open(path: impl AsRef<Path>, max_accounts: u64) -> Result<Self> {
        if !(1..=10_000).contains(&max_accounts) {
            return Err(invalid("Account cap must be between 1 and 10000"));
        }
        let mut db = Connection::open(path)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;",
        )?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let version: u32 = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version > 6 {
            return Err(invalid("Database schema is newer than this service"));
        }
        if version < 1 {
            tx.execute_batch(include_str!("../migrations/001.sql"))?;
        }
        if version < 2 {
            tx.execute_batch(include_str!("../migrations/002.sql"))?;
        }
        if version < 3 {
            tx.execute_batch(include_str!("../migrations/003.sql"))?;
            audit::backfill(&tx).map_err(audit::api_error)?;
        }
        if version < 4 {
            tx.execute_batch(include_str!("../migrations/004.sql"))?;
        }
        if version < 5 {
            tx.execute_batch(include_str!("../migrations/005.sql"))?;
            outbox::backfill(&tx)?;
        }
        if version < 6 {
            tx.execute_batch(include_str!("../migrations/006.sql"))?;
        }
        audit::check_database(&tx).map_err(audit::api_error)?;
        tx.commit()?;
        Ok(Self {
            db: Arc::new(Mutex::new(db)),
            capacity: Arc::new(Semaphore::new(64)),
            max_accounts,
            signup_window: Arc::new(Mutex::new((Instant::now(), 0))),
            metrics: Metrics::default(),
        })
    }

    async fn run<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        // SQLite work never blocks a Tokio executor thread. A bounded queue prevents overload.
        let permit = self.capacity.clone().try_acquire_owned().map_err(|_| {
            self.metrics.record_admission(Admission::Busy);
            ApiError(
                StatusCode::SERVICE_UNAVAILABLE,
                "Service busy; retry shortly",
            )
        })?;
        let db = self.db.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let mut connection = db.lock().map_err(|_| internal())?;
            f(&mut connection)
        })
        .await
        .map_err(|_| internal())?
    }
}

pub fn router(state: AppState) -> Router {
    let tracked = state.metrics.clone();
    Router::new()
        .route(
            "/healthz",
            get(|| async { Json(json!({"status":"ok", "mode":"paper"})) }),
        )
        .route("/readyz", get(ready))
        .route("/metrics", get(metrics))
        .merge(artists::routes())
        .merge(accounts::routes())
        .merge(trading::routes())
        .merge(audit::routes())
        .merge(portfolio::routes())
        .route(
            "/api/{*path}",
            get(|| async { ApiError(StatusCode::NOT_FOUND, "Unknown API endpoint") }),
        )
        .layer(DefaultBodyLimit::max(16 * 1024))
        .layer(middleware::from_fn(response_headers))
        .layer(TraceLayer::new_for_http())
        .layer(middleware::from_fn_with_state(tracked, metrics::track))
        .with_state(state)
}

/// Router for the private metrics listener (`MTL_METRICS_BIND`): `/metrics` only,
/// and its own scrapes are not counted as traffic.
pub fn metrics_router(state: AppState) -> Router {
    Router::new()
        .route("/metrics", get(metrics))
        .with_state(state)
}

async fn response_headers(request: axum::extract::Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    response
        .headers_mut()
        .insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    response
}

async fn ready(State(state): State<AppState>) -> Result<Json<Value>> {
    state
        .run(|db| {
            db.query_row("SELECT COUNT(*) FROM markets", [], |r| r.get::<_, u64>(0))?;
            Ok(())
        })
        .await?;
    Ok(Json(json!({"status":"ready", "mode":"paper"})))
}
async fn metrics(State(state): State<AppState>) -> Result<impl IntoResponse> {
    let mut snapshot = state.run(|db| {
        let accounts: u64 = db.query_row("SELECT COUNT(*) FROM accounts", [], |r| r.get(0))?;
        let markets: u64 = db.query_row("SELECT COUNT(*) FROM markets", [], |r| r.get(0))?;
        let trades: u64 = db.query_row("SELECT COUNT(*) FROM trades", [], |r| r.get(0))?;
        let reserves: u64 = db.query_row("SELECT COALESCE(SUM(reserve),0) FROM markets", [], |r| r.get(0))?;
        Ok(format!("# HELP mtl_accounts Number of paper accounts.\n# TYPE mtl_accounts gauge\nmtl_accounts {accounts}\n# HELP mtl_markets Number of paper markets.\n# TYPE mtl_markets gauge\nmtl_markets {markets}\n# HELP mtl_trades_total Committed paper trades.\n# TYPE mtl_trades_total counter\nmtl_trades_total {trades}\n# HELP mtl_reserve_lamports Aggregate paper reserve lamports.\n# TYPE mtl_reserve_lamports gauge\nmtl_reserve_lamports {reserves}\n"))
    }).await?;
    state.metrics.render(&mut snapshot);
    Ok((
        [(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )],
        snapshot,
    ))
}
