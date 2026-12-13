//! Committed paper-trade events for a future asynchronous Kafka relay.
use crate::{Result, TRADE_COLUMNS, Trade, internal, trade_row};
use rusqlite::{Transaction, params};
use serde::Serialize;
use std::collections::HashMap;

#[derive(Serialize)]
struct TradeEvent<'a> {
    event_id: &'a str,
    schema_version: u8,
    source: &'static str,
    #[serde(rename = "type")]
    event_type: &'static str,
    market: &'a str,
    occurred_at_ms: u64,
    side: &'a str,
    quantity: String,
    gross_lamports: String,
    fee_lamports: String,
    total_lamports: String,
    supply_after: String,
}

pub(crate) fn append(tx: &Transaction<'_>, trade: &Trade, supply_after: u64) -> Result<()> {
    let (occurred_at_ms, payload) = payload(trade, supply_after)?;
    tx.execute(
        "INSERT INTO analytics_outbox(event_id,schema_version,event_type,occurred_at_ms,payload_json) VALUES(?1,1,'trade.executed',?2,?3)",
        params![trade.id, occurred_at_ms, payload],
    )?;
    Ok(())
}

pub(crate) fn payload(trade: &Trade, supply_after: u64) -> Result<(u64, String)> {
    let occurred_at_ms = trade.created_at.checked_mul(1_000).ok_or_else(internal)?;
    let event = TradeEvent {
        event_id: &trade.id,
        schema_version: 1,
        source: "paper",
        event_type: "trade.executed",
        market: &trade.symbol,
        occurred_at_ms,
        side: &trade.side,
        quantity: trade.quantity.to_string(),
        gross_lamports: trade.gross_lamports.to_string(),
        fee_lamports: trade.fee_lamports.to_string(),
        total_lamports: trade.total_lamports.to_string(),
        supply_after: supply_after.to_string(),
    };
    let payload = serde_json::to_string(&event).map_err(|_| internal())?;
    Ok((occurred_at_ms, payload))
}

/// Upgrade old databases without changing receipts or their audit hashes.
pub(crate) fn backfill(tx: &Transaction<'_>) -> Result<()> {
    let mut supplies: HashMap<String, u64> = HashMap::new();
    let mut stmt = tx.prepare(&format!(
        "SELECT {TRADE_COLUMNS} FROM trades ORDER BY rowid"
    ))?;
    let trades = stmt.query_map([], trade_row)?;
    for row in trades {
        let trade = row?;
        let supply = supplies.entry(trade.symbol.clone()).or_default();
        *supply = match trade.side.as_str() {
            "buy" => supply.checked_add(trade.quantity),
            "sell" => supply.checked_sub(trade.quantity),
            _ => None,
        }
        .ok_or_else(internal)?;
        append(tx, &trade, *supply)?;
    }
    Ok(())
}
