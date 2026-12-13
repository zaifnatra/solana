//! PostgreSQL account valuation using the existing average cost position model.

use crate::{
    INITIAL_CASH, curve, internal,
    pg_trading::{amount, api_error},
    portfolio::{Position, signed},
};
use postgres::{GenericClient, fallible_iterator::FallibleIterator};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(crate) fn account(db: &mut impl GenericClient, id: &str, cash: u64) -> crate::Result<Value> {
    let mut positions: BTreeMap<String, Position> = BTreeMap::new();
    let mut expected_cash = i128::from(INITIAL_CASH);
    // Stream the full ledger: accounting must not truncate to the receipt page
    // or allocate one Row for every historical trade.
    let mut trades = db.query_raw(
        "SELECT symbol,side,quantity,total_lamports FROM trades WHERE account_id=$1 ORDER BY seq",
        [&id],
    ).map_err(|error| api_error(error.into()))?;
    while let Some(row) = trades.next().map_err(|error| api_error(error.into()))? {
        let symbol: String = row.try_get(0).map_err(|error| api_error(error.into()))?;
        let side: String = row.try_get(1).map_err(|error| api_error(error.into()))?;
        let quantity = amount(&row, 2).map_err(api_error)?;
        let total = amount(&row, 3).map_err(api_error)?;
        positions
            .entry(symbol)
            .or_default()
            .apply(&side, quantity, total)?;
        expected_cash += if side == "buy" {
            -i128::from(total)
        } else {
            i128::from(total)
        };
    }
    drop(trades);
    let cash_complete = expected_cash == i128::from(cash);
    let holdings_rows = db.query(
        "SELECT h.symbol,h.quantity,m.supply FROM holdings h JOIN markets m USING(symbol) WHERE account_id=$1 AND quantity>0 ORDER BY h.symbol",
        &[&id],
    ).map_err(|error| api_error(error.into()))?;
    let mut holdings = Vec::new();
    let mut value = 0_u64;
    let mut basis = 0_u64;
    for row in &holdings_rows {
        let symbol: String = row.try_get(0).map_err(|error| api_error(error.into()))?;
        let quantity = amount(row, 1).map_err(api_error)?;
        let supply = amount(row, 2).map_err(api_error)?;
        let gross = curve::sell_refund(supply, quantity).ok_or_else(internal)?;
        let liquidation = gross - curve::fee(gross);
        let position = positions.entry(symbol.clone()).or_default();
        position.complete &= cash_complete && position.quantity == quantity;
        value = value.checked_add(liquidation).ok_or_else(internal)?;
        basis = basis.checked_add(position.basis).ok_or_else(internal)?;
        holdings.push(json!({
            "symbol":symbol, "quantity":quantity, "liquidation_lamports":liquidation,
            "history_complete":position.complete,
            "cost_basis_lamports":position.complete.then_some(position.basis),
            "realized_pnl_lamports":position.complete.then_some(signed(position.realized)?),
            "unrealized_pnl_lamports":position.complete.then_some(signed(i128::from(liquidation)-i128::from(position.basis))?),
        }));
        position.quantity = 0;
    }
    let complete = cash_complete && positions.values().all(|p| p.complete && p.quantity == 0);
    let realized: i128 = positions.values().map(|p| p.realized).sum();
    let portfolio_value = cash.checked_add(value).ok_or_else(internal)?;
    Ok(json!({
        "cash_lamports":cash, "holdings":holdings, "mode":"paper",
        "performance": {
            "cost_basis_method":"average_cost",
            "history_complete":complete,
            "starting_balance_lamports":INITIAL_CASH,
            "holdings_value_lamports":value,
            "portfolio_value_lamports":portfolio_value,
            "total_change_lamports":signed(i128::from(portfolio_value)-i128::from(INITIAL_CASH))?,
            "cost_basis_lamports":complete.then_some(basis),
            "realized_pnl_lamports":complete.then_some(signed(realized)?),
            "unrealized_pnl_lamports":complete.then_some(signed(i128::from(value)-i128::from(basis))?),
        }
    }))
}
