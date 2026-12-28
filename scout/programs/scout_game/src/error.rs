use anchor_lang::prelude::*;

/// Codes start at 6000 in this order. Append only: clients match on the number.
#[error_code]
#[derive(PartialEq, Eq)]
pub enum GameError {
    #[msg("Math overflow.")]
    MathOverflow,
    #[msg("Order quantity is zero or above the limit for one buy.")]
    InvalidQuantity,
    #[msg("Order expired; request a fresh quote.")]
    OrderExpired,
    #[msg("Order expiry must be within 60 seconds of the chain clock.")]
    InvalidExpiry,
    #[msg("Order sequence is not the player's next sequence.")]
    StaleSequence,
    #[msg("Buy would exceed the market supply cap.")]
    SupplyLimitExceeded,
    #[msg("Execution price exceeds the signed fee-inclusive limit.")]
    PriceLimitExceeded,
    #[msg("Not enough available credits.")]
    InsufficientCredits,
    #[msg("Not enough units in this position.")]
    InsufficientUnits,
    #[msg("Buying is paused. Selling stays open.")]
    BuysPaused,
    #[msg("This market is not open for buying.")]
    MarketNotOpen,
    #[msg("Enrollment is paused.")]
    EnrollmentPaused,
    #[msg("The season has not started or has ended. Selling stays open.")]
    SeasonNotActive,
    #[msg("A season needs a nonzero ID and must end after it starts and after now.")]
    InvalidSeason,
    #[msg("The identifier must not be all zeros.")]
    InvalidIdentifier,
    #[msg("Admin, approver and enroller must be three different nonzero keys.")]
    InvalidRoles,
    #[msg("This key may not perform the action.")]
    Unauthorized,
    #[msg("Accounts do not belong together.")]
    AccountMismatch,
    #[msg("Season or market totals no longer balance.")]
    InvariantViolated,
    #[msg("The genesis hash must be set and must not be mainnet's.")]
    InvalidCluster,
}
