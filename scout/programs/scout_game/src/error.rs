use anchor_lang::prelude::*;

/// Codes start at 6000 in this order. Append only: clients match on the number.
#[error_code]
#[derive(PartialEq, Eq)]
pub enum GameError {
    #[msg("Math overflow.")]
    MathOverflow,
    #[msg("The genesis hash must be set and must not be mainnet's.")]
    InvalidCluster,
    #[msg(
        "Admin, approver, enroller and extra-badge approver must be four different nonzero keys."
    )]
    InvalidRoles,
    #[msg("This key may not perform the action.")]
    Unauthorized,
    #[msg("Accounts do not belong together.")]
    AccountMismatch,
    #[msg("The identifier must not be all zeros.")]
    InvalidIdentifier,
    #[msg("A season needs a nonzero ID, a nonzero free badge limit, and must end after it starts and after now.")]
    InvalidSeason,
    #[msg("The season has not started or has ended.")]
    SeasonNotActive,
    #[msg("Enrollment is paused for this season.")]
    EnrollmentPaused,
    #[msg("Backing is paused for this season.")]
    BackingPaused,
    #[msg("This startup is not open for backing.")]
    StartupNotOpen,
    #[msg("All free badges for this season have been used.")]
    FreeBadgeLimitReached,
    #[msg("Extra badges are not enabled for this season.")]
    ExtraBadgesDisabled,
    #[msg("Use all free badges for this season before using an extra badge.")]
    FreeBadgesRemaining,
    #[msg("Startup or season badge totals no longer balance.")]
    InvariantViolated,
}
