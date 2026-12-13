#[path = "common/postgres.rs"]
mod support;

use axum::http::StatusCode;
use mtl_service::INITIAL_CASH;
use serde_json::{Value, json};
use support::Database;

fn trade(db: &Database, token: &str, side: &str, quantity: u64) {
    db.expect("POST", "/api/v1/orders", token,
        json!({"symbol":"ECHO","side":side,"quantity":quantity,"limit_lamports":if side=="buy" {INITIAL_CASH} else {0},"expires_at":mtl_service::now()+30,"idempotency_key":uuid::Uuid::new_v4().to_string()}),
        StatusCode::OK);
}

fn account(db: &Database, token: &str) -> Value {
    let account = db.expect("GET", "/api/v1/account", token, Value::Null, StatusCode::OK);
    let p = &account["performance"];
    assert_eq!(p["history_complete"], true);
    assert_eq!(
        p["realized_pnl_lamports"].as_i64().unwrap()
            + p["unrealized_pnl_lamports"].as_i64().unwrap(),
        p["total_change_lamports"].as_i64().unwrap()
    );
    assert_eq!(
        account["cash_lamports"].as_u64().unwrap() + p["holdings_value_lamports"].as_u64().unwrap(),
        p["portfolio_value_lamports"].as_u64().unwrap()
    );
    account
}

#[test]
fn postgres_average_cost_handles_partial_sales_rebuy_and_full_exit() {
    let Some(db) = Database::new() else { return };
    let token = db.session();
    assert_eq!(
        account(&db, &token)["performance"]["total_change_lamports"],
        0
    );
    trade(&db, &token, "buy", 10);
    let bought = account(&db, &token);
    assert_eq!(bought["holdings"][0]["cost_basis_lamports"], 52_500_000);
    assert_eq!(bought["holdings"][0]["unrealized_pnl_lamports"], -5_000_000);
    trade(&db, &token, "sell", 4);
    let partial = account(&db, &token);
    assert_eq!(partial["holdings"][0]["cost_basis_lamports"], 31_500_000);
    assert_eq!(partial["holdings"][0]["realized_pnl_lamports"], 9_400_000);
    trade(&db, &token, "buy", 2);
    let rebought = account(&db, &token);
    assert_eq!(rebought["holdings"][0]["cost_basis_lamports"], 46_200_000);
    assert_eq!(
        rebought["performance"]["unrealized_pnl_lamports"],
        -15_800_000
    );
    trade(&db, &token, "sell", 8);
    let exited = account(&db, &token);
    assert_eq!(exited["holdings"], json!([]));
    assert_eq!(exited["performance"]["cost_basis_lamports"], 0);
    assert_eq!(exited["performance"]["realized_pnl_lamports"], -6_400_000);
    trade(&db, &token, "buy", 2);
    let reopened = account(&db, &token);
    assert_eq!(reopened["holdings"][0]["cost_basis_lamports"], 2_100_000);
    assert_eq!(reopened["holdings"][0]["realized_pnl_lamports"], -6_400_000);
    trade(&db, &token, "sell", 2);
    assert_eq!(
        account(&db, &token)["performance"]["realized_pnl_lamports"],
        -6_600_000
    );
}

#[test]
fn postgres_valuation_streams_the_complete_ledger_in_sequence_order() {
    let Some(db) = Database::new() else { return };
    let token = db.session();
    let other = db.session();
    for _ in 0..600 {
        trade(&db, &token, "buy", 1);
        trade(&db, &token, "sell", 1);
    }
    trade(&db, &token, "buy", 2);
    // Timestamps are not settlement order. Reverse them to exercise seq ordering
    // while retaining over ten times the receipt endpoint's 100-row page size.
    db.pool()
        .get()
        .unwrap()
        .execute("UPDATE trades SET created_at=100000-seq", &[])
        .unwrap();
    let receipts = db.expect("GET", "/api/v1/orders", &token, Value::Null, StatusCode::OK);
    assert_eq!(receipts["orders"].as_array().unwrap().len(), 100);
    assert_eq!(receipts["orders"][0]["quantity"], 2);
    let current = account(&db, &token);
    assert_eq!(current["performance"]["realized_pnl_lamports"], -30_000_000);
    assert_eq!(current["performance"]["unrealized_pnl_lamports"], -200_000);
    assert_eq!(current["performance"]["cost_basis_lamports"], 2_100_000);
    let untouched = account(&db, &other);
    assert_eq!(untouched["performance"]["total_change_lamports"], 0);
    assert_eq!(untouched["holdings"], json!([]));
    assert_eq!(
        db.expect("GET", "/api/v1/orders", &other, Value::Null, StatusCode::OK)["orders"],
        json!([])
    );
}
