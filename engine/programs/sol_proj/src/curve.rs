pub const SLOPE_LAMPORTS: u128 = 1_000_000;

pub const FEE_BPS: u64 = 500;

fn area(lo: u64, hi: u64) -> Option<u64> {
    let (lo, hi) = (lo as u128, hi as u128);
    let diff = hi.checked_mul(hi)?.checked_sub(lo.checked_mul(lo)?)?;
    u64::try_from(SLOPE_LAMPORTS.checked_mul(diff)? / 2).ok()
}

pub fn buy_cost(supply: u64, amount: u64) -> Option<u64> {
    area(supply, supply.checked_add(amount)?)
}

pub fn sell_refund(supply: u64, amount: u64) -> Option<u64> {
    area(supply.checked_sub(amount)?, supply)
}

pub fn fee(lamports: u64) -> u64 {
    (lamports as u128 * FEE_BPS as u128 / 10_000) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_token_costs_half_slope() {
        assert_eq!(buy_cost(0, 1), Some(500_000));
        assert_eq!(buy_cost(0, 10), Some(50_000_000));
    }

    #[test]
    fn price_rises_with_supply() {
        assert!(buy_cost(100, 1).unwrap() > buy_cost(0, 1).unwrap());
    }

    #[test]
    fn sell_refunds_exactly_what_buy_cost() {
        for (supply, amount) in [(0, 1), (0, 1_000), (7, 13), (1_000_000, 42)] {
            assert_eq!(
                buy_cost(supply, amount),
                sell_refund(supply + amount, amount)
            );
        }
    }

    #[test]
    fn split_buys_cost_the_same_as_one_buy() {
        let one = buy_cost(0, 100).unwrap();
        let split = buy_cost(0, 40).unwrap() + buy_cost(40, 60).unwrap();
        assert_eq!(one, split);
    }

    #[test]
    fn overflow_returns_none() {
        assert_eq!(buy_cost(u64::MAX, 1), None);
        assert_eq!(buy_cost(0, u64::MAX), None);
        assert_eq!(sell_refund(5, 6), None);
    }

    #[test]
    fn fee_is_five_percent() {
        assert_eq!(fee(1_000_000), 50_000);
        assert_eq!(fee(19), 0);
        assert_eq!(fee(u64::MAX), u64::MAX / 20);
    }
}
