//! What a market account must hold. Pure math, no Anchor, no accounts.
//!
//! A market keeps three things in one balance: the curve reserve that funds every
//! sell, and the fees that the platform and the startup have earned but not yet
//! withdrawn. Fees wait here so that a trade never pays a third party's wallet: an
//! empty or closed wallet must not be able to block a holder from selling.

use crate::curve;

pub const BPS: u64 = 10_000;

/// Splits a fee into `(platform, startup)`. Rounding goes to the platform and the
/// parts always add up to `fee`. Returns `None` for a share above 100%.
pub fn split_fee(fee: u64, startup_share_bps: u16) -> Option<(u64, u64)> {
    let share = startup_share_bps as u64;
    if share > BPS {
        return None;
    }
    let startup = (fee as u128 * share as u128 / BPS as u128) as u64;
    Some((fee - startup, startup))
}

/// Lamports that redeem every curve-issued token at `supply`.
pub fn reserve_for(supply: u64) -> Option<u64> {
    curve::buy_cost(0, supply)
}

/// The least a market may hold: rent, the full reserve and all unpaid fees.
pub fn required_balance(
    rent: u64,
    supply: u64,
    platform_fees: u64,
    startup_fees: u64,
) -> Option<u64> {
    rent.checked_add(reserve_for(supply)?)?
        .checked_add(platform_fees)?
        .checked_add(startup_fees)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_adds_up_and_rounds_to_the_platform() {
        assert_eq!(split_fee(101, 5_000), Some((51, 50)));
        assert_eq!(split_fee(100, 0), Some((100, 0)));
        assert_eq!(split_fee(100, 10_000), Some((0, 100)));
        assert_eq!(split_fee(100, 10_001), None);
        for fee in [0, 1, 19, 25_000, u64::MAX] {
            for share in [0, 1, 3_333, 5_000, 9_999, 10_000] {
                let (platform, startup) = split_fee(fee, share).unwrap();
                assert_eq!(platform.checked_add(startup), Some(fee));
            }
        }
    }

    /// Random buys, sells, withdrawals, donations and share changes. After every
    /// step the balance must cover the reserve and the unpaid fees exactly.
    #[test]
    fn random_histories_keep_every_token_redeemable() {
        const RENT: u64 = 1_800_000;
        for seed in 1..=200u64 {
            let mut state = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15);
            let mut next = |limit: u64| {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                state % limit
            };
            let (mut balance, mut supply, mut platform, mut startup) = (RENT, 0u64, 0u64, 0u64);
            let (mut donated, mut share) = (0u64, 5_000u16);
            for _ in 0..500 {
                match next(10) {
                    0..=4 => {
                        let amount = 1 + next(10_000);
                        if supply + amount > 100_000 {
                            continue;
                        }
                        let cost = curve::buy_cost(supply, amount).unwrap();
                        let fee = curve::fee(cost);
                        let (p, s) = split_fee(fee, share).unwrap();
                        balance += cost + fee;
                        supply += amount;
                        platform += p;
                        startup += s;
                    }
                    5..=6 if supply > 0 => {
                        let amount = 1 + next(supply);
                        let refund = curve::sell_refund(supply, amount).unwrap();
                        let fee = curve::fee(refund);
                        let (p, s) = split_fee(fee, share).unwrap();
                        balance -= refund - fee;
                        supply -= amount;
                        platform += p;
                        startup += s;
                    }
                    7 => balance -= std::mem::take(&mut platform),
                    8 => balance -= std::mem::take(&mut startup),
                    _ => {
                        share = next(10_001) as u16;
                        let gift = next(1_000);
                        balance += gift;
                        donated += gift;
                    }
                }
                let required = required_balance(RENT, supply, platform, startup).unwrap();
                assert_eq!(balance, required + donated, "seed {seed}");
            }
        }
    }
}
