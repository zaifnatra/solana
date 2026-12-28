//! Rules that move credits and units. No accounts, CPIs or clock access, so every
//! rule is unit-tested on plain structs.

use anchor_lang::prelude::*;

use crate::error::GameError;
use crate::state::{Market, Player, Position, Season};

pub const MICROCREDITS: u64 = 1_000_000;
/// 10,000 credits, granted once per player and season.
pub const INITIAL_GRANT: u64 = 10_000 * MICROCREDITS;
/// Limit for one buy. Sells have no limit, so any position can exit in one order.
pub const MAX_BUY: u64 = 10_000;
pub const MAX_SUPPLY: u64 = 100_000;
pub const MAX_ORDER_LIFETIME: i64 = 60;

#[derive(Clone, Copy)]
pub struct Order {
    pub amount: u64,
    /// Fee-inclusive: the most a buy may debit or the least a sell may credit.
    pub limit: u64,
    pub expires_at: i64,
    pub sequence: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Fill {
    /// Curve integral, before the fee.
    pub gross: u64,
    pub fee: u64,
    /// Debited from a buyer or credited to a seller.
    pub total: u64,
    pub supply_before: u64,
    pub supply_after: u64,
}

fn add(a: u64, b: u64) -> Result<u64> {
    a.checked_add(b)
        .ok_or_else(|| GameError::MathOverflow.into())
}

/// For totals that can only fall short if the books are already wrong.
fn take(a: u64, b: u64) -> Result<u64> {
    a.checked_sub(b)
        .ok_or_else(|| GameError::InvariantViolated.into())
}

fn check_order(player: &Player, order: &Order, now: i64) -> Result<()> {
    require!(order.amount > 0, GameError::InvalidQuantity);
    require!(order.expires_at > now, GameError::OrderExpired);
    let latest = now
        .checked_add(MAX_ORDER_LIFETIME)
        .ok_or(GameError::MathOverflow)?;
    require!(order.expires_at <= latest, GameError::InvalidExpiry);
    require!(
        order.sequence == player.next_sequence,
        GameError::StaleSequence
    );
    Ok(())
}

pub fn check_active(season: &Season, now: i64) -> Result<()> {
    require!(
        season.starts_at <= now && now < season.ends_at,
        GameError::SeasonNotActive
    );
    Ok(())
}

/// Every instruction that changes a balance ends here.
pub fn check_books(season: &Season, market: Option<&Market>) -> Result<()> {
    let held = add(add(season.available, season.reserve)?, season.fees)?;
    require!(held == season.granted, GameError::InvariantViolated);
    if let Some(market) = market {
        let reserve = curve::buy_cost(0, market.supply).ok_or(GameError::MathOverflow)?;
        require!(market.reserve == reserve, GameError::InvariantViolated);
    }
    Ok(())
}

/// Gives a new player the one grant. The caller must have just created `player`.
pub fn grant(season: &mut Season, player: &mut Player, now: i64) -> Result<()> {
    require!(!season.enrollment_paused, GameError::EnrollmentPaused);
    check_active(season, now)?;
    season.players = add(season.players, 1)?;
    season.granted = add(season.granted, INITIAL_GRANT)?;
    season.available = add(season.available, INITIAL_GRANT)?;
    player.available = INITIAL_GRANT;
    player.next_sequence = 1;
    player.enrolled_at = now;
    check_books(season, None)
}

pub fn quote_buy(supply: u64, amount: u64) -> Option<Fill> {
    let gross = curve::buy_cost(supply, amount)?;
    let fee = curve::fee(gross);
    Some(Fill {
        gross,
        fee,
        total: gross.checked_add(fee)?,
        supply_before: supply,
        supply_after: supply.checked_add(amount)?,
    })
}

pub fn quote_sell(supply: u64, amount: u64) -> Option<Fill> {
    let gross = curve::sell_refund(supply, amount)?;
    let fee = curve::fee(gross);
    Some(Fill {
        gross,
        fee,
        total: gross.checked_sub(fee)?,
        supply_before: supply,
        supply_after: supply.checked_sub(amount)?,
    })
}

pub fn buy(
    season: &mut Season,
    market: &mut Market,
    player: &mut Player,
    position: &mut Position,
    order: &Order,
    now: i64,
    slot: u64,
) -> Result<Fill> {
    check_order(player, order, now)?;
    require!(order.amount <= MAX_BUY, GameError::InvalidQuantity);
    check_active(season, now)?;
    require!(!season.buys_paused, GameError::BuysPaused);
    require!(market.buys_enabled, GameError::MarketNotOpen);
    require!(
        add(market.supply, order.amount)? <= market.max_supply.min(MAX_SUPPLY),
        GameError::SupplyLimitExceeded
    );
    let fill = quote_buy(market.supply, order.amount).ok_or(GameError::MathOverflow)?;
    require!(fill.total <= order.limit, GameError::PriceLimitExceeded);
    require!(
        fill.total <= player.available,
        GameError::InsufficientCredits
    );

    player.available = take(player.available, fill.total)?;
    player.next_sequence = add(player.next_sequence, 1)?;
    if position.first_bought_slot == 0 {
        position.first_bought_at = now;
        position.first_bought_slot = slot;
    }
    position.units = add(position.units, order.amount)?;
    market.supply = fill.supply_after;
    market.reserve = add(market.reserve, fill.gross)?;
    market.fees = add(market.fees, fill.fee)?;
    season.available = take(season.available, fill.total)?;
    season.reserve = add(season.reserve, fill.gross)?;
    season.fees = add(season.fees, fill.fee)?;
    check_books(season, Some(market))?;
    Ok(fill)
}

/// Selling ignores the pause, the market switch, the cap and the season's end.
pub fn sell(
    season: &mut Season,
    market: &mut Market,
    player: &mut Player,
    position: &mut Position,
    order: &Order,
    now: i64,
) -> Result<Fill> {
    check_order(player, order, now)?;
    require!(order.amount <= position.units, GameError::InsufficientUnits);
    let fill = quote_sell(market.supply, order.amount).ok_or(GameError::MathOverflow)?;
    require!(fill.total >= order.limit, GameError::PriceLimitExceeded);

    player.available = add(player.available, fill.total)?;
    player.next_sequence = add(player.next_sequence, 1)?;
    position.units = take(position.units, order.amount)?;
    market.supply = fill.supply_after;
    market.reserve = take(market.reserve, fill.gross)?;
    market.fees = add(market.fees, fill.fee)?;
    season.available = add(season.available, fill.total)?;
    season.reserve = take(season.reserve, fill.gross)?;
    season.fees = add(season.fees, fill.fee)?;
    check_books(season, Some(market))?;
    Ok(fill)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_000;

    fn season() -> Season {
        Season {
            season_id: 1,
            starts_at: 0,
            ends_at: 1_000_000,
            enrollment_paused: false,
            buys_paused: false,
            players: 0,
            markets: 0,
            granted: 0,
            available: 0,
            reserve: 0,
            fees: 0,
            bump: 255,
        }
    }

    fn market() -> Market {
        Market {
            season: Pubkey::default(),
            startup_id: [1; 32],
            supply: 0,
            reserve: 0,
            fees: 0,
            max_supply: MAX_SUPPLY,
            buys_enabled: true,
            bump: 255,
        }
    }

    fn blank_player() -> Player {
        Player {
            season: Pubkey::default(),
            wallet: Pubkey::default(),
            enrollment_id: [1; 32],
            available: 0,
            next_sequence: 0,
            enrolled_at: 0,
            bump: 255,
        }
    }

    fn position() -> Position {
        Position {
            market: Pubkey::default(),
            player: Pubkey::default(),
            units: 0,
            first_bought_at: 0,
            first_bought_slot: 0,
            bump: 255,
        }
    }

    struct Game {
        season: Season,
        market: Market,
        player: Player,
        position: Position,
    }

    impl Game {
        fn new() -> Self {
            let (mut season, mut player) = (season(), blank_player());
            grant(&mut season, &mut player, NOW).unwrap();
            Game {
                season,
                market: market(),
                player,
                position: position(),
            }
        }

        fn order(&self, amount: u64, limit: u64) -> Order {
            Order {
                amount,
                limit,
                expires_at: NOW + 30,
                sequence: self.player.next_sequence,
            }
        }

        fn buy(&mut self, order: Order, now: i64) -> Result<Fill> {
            buy(
                &mut self.season,
                &mut self.market,
                &mut self.player,
                &mut self.position,
                &order,
                now,
                7,
            )
        }

        fn sell(&mut self, order: Order, now: i64) -> Result<Fill> {
            sell(
                &mut self.season,
                &mut self.market,
                &mut self.player,
                &mut self.position,
                &order,
                now,
            )
        }
    }

    fn fails<T: std::fmt::Debug>(result: Result<T>, error: GameError) {
        assert_eq!(result.unwrap_err(), error.into());
    }

    #[test]
    fn one_unit_round_trip() {
        let mut game = Game::new();
        let bought = game.buy(game.order(1, 525_000), NOW).unwrap();
        assert_eq!(
            (bought.gross, bought.fee, bought.total),
            (500_000, 25_000, 525_000)
        );
        let sold = game.sell(game.order(1, 475_000), NOW).unwrap();
        assert_eq!(sold.total, 475_000);
        assert_eq!(game.player.available, 9_999_950_000);
        assert_eq!(game.season.fees, 50_000);
        assert_eq!(game.player.next_sequence, 3);
        assert_eq!(game.position.first_bought_at, NOW);
    }

    #[test]
    fn limits_pass_at_equality_and_fail_one_microcredit_beyond() {
        let mut game = Game::new();
        fails(
            game.buy(game.order(1, 524_999), NOW),
            GameError::PriceLimitExceeded,
        );
        game.buy(game.order(1, 525_000), NOW).unwrap();
        fails(
            game.sell(game.order(1, 475_001), NOW),
            GameError::PriceLimitExceeded,
        );
        game.sell(game.order(1, 475_000), NOW).unwrap();
    }

    #[test]
    fn quantity_and_balance_bounds() {
        let mut game = Game::new();
        for amount in [0, MAX_BUY + 1, u64::MAX] {
            fails(
                game.buy(game.order(amount, u64::MAX), NOW),
                GameError::InvalidQuantity,
            );
        }
        fails(game.sell(game.order(0, 0), NOW), GameError::InvalidQuantity);
        // 138 units is the most one grant can buy from an empty market.
        fails(
            game.buy(game.order(139, u64::MAX), NOW),
            GameError::InsufficientCredits,
        );
        game.buy(game.order(138, u64::MAX), NOW).unwrap();
        assert_eq!(game.player.available, 1_900_000);
        for amount in [139, u64::MAX] {
            fails(
                game.sell(game.order(amount, 0), NOW),
                GameError::InsufficientUnits,
            );
        }
    }

    #[test]
    fn expiry_and_sequence() {
        let mut game = Game::new();
        let mut order = game.order(1, u64::MAX);
        for (expires_at, error) in [
            (NOW - 1, GameError::OrderExpired),
            (NOW, GameError::OrderExpired),
            (NOW + 61, GameError::InvalidExpiry),
        ] {
            order.expires_at = expires_at;
            fails(game.buy(order, NOW), error);
        }
        order.expires_at = NOW + 60;
        for sequence in [0, 2, u64::MAX] {
            order.sequence = sequence;
            fails(game.buy(order, NOW), GameError::StaleSequence);
        }
        order.sequence = 1;
        game.buy(order, NOW).unwrap();
        fails(game.buy(order, NOW), GameError::StaleSequence);
        fails(game.sell(order, NOW), GameError::StaleSequence);
    }

    #[test]
    fn overflow_is_an_error() {
        let mut game = Game::new();
        game.market.supply = u64::MAX;
        fails(
            game.buy(game.order(1, u64::MAX), NOW),
            GameError::MathOverflow,
        );
        let mut game = Game::new();
        game.player.next_sequence = u64::MAX;
        fails(
            game.buy(game.order(1, u64::MAX), NOW),
            GameError::MathOverflow,
        );
        let mut season = season();
        season.granted = u64::MAX;
        fails(
            grant(&mut season, &mut blank_player(), NOW),
            GameError::MathOverflow,
        );
    }

    #[test]
    fn only_buying_and_enrolling_can_be_stopped() {
        let mut game = Game::new();
        game.buy(game.order(4, u64::MAX), NOW).unwrap();

        game.market.max_supply = 3;
        fails(
            game.buy(game.order(1, u64::MAX), NOW),
            GameError::SupplyLimitExceeded,
        );
        game.sell(game.order(1, 0), NOW).unwrap();

        game.market.buys_enabled = false;
        fails(
            game.buy(game.order(1, u64::MAX), NOW),
            GameError::MarketNotOpen,
        );
        game.sell(game.order(1, 0), NOW).unwrap();

        game.season.buys_paused = true;
        game.season.enrollment_paused = true;
        fails(
            game.buy(game.order(1, u64::MAX), NOW),
            GameError::BuysPaused,
        );
        fails(
            grant(&mut game.season, &mut blank_player(), NOW),
            GameError::EnrollmentPaused,
        );
        game.sell(game.order(1, 0), NOW).unwrap();

        game.season.ends_at = NOW;
        game.season.enrollment_paused = false;
        fails(
            game.buy(game.order(1, u64::MAX), NOW),
            GameError::SeasonNotActive,
        );
        fails(
            grant(&mut game.season, &mut blank_player(), NOW),
            GameError::SeasonNotActive,
        );
        game.sell(game.order(1, 0), NOW).unwrap();
        assert_eq!(game.market.supply, 0);
        assert_eq!(game.market.reserve, 0);
    }

    #[test]
    fn wrong_books_are_rejected() {
        let mut game = Game::new();
        game.season.fees += 1;
        fails(
            game.buy(game.order(1, u64::MAX), NOW),
            GameError::InvariantViolated,
        );
        let mut game = Game::new();
        game.market.reserve = 1;
        fails(
            game.buy(game.order(1, u64::MAX), NOW),
            GameError::InvariantViolated,
        );
    }

    /// Random histories against a reference model that prices each unit by itself
    /// (`500_000 * (2s + 1)`) instead of using the curve file.
    #[test]
    fn random_histories_match_an_independent_model() {
        const PLAYERS: usize = 4;
        const MARKETS: usize = 3;
        for seed in 1..=100u64 {
            let mut state = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15);
            let mut next = |limit: u64| {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                state % limit
            };
            let mut season = season();
            let mut players: Vec<Player> = (0..PLAYERS).map(|_| blank_player()).collect();
            for player in &mut players {
                grant(&mut season, player, NOW).unwrap();
            }
            let mut markets: Vec<Market> = (0..MARKETS).map(|_| market()).collect();
            let mut positions = vec![[(); MARKETS].map(|_| position()); PLAYERS];
            let mut cash = [10_000_000_000u128; PLAYERS];
            let mut sinks = [0u128; MARKETS];
            let unit = |s: u64| 500_000u128 * (2 * s as u128 + 1);
            let (mut buys, mut sells) = (0, 0);

            // The last rounds only sell, so every history ends with a full exit.
            for step in 0..400 + PLAYERS * MARKETS {
                let exit = step.checked_sub(400);
                let (p, m) = match exit {
                    Some(i) => (i % PLAYERS, i / PLAYERS),
                    None => (next(PLAYERS as u64) as usize, next(MARKETS as u64) as usize),
                };
                let supply = markets[m].supply;
                let held = positions[p][m].units;
                let is_buy = exit.is_none() && next(2) == 0;
                let amount = if exit.is_some() { held } else { 1 + next(40) };
                if amount == 0 {
                    continue;
                }
                let order = Order {
                    amount,
                    limit: if is_buy { u64::MAX } else { 0 },
                    expires_at: NOW + 1,
                    sequence: players[p].next_sequence,
                };
                if is_buy {
                    let gross: u128 = (supply..supply + amount).map(unit).sum();
                    let fee = gross / 20;
                    let result = buy(
                        &mut season,
                        &mut markets[m],
                        &mut players[p],
                        &mut positions[p][m],
                        &order,
                        NOW,
                        1,
                    );
                    if gross + fee > cash[p] {
                        fails(result, GameError::InsufficientCredits);
                    } else {
                        result.unwrap();
                        cash[p] -= gross + fee;
                        sinks[m] += fee;
                        buys += 1;
                    }
                } else {
                    let result = sell(
                        &mut season,
                        &mut markets[m],
                        &mut players[p],
                        &mut positions[p][m],
                        &order,
                        NOW,
                    );
                    if amount > held {
                        fails(result, GameError::InsufficientUnits);
                    } else {
                        result.unwrap();
                        let gross: u128 = (supply - amount..supply).map(unit).sum();
                        let fee = gross / 20;
                        cash[p] += gross - fee;
                        sinks[m] += fee;
                        sells += 1;
                    }
                }

                let mut held_credits = 0u128;
                for (i, player) in players.iter().enumerate() {
                    assert_eq!(player.available as u128, cash[i], "seed {seed}");
                    held_credits += cash[i];
                }
                assert_eq!(season.available as u128, held_credits);
                for (i, market) in markets.iter().enumerate() {
                    let units: u64 = positions.iter().map(|row| row[i].units).sum();
                    assert_eq!(market.supply, units, "seed {seed}");
                    let reserve: u128 = (0..units).map(unit).sum();
                    assert_eq!(market.reserve as u128, reserve, "seed {seed}");
                    assert_eq!(market.fees as u128, sinks[i], "seed {seed}");
                    held_credits += reserve + sinks[i];
                }
                assert_eq!(held_credits, PLAYERS as u128 * 10_000_000_000);
            }
            assert!(buys > 0 && sells > 0);
            assert!(markets.iter().all(|m| m.supply == 0 && m.reserve == 0));
            assert_eq!(season.reserve, 0);
        }
    }

    /// `vectors/v1.json` is what other clients test against. Its numbers were
    /// computed outside this crate.
    #[test]
    fn published_vectors_match() {
        let file: serde_json::Value =
            serde_json::from_str(include_str!("../vectors/v1.json")).unwrap();
        let int = |v: &serde_json::Value| v.as_str().unwrap().parse::<u64>().unwrap();
        assert_eq!(int(&file["initial_grant"]), INITIAL_GRANT);
        assert_eq!(int(&file["max_buy"]), MAX_BUY);
        assert_eq!(int(&file["max_supply"]), MAX_SUPPLY);
        assert_eq!(int(&file["max_order_lifetime"]), MAX_ORDER_LIFETIME as u64);
        let quotes = file["quotes"].as_array().unwrap();
        assert!(quotes.len() > 10);
        for q in quotes {
            let (supply, amount) = (int(&q["supply"]), int(&q["amount"]));
            let fill = match q["side"].as_str().unwrap() {
                "buy" => quote_buy(supply, amount),
                _ => quote_sell(supply, amount),
            }
            .unwrap();
            assert_eq!(fill.gross, int(&q["gross"]), "{q}");
            assert_eq!(fill.fee, int(&q["fee"]), "{q}");
            assert_eq!(fill.total, int(&q["total"]), "{q}");
            assert_eq!(fill.supply_after, int(&q["supply_after"]), "{q}");
        }

        let mut game = Game::new();
        let history = file["history"].as_array().unwrap();
        assert!(history.len() > 3);
        for step in history {
            let order = game.order(int(&step["amount"]), int(&step["limit"]));
            assert_eq!(order.sequence, int(&step["sequence"]));
            let fill = match step["side"].as_str().unwrap() {
                "buy" => game.buy(order, NOW),
                _ => game.sell(order, NOW),
            }
            .unwrap();
            assert_eq!(fill.total, int(&step["total"]), "{step}");
            assert_eq!(game.player.available, int(&step["available"]), "{step}");
            assert_eq!(game.position.units, int(&step["units"]), "{step}");
            assert_eq!(game.market.supply, int(&step["supply"]), "{step}");
            assert_eq!(game.market.reserve, int(&step["reserve"]), "{step}");
            assert_eq!(game.market.fees, int(&step["fees"]), "{step}");
        }
    }
}
