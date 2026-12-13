//! PostgreSQL paper settlement and HTTP routes, selected by MTL_DATABASE_URL.
//! The SQLite backend remains available during the cutover transition.

use crate::{
    ApiError, INITIAL_CASH, OrderRequest, Quote, QuoteRequest, Side, Trade, audit, internal,
    invalid,
    metrics::{Admission, Metrics, OrderOutcome},
    now, outbox, pg, trading,
};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode, header},
    middleware,
    response::IntoResponse,
    routing::{get, post},
};
use postgres::{GenericClient, IsolationLevel, Row};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::Digest;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::Semaphore;
use tower_http::trace::TraceLayer;
use uuid::Uuid;

type PgResult<T> = Result<T, pg::WriteError<ApiError>>;

fn domain(error: ApiError) -> pg::WriteError<ApiError> {
    pg::WriteError::Domain(error)
}

pub(crate) fn api_error(error: pg::WriteError<ApiError>) -> ApiError {
    match error {
        pg::WriteError::Database(error) => {
            tracing::error!(%error, "PostgreSQL operation failed");
            ApiError(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Storage operation failed",
            )
        }
        pg::WriteError::Domain(error) => error,
        pg::WriteError::Busy => ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "Service busy; retry shortly",
        ),
    }
}

pub(crate) fn snapshot<T>(
    pool: &pg::PgPool,
    work: impl FnOnce(&mut postgres::Transaction<'_>) -> crate::Result<T>,
) -> crate::Result<T> {
    let mut db = pool.get().map_err(|_| api_error(pg::WriteError::Busy))?;
    let mut tx = db
        .build_transaction()
        .isolation_level(IsolationLevel::RepeatableRead)
        .read_only(true)
        .start()
        .map_err(|error| api_error(error.into()))?;
    let result = work(&mut tx)?;
    tx.commit().map_err(|error| api_error(error.into()))?;
    Ok(result)
}

fn stored(value: u64) -> PgResult<i64> {
    i64::try_from(value).map_err(|_| domain(internal()))
}

pub(crate) fn amount(row: &Row, index: usize) -> PgResult<u64> {
    let stored: i64 = row.try_get(index)?;
    u64::try_from(stored).map_err(|_| domain(internal()))
}

pub(crate) fn authenticate(db: &mut impl GenericClient, hash: &str) -> PgResult<(String, u64)> {
    let row = db
        .query_opt("SELECT id,cash FROM accounts WHERE token_hash=$1", &[&hash])?
        .ok_or_else(|| {
            domain(ApiError(
                StatusCode::UNAUTHORIZED,
                "Paper account no longer exists",
            ))
        })?;
    Ok((row.try_get(0)?, amount(&row, 1)?))
}

fn price(db: &mut impl GenericClient, request: &QuoteRequest) -> PgResult<Quote> {
    if request.quantity == 0 || request.quantity > crate::MAX_ORDER {
        return Err(domain(invalid(
            "Quantity must be between 1 and 10000 whole tokens",
        )));
    }
    let row = db
        .query_opt(
            "SELECT supply FROM markets WHERE symbol=$1",
            &[&request.symbol],
        )?
        .ok_or_else(|| domain(ApiError(StatusCode::NOT_FOUND, "Market not found")))?;
    trading::quote_for_supply(request, amount(&row, 0)?).map_err(domain)
}

fn trade_row(row: &Row) -> PgResult<Trade> {
    Ok(Trade {
        id: row.try_get(0)?,
        symbol: row.try_get(1)?,
        side: row.try_get(2)?,
        quantity: amount(row, 3)?,
        gross_lamports: amount(row, 4)?,
        fee_lamports: amount(row, 5)?,
        total_lamports: amount(row, 6)?,
        created_at: amount(row, 7)?,
    })
}

pub fn create_session(pool: &pg::PgPool, max_accounts: u64) -> crate::Result<(String, String)> {
    if !(1..=10_000).contains(&max_accounts) {
        return Err(invalid("Account cap must be between 1 and 10000"));
    }
    pg::serializable(pool, |tx| {
        let count: i64 = tx.query_one("SELECT COUNT(*) FROM accounts", &[])?.get(0);
        if u64::try_from(count).map_err(|_| domain(internal()))? >= max_accounts {
            return Err(domain(ApiError(
                StatusCode::SERVICE_UNAVAILABLE,
                "Paper account capacity reached",
            )));
        }
        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let hash = format!("{:x}", sha2::Sha256::digest(token.as_bytes()));
        let id = Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO accounts(id,token_hash,cash,created_at) VALUES($1,$2,$3,$4)",
            &[&id, &hash, &stored(INITIAL_CASH)?, &stored(now())?],
        )?;
        tx.execute("INSERT INTO profiles(account_id) VALUES($1)", &[&id])?;
        Ok((token, id))
    })
    .map(|(session, _)| session)
    .map_err(api_error)
}

pub fn quote(pool: &pg::PgPool, hash: &str, request: &QuoteRequest) -> crate::Result<Quote> {
    let mut db = pool.get().map_err(|_| api_error(pg::WriteError::Busy))?;
    authenticate(&mut *db, hash).map_err(api_error)?;
    price(&mut *db, request).map_err(api_error)
}

/// Settle one order. The flag is true when an identical earlier request is replayed.
pub fn execute_order(
    pool: &pg::PgPool,
    hash: &str,
    request: &OrderRequest,
) -> crate::Result<(Trade, bool)> {
    if Uuid::parse_str(&request.idempotency_key).is_err() {
        return Err(invalid("Idempotency key must be a UUID"));
    }
    let serialized = serde_json::to_string(request).map_err(|_| internal())?;
    pg::serializable(pool, |tx| {
        let (account_id, cash) = authenticate(tx, hash)?;
        let existing = tx.query_opt(
            "SELECT request_json FROM trades WHERE account_id=$1 AND idempotency_key=$2",
            &[&account_id, &request.idempotency_key],
        )?;
        if let Some(existing) = existing {
            let original: String = existing.try_get(0)?;
            if original != serialized {
                return Err(domain(ApiError(
                    StatusCode::CONFLICT,
                    "Idempotency key already used for a different order",
                )));
            }
            let row = tx.query_one(
                "SELECT id,symbol,side,quantity,gross_lamports,fee_lamports,total_lamports,created_at FROM trades WHERE account_id=$1 AND idempotency_key=$2",
                &[&account_id, &request.idempotency_key],
            )?;
            return Ok((trade_row(&row)?, true));
        }
        let timestamp = now();
        if request.expires_at <= timestamp || request.expires_at > timestamp + 60 {
            return Err(domain(ApiError(
                StatusCode::CONFLICT,
                "Quote expired; request a fresh quote",
            )));
        }
        let quote = price(
            tx,
            &QuoteRequest {
                symbol: request.symbol.clone(),
                side: request.side.clone(),
                quantity: request.quantity,
            },
        )?;
        let holding = tx.query_opt(
            "SELECT quantity FROM holdings WHERE account_id=$1 AND symbol=$2",
            &[&account_id, &request.symbol],
        )?;
        let holding = holding.map(|row| amount(&row, 0)).transpose()?.unwrap_or(0);
        let (new_cash, new_holding, delta) = match request.side {
            Side::Buy => {
                if quote.total_lamports > request.limit_lamports {
                    return Err(domain(ApiError(
                        StatusCode::CONFLICT,
                        "Price moved above your limit; refresh the quote",
                    )));
                }
                if cash < quote.total_lamports {
                    return Err(domain(invalid("Insufficient paper SOL")));
                }
                (
                    cash - quote.total_lamports,
                    holding + request.quantity,
                    1_i64,
                )
            }
            Side::Sell => {
                if quote.total_lamports < request.limit_lamports {
                    return Err(domain(ApiError(
                        StatusCode::CONFLICT,
                        "Price moved below your limit; refresh the quote",
                    )));
                }
                if holding < request.quantity {
                    return Err(domain(invalid("Insufficient token balance")));
                }
                (
                    cash.checked_add(quote.total_lamports)
                        .ok_or_else(|| domain(internal()))?,
                    holding - request.quantity,
                    -1_i64,
                )
            }
        };
        tx.execute(
            "UPDATE accounts SET cash=$1 WHERE id=$2",
            &[&stored(new_cash)?, &account_id],
        )?;
        tx.execute(
            "INSERT INTO holdings(account_id,symbol,quantity) VALUES($1,$2,$3) ON CONFLICT(account_id,symbol) DO UPDATE SET quantity=excluded.quantity",
            &[&account_id, &request.symbol, &stored(new_holding)?],
        )?;
        tx.execute(
            "UPDATE markets SET supply=supply+$1,reserve=reserve+$2 WHERE symbol=$3",
            &[
                &(delta * stored(request.quantity)?),
                &(delta * stored(quote.gross_lamports)?),
                &request.symbol,
            ],
        )?;
        let trade = Trade {
            id: Uuid::new_v4().to_string(),
            symbol: request.symbol.clone(),
            side: match request.side {
                Side::Buy => "buy",
                Side::Sell => "sell",
            }
            .into(),
            quantity: request.quantity,
            gross_lamports: quote.gross_lamports,
            fee_lamports: quote.fee_lamports,
            total_lamports: quote.total_lamports,
            created_at: timestamp,
        };
        tx.execute(
            "INSERT INTO trades(id,account_id,idempotency_key,request_json,symbol,side,quantity,gross_lamports,fee_lamports,total_lamports,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
            &[&trade.id, &account_id, &request.idempotency_key, &serialized, &trade.symbol, &trade.side,
              &stored(trade.quantity)?, &stored(trade.gross_lamports)?, &stored(trade.fee_lamports)?,
              &stored(trade.total_lamports)?, &stored(trade.created_at)?],
        )?;
        let head = tx.query_opt(
            "SELECT sequence,entry_hash FROM trade_audit WHERE account_id=$1 ORDER BY sequence DESC LIMIT 1",
            &[&account_id],
        )?;
        let (sequence, previous_hash) = match head {
            Some(row) => (amount(&row, 0)?.checked_add(1).ok_or_else(|| domain(internal()))?, row.try_get::<_, String>(1)?),
            None => (1, audit::genesis(&account_id)),
        };
        let hash = audit::entry_hash(&account_id, sequence, &previous_hash, &trade);
        tx.execute(
            "INSERT INTO trade_audit(account_id,sequence,trade_id,previous_hash,entry_hash) VALUES($1,$2,$3,$4,$5)",
            &[&account_id, &stored(sequence)?, &trade.id, &previous_hash, &hash],
        )?;
        let supply_after = tx.query_one(
            "SELECT supply FROM markets WHERE symbol=$1",
            &[&trade.symbol],
        )?;
        let supply_after = amount(&supply_after, 0)?;
        let (occurred_at_ms, payload) = outbox::payload(&trade, supply_after).map_err(domain)?;
        tx.execute(
            "INSERT INTO analytics_outbox(event_id,schema_version,event_type,occurred_at_ms,payload_json) VALUES($1,1,'trade.executed',$2,$3)",
            &[&trade.id, &stored(occurred_at_ms)?, &payload],
        )?;
        Ok((trade, false))
    })
    .map(|(result, _)| result)
    .map_err(api_error)
}

#[derive(Clone)]
pub struct PgAppState {
    pool: Arc<PoolHolder>,
    capacity: Arc<Semaphore>,
    max_accounts: u64,
    signup_window: Arc<Mutex<(Instant, u32)>>,
    metrics: Metrics,
}

// The synchronous postgres client starts a Tokio runtime when a connection is
// dropped. Keep the final pool drop off an async executor thread at shutdown.
struct PoolHolder(Option<pg::PgPool>);

impl Drop for PoolHolder {
    fn drop(&mut self) {
        if let Some(pool) = self.0.take() {
            std::thread::spawn(move || drop(pool));
        }
    }
}

impl PgAppState {
    pub fn new(pool: pg::PgPool, max_accounts: u64) -> crate::Result<Self> {
        if !(1..=10_000).contains(&max_accounts) {
            return Err(invalid("Account cap must be between 1 and 10000"));
        }
        let metrics = pool.metrics();
        Ok(Self {
            pool: Arc::new(PoolHolder(Some(pool))),
            capacity: Arc::new(Semaphore::new(64)),
            max_accounts,
            signup_window: Arc::new(Mutex::new((Instant::now(), 0))),
            metrics,
        })
    }

    pub(crate) async fn run<T: Send + 'static>(
        &self,
        operation: impl FnOnce(pg::PgPool) -> crate::Result<T> + Send + 'static,
    ) -> crate::Result<T> {
        let permit = self.capacity.clone().try_acquire_owned().map_err(|_| {
            self.metrics.record_admission(Admission::Busy);
            ApiError(
                StatusCode::SERVICE_UNAVAILABLE,
                "Service busy; retry shortly",
            )
        })?;
        let pool = self
            .pool
            .0
            .as_ref()
            .expect("pool lives with app state")
            .clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            operation(pool)
        })
        .await
        .map_err(|_| internal())?
    }
}

/// PostgreSQL routes for trading, social state, portfolio valuation and audit.
pub fn router(state: PgAppState) -> Router {
    let tracked = state.metrics.clone();
    Router::new()
        .route(
            "/healthz",
            get(|| async { Json(json!({"status":"ok","mode":"paper"})) }),
        )
        .route("/readyz", get(ready))
        .route("/metrics", get(metrics))
        .route("/api/v1/sessions", post(session))
        .route("/api/v1/account", get(account_route))
        .route("/api/v1/audit", get(audit_route))
        .route("/api/v1/markets", get(markets))
        .route("/api/v1/quotes", post(quote_route))
        .route("/api/v1/orders", post(order_route).get(orders))
        .merge(crate::pg_social::routes())
        .route(
            "/api/{*path}",
            get(|| async { ApiError(StatusCode::NOT_FOUND, "Unknown API endpoint") }),
        )
        .layer(DefaultBodyLimit::max(16 * 1024))
        .layer(middleware::from_fn(crate::response_headers))
        .layer(TraceLayer::new_for_http())
        .layer(middleware::from_fn_with_state(
            tracked,
            crate::metrics::track,
        ))
        .with_state(state)
}

pub fn metrics_router(state: PgAppState) -> Router {
    Router::new()
        .route("/metrics", get(metrics))
        .with_state(state)
}

async fn metrics(State(state): State<PgAppState>) -> crate::Result<impl IntoResponse> {
    let aggregates = state.run(|pool| {
        let mut db = pool.get().map_err(|_| api_error(pg::WriteError::Busy))?;
        let accounts: i64 = db.query_one("SELECT COUNT(*) FROM accounts", &[]).map_err(|error| api_error(error.into()))?.get(0);
        let markets: i64 = db.query_one("SELECT COUNT(*) FROM markets", &[]).map_err(|error| api_error(error.into()))?.get(0);
        let trades: i64 = db.query_one("SELECT COUNT(*) FROM trades", &[]).map_err(|error| api_error(error.into()))?.get(0);
        let reserves: i64 = db.query_one("SELECT COALESCE(SUM(reserve),0)::bigint FROM markets", &[]).map_err(|error| api_error(error.into()))?.get(0);
        Ok(format!("# HELP mtl_accounts Number of paper accounts.\n# TYPE mtl_accounts gauge\nmtl_accounts {accounts}\n# HELP mtl_markets Number of paper markets.\n# TYPE mtl_markets gauge\nmtl_markets {markets}\n# HELP mtl_trades_total Committed paper trades.\n# TYPE mtl_trades_total counter\nmtl_trades_total {trades}\n# HELP mtl_reserve_lamports Aggregate paper reserve lamports.\n# TYPE mtl_reserve_lamports gauge\nmtl_reserve_lamports {reserves}\n"))
    }).await;
    // Keep pool pressure and retry observations scrapeable when PostgreSQL is
    // unavailable. Missing aggregates are not zero balances or zero trades.
    let (mut snapshot, available) = match aggregates {
        Ok(snapshot) => (snapshot, 1),
        Err(_) => (String::new(), 0),
    };
    snapshot.push_str(&format!("# HELP mtl_db_aggregate_scrape_success Whether PostgreSQL aggregates were available for this scrape.\n# TYPE mtl_db_aggregate_scrape_success gauge\nmtl_db_aggregate_scrape_success {available}\n"));
    state
        .pool
        .0
        .as_ref()
        .expect("pool lives with app state")
        .render_pool_metrics(&mut snapshot);
    state.metrics.render(&mut snapshot);
    Ok((
        [(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )],
        snapshot,
    ))
}

async fn ready(State(state): State<PgAppState>) -> crate::Result<Json<Value>> {
    tokio::time::timeout(
        Duration::from_secs(1),
        state.run(|pool| {
            let mut db = pool.get().map_err(|_| api_error(pg::WriteError::Busy))?;
            db.query_one("SELECT 1", &[])
                .map_err(|error| api_error(error.into()))?;
            Ok(())
        }),
    )
    .await
    .map_err(|_| {
        ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "Service busy; retry shortly",
        )
    })??;
    Ok(Json(json!({"status":"ready","mode":"paper"})))
}

async fn session(State(state): State<PgAppState>) -> crate::Result<(StatusCode, Json<Value>)> {
    {
        let mut window = state.signup_window.lock().map_err(|_| internal())?;
        if window.0.elapsed() >= Duration::from_secs(60) {
            *window = (Instant::now(), 0);
        }
        if window.1 >= 30 {
            state.metrics.record_admission(Admission::SignupWindow);
            return Err(ApiError(
                StatusCode::TOO_MANY_REQUESTS,
                "Account creation is busy; retry in one minute",
            ));
        }
        window.1 += 1;
    }
    let cap = state.max_accounts;
    let metrics = state.metrics.clone();
    state
        .run(move |pool| {
            let (token, _) = match create_session(&pool, cap) {
                Ok(session) => session,
                Err(error) => {
                    if error.1 == "Paper account capacity reached" {
                        metrics.record_admission(Admission::Capacity);
                    }
                    return Err(error);
                }
            };
            Ok((
                StatusCode::CREATED,
                Json(json!({"token":token,"cash_lamports":INITIAL_CASH,"mode":"paper"})),
            ))
        })
        .await
}

async fn markets(State(state): State<PgAppState>) -> crate::Result<Json<Value>> {
    state
        .run(|pool| {
            let mut db = pool.get().map_err(|_| api_error(pg::WriteError::Busy))?;
            let rows = db
                .query(
                    "SELECT symbol,name,genre,supply,reserve FROM markets ORDER BY symbol",
                    &[],
                )
                .map_err(|error| api_error(error.into()))?;
            let markets = rows.iter().map(|row| {
            let supply = amount(row, 3).map_err(api_error)?;
            Ok(json!({
                "symbol":row.try_get::<_, String>(0).map_err(|error| api_error(error.into()))?,
                "name":row.try_get::<_, String>(1).map_err(|error| api_error(error.into()))?,
                "genre":row.try_get::<_, String>(2).map_err(|error| api_error(error.into()))?,
                "supply":supply,
                "reserve_lamports":amount(row, 4).map_err(api_error)?,
                "next_token_lamports":crate::curve::buy_cost(supply, 1).ok_or_else(internal)?,
            }))
        }).collect::<crate::Result<Vec<_>>>()?;
            Ok(Json(
                json!({"markets":markets,"mode":"paper","fee_bps":crate::curve::FEE_BPS}),
            ))
        })
        .await
}

async fn quote_route(
    State(state): State<PgAppState>,
    headers: HeaderMap,
    Json(request): Json<QuoteRequest>,
) -> crate::Result<Json<Quote>> {
    let hash = crate::accounts::token_hash(&headers)?;
    state
        .run(move |pool| quote(&pool, &hash, &request).map(Json))
        .await
}

async fn order_route(
    State(state): State<PgAppState>,
    headers: HeaderMap,
    Json(request): Json<OrderRequest>,
) -> crate::Result<Json<Trade>> {
    let side = match request.side {
        Side::Buy => "buy",
        Side::Sell => "sell",
    };
    let result = match crate::accounts::token_hash(&headers) {
        Ok(hash) => {
            state
                .run(move |pool| execute_order(&pool, &hash, &request))
                .await
        }
        Err(error) => Err(error),
    };
    let outcome = match &result {
        Ok((_, true)) => OrderOutcome::Replayed,
        Ok((_, false)) => OrderOutcome::Filled,
        Err(error) => trading::order_outcome(error),
    };
    state.metrics.record_order(side, outcome);
    result.map(|(trade, _)| Json(trade))
}

async fn orders(State(state): State<PgAppState>, headers: HeaderMap) -> crate::Result<Json<Value>> {
    let hash = crate::accounts::token_hash(&headers)?;
    state.run(move |pool| {
        let mut db = pool.get().map_err(|_| api_error(pg::WriteError::Busy))?;
        let (id, _) = authenticate(&mut *db, &hash).map_err(api_error)?;
        let rows = db.query("SELECT id,symbol,side,quantity,gross_lamports,fee_lamports,total_lamports,created_at FROM trades WHERE account_id=$1 ORDER BY seq DESC LIMIT 100", &[&id])
            .map_err(|error| api_error(error.into()))?;
        let trades = rows.iter().map(|row| trade_row(row).map_err(api_error)).collect::<crate::Result<Vec<_>>>()?;
        Ok(Json(json!({"orders":trades})))
    }).await
}

async fn account_route(
    State(state): State<PgAppState>,
    headers: HeaderMap,
) -> crate::Result<Json<Value>> {
    let hash = crate::accounts::token_hash(&headers)?;
    state
        .run(move |pool| {
            snapshot(&pool, |tx| {
                let (id, cash) = authenticate(tx, &hash).map_err(api_error)?;
                crate::pg_portfolio::account(tx, &id, cash).map(Json)
            })
        })
        .await
}

#[derive(Deserialize)]
struct AuditQuery {
    #[serde(default)]
    after: u64,
    through: Option<u64>,
}

async fn audit_route(
    State(state): State<PgAppState>,
    headers: HeaderMap,
    axum::extract::Query(query): axum::extract::Query<AuditQuery>,
) -> crate::Result<Json<crate::audit::Page>> {
    let hash = crate::accounts::token_hash(&headers)?;
    state
        .run(move |pool| {
            let mut db = pool.get().map_err(|_| api_error(pg::WriteError::Busy))?;
            let mut tx = db
                .build_transaction()
                .isolation_level(IsolationLevel::RepeatableRead)
                .read_only(true)
                .start()
                .map_err(|error| api_error(error.into()))?;
            let (account, _) = authenticate(&mut tx, &hash).map_err(api_error)?;
            let head =
                crate::pg_audit::checkpoint(&mut tx, &account).map_err(crate::audit::api_error)?;
            let through = query.through.unwrap_or(head.sequence);
            if query.after > through || through > head.sequence {
                return Err(invalid("Invalid audit range"));
            }
            let page = crate::pg_audit::page(&mut tx, &account, query.after, through)
                .map_err(crate::audit::api_error)?;
            tx.commit().map_err(|error| api_error(error.into()))?;
            Ok(Json(page))
        })
        .await
}
