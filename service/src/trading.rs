//! Paper markets, fee-inclusive quotes, and atomic order settlement.
use super::*;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/markets", get(markets))
        .route("/api/v1/quotes", post(quote))
        .route("/api/v1/orders", post(order).get(orders))
}

#[derive(Serialize)]
struct Market {
    symbol: String,
    name: String,
    genre: String,
    supply: u64,
    reserve_lamports: u64,
    next_token_lamports: u64,
}
async fn markets(State(state): State<AppState>) -> Result<Json<Value>> {
    state
        .run(|db| {
            let mut stmt =
                db.prepare("SELECT symbol,name,genre,supply,reserve FROM markets ORDER BY symbol")?;
            let rows = stmt
                .query_map([], |r| {
                    let supply = r.get(3)?;
                    Ok(Market {
                        symbol: r.get(0)?,
                        name: r.get(1)?,
                        genre: r.get(2)?,
                        supply,
                        reserve_lamports: r.get(4)?,
                        next_token_lamports: curve::buy_cost(supply, 1).unwrap(),
                    })
                })?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            Ok(Json(
                json!({"markets":rows, "mode":"paper", "fee_bps":curve::FEE_BPS}),
            ))
        })
        .await
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Buy,
    Sell,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct QuoteRequest {
    pub symbol: String,
    pub side: Side,
    pub quantity: u64,
}
#[derive(Debug, Serialize, Deserialize)]
pub struct Quote {
    pub symbol: String,
    pub side: Side,
    pub quantity: u64,
    pub gross_lamports: u64,
    pub fee_lamports: u64,
    pub total_lamports: u64,
    pub expires_at: u64,
}
fn price(db: &Connection, request: &QuoteRequest) -> Result<Quote> {
    if request.quantity == 0 || request.quantity > MAX_ORDER {
        return Err(invalid("Quantity must be between 1 and 10000 whole tokens"));
    }
    let supply: u64 = db
        .query_row(
            "SELECT supply FROM markets WHERE symbol=?1",
            [&request.symbol],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(ApiError(StatusCode::NOT_FOUND, "Market not found"))?;
    quote_for_supply(request, supply)
}
pub(crate) fn quote_for_supply(request: &QuoteRequest, supply: u64) -> Result<Quote> {
    if request.quantity == 0 || request.quantity > MAX_ORDER {
        return Err(invalid("Quantity must be between 1 and 10000 whole tokens"));
    }
    let gross = match request.side {
        Side::Buy => {
            if supply + request.quantity > MAX_SUPPLY {
                return Err(invalid("Market supply limit reached"));
            }
            curve::buy_cost(supply, request.quantity)
        }
        Side::Sell => curve::sell_refund(supply, request.quantity),
    }
    .ok_or(invalid("Quantity exceeds market supply"))?;
    let fee = curve::fee(gross);
    Ok(Quote {
        symbol: request.symbol.clone(),
        side: request.side.clone(),
        quantity: request.quantity,
        gross_lamports: gross,
        fee_lamports: fee,
        total_lamports: match request.side {
            Side::Buy => gross + fee,
            Side::Sell => gross - fee,
        },
        expires_at: now() + 30,
    })
}
async fn quote(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<QuoteRequest>,
) -> Result<Json<Quote>> {
    let hash = token_hash(&headers)?;
    state
        .run(move |db| {
            authenticate(db, &hash)?;
            Ok(Json(price(db, &request)?))
        })
        .await
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct OrderRequest {
    pub symbol: String,
    pub side: Side,
    pub quantity: u64,
    /// Maximum total debit for a buy, minimum net credit for a sell.
    pub limit_lamports: u64,
    pub expires_at: u64,
    pub idempotency_key: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Trade {
    pub id: String,
    pub symbol: String,
    pub side: String,
    pub quantity: u64,
    pub gross_lamports: u64,
    pub fee_lamports: u64,
    pub total_lamports: u64,
    pub created_at: u64,
}
pub(crate) fn trade_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Trade> {
    Ok(Trade {
        id: r.get(0)?,
        symbol: r.get(1)?,
        side: r.get(2)?,
        quantity: r.get(3)?,
        gross_lamports: r.get(4)?,
        fee_lamports: r.get(5)?,
        total_lamports: r.get(6)?,
        created_at: r.get(7)?,
    })
}
pub(crate) const TRADE_COLUMNS: &str =
    "id,symbol,side,quantity,gross_lamports,fee_lamports,total_lamports,created_at";
async fn order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<OrderRequest>,
) -> Result<Json<Trade>> {
    let side = match request.side {
        Side::Buy => "buy",
        Side::Sell => "sell",
    };
    let result = match token_hash(&headers) {
        Ok(hash) => state.run(move |db| execute(db, &hash, request)).await,
        Err(error) => Err(error),
    };
    let outcome = match &result {
        Ok((_, true)) => OrderOutcome::Replayed,
        Ok((_, false)) => OrderOutcome::Filled,
        Err(error) => order_outcome(error),
    };
    state.metrics.record_order(side, outcome);
    result.map(|(trade, _)| Json(trade))
}

const PRICE_ABOVE_LIMIT: &str = "Price moved above your limit; refresh the quote";
const PRICE_BELOW_LIMIT: &str = "Price moved below your limit; refresh the quote";
const NO_PAPER_SOL: &str = "Insufficient paper SOL";
const NO_TOKENS: &str = "Insufficient token balance";
const QUOTE_EXPIRED: &str = "Quote expired; request a fresh quote";
const KEY_REUSED: &str = "Idempotency key already used for a different order";

pub(crate) fn order_outcome(error: &ApiError) -> OrderOutcome {
    match (error.0, error.1) {
        (_, PRICE_ABOVE_LIMIT | PRICE_BELOW_LIMIT) => OrderOutcome::PriceMoved,
        (_, NO_PAPER_SOL | NO_TOKENS) => OrderOutcome::InsufficientFunds,
        (_, QUOTE_EXPIRED) => OrderOutcome::QuoteExpired,
        (_, KEY_REUSED) => OrderOutcome::IdempotencyConflict,
        (StatusCode::SERVICE_UNAVAILABLE, _) => OrderOutcome::Busy,
        (status, _) if status.is_server_error() => OrderOutcome::Error,
        _ => OrderOutcome::Rejected,
    }
}

/// Settle one order. The flag is true when an identical earlier request is replayed.
fn execute(db: &mut Connection, hash: &str, request: OrderRequest) -> Result<(Trade, bool)> {
    if Uuid::parse_str(&request.idempotency_key).is_err() {
        return Err(invalid("Idempotency key must be a UUID"));
    }
    let serialized = serde_json::to_string(&request).map_err(|_| internal())?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (account_id, cash) = authenticate(&tx, hash)?;
    let existing: Option<String> = tx
        .query_row(
            "SELECT request_json FROM trades WHERE account_id=?1 AND idempotency_key=?2",
            params![account_id, request.idempotency_key],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(original) = existing {
        if original != serialized {
            return Err(conflict(KEY_REUSED));
        }
        // A retry remains valid after the quote expires; it returns the committed receipt.
        let trade = tx.query_row(
            &format!(
                "SELECT {TRADE_COLUMNS} FROM trades WHERE account_id=?1 AND idempotency_key=?2"
            ),
            params![account_id, request.idempotency_key],
            trade_row,
        )?;
        return Ok((trade, true));
    }
    let timestamp = now();
    if request.expires_at <= timestamp || request.expires_at > timestamp + 60 {
        return Err(conflict(QUOTE_EXPIRED));
    }
    let quote = price(
        &tx,
        &QuoteRequest {
            symbol: request.symbol.clone(),
            side: request.side.clone(),
            quantity: request.quantity,
        },
    )?;
    let holding: u64 = tx
        .query_row(
            "SELECT quantity FROM holdings WHERE account_id=?1 AND symbol=?2",
            params![account_id, request.symbol],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0);
    let (new_cash, new_holding, delta) = match request.side {
        Side::Buy => {
            if quote.total_lamports > request.limit_lamports {
                return Err(conflict(PRICE_ABOVE_LIMIT));
            }
            if cash < quote.total_lamports {
                return Err(invalid(NO_PAPER_SOL));
            }
            (
                cash - quote.total_lamports,
                holding + request.quantity,
                1_i64,
            )
        }
        Side::Sell => {
            if quote.total_lamports < request.limit_lamports {
                return Err(conflict(PRICE_BELOW_LIMIT));
            }
            if holding < request.quantity {
                return Err(invalid(NO_TOKENS));
            }
            (
                cash.checked_add(quote.total_lamports)
                    .ok_or_else(internal)?,
                holding - request.quantity,
                -1_i64,
            )
        }
    };
    tx.execute(
        "UPDATE accounts SET cash=?1 WHERE id=?2",
        params![new_cash, account_id],
    )?;
    tx.execute("INSERT INTO holdings(account_id,symbol,quantity) VALUES(?1,?2,?3) ON CONFLICT(account_id,symbol) DO UPDATE SET quantity=excluded.quantity",
        params![account_id,request.symbol,new_holding])?;
    tx.execute(
        "UPDATE markets SET supply=supply+?1,reserve=reserve+?2 WHERE symbol=?3",
        params![
            delta * request.quantity as i64,
            delta * quote.gross_lamports as i64,
            request.symbol
        ],
    )?;
    let trade = Trade {
        id: Uuid::new_v4().to_string(),
        symbol: request.symbol,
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
    tx.execute("INSERT INTO trades(id,account_id,idempotency_key,request_json,symbol,side,quantity,gross_lamports,fee_lamports,total_lamports,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
        params![trade.id,account_id,request.idempotency_key,serialized,trade.symbol,trade.side,trade.quantity,trade.gross_lamports,trade.fee_lamports,trade.total_lamports,trade.created_at])?;
    audit::append(&tx, &account_id, &trade).map_err(audit::api_error)?;
    let supply_after: u64 = tx.query_row(
        "SELECT supply FROM markets WHERE symbol=?1",
        [&trade.symbol],
        |row| row.get(0),
    )?;
    outbox::append(&tx, &trade, supply_after)?;
    tx.commit()?;
    Ok((trade, false))
}
async fn orders(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    let hash = token_hash(&headers)?;
    state.run(move |db| {
        let (id,_) = authenticate(db,&hash)?;
        let mut stmt = db.prepare(&format!("SELECT {TRADE_COLUMNS} FROM trades WHERE account_id=?1 ORDER BY rowid DESC LIMIT 100"))?;
        let trades = stmt.query_map([id],trade_row)?.collect::<std::result::Result<Vec<_>,_>>()?;
        Ok(Json(json!({"orders":trades})))
    }).await
}
