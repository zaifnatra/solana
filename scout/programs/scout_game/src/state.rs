//! Accounts of the game. Every amount is an integer; credits are in microcredits.

use anchor_lang::prelude::*;

/// Roles for the whole deployment. No role can move credits or units.
#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Config {
    /// The cluster this deployment was set up for. Set once.
    pub genesis_hash: [u8; 32],
    /// Creates and pauses seasons and assigns the other two roles.
    pub admin: Pubkey,
    pub pending_admin: Pubkey,
    /// Registers startups and opens or closes buying in their markets.
    pub approver: Pubkey,
    /// Co-signs each enrollment, so one player identity gets one grant.
    pub enroller: Pubkey,
    pub bump: u8,
}

/// One season and its totals. `granted` always equals
/// `available + reserve + fees`.
#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Season {
    pub season_id: u64,
    /// Enrolling and buying are possible in `starts_at <= now < ends_at`.
    pub starts_at: i64,
    pub ends_at: i64,
    pub enrollment_paused: bool,
    pub buys_paused: bool,
    pub players: u64,
    pub markets: u64,
    pub granted: u64,
    /// Sum of every player's `available`.
    pub available: u64,
    /// Sum of every market's `reserve`.
    pub reserve: u64,
    /// Sum of every market's `fees`. Nothing can take credits out of it.
    pub fees: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Market {
    pub season: Pubkey,
    /// Opaque identifier. Never put a name, URL or email in it.
    pub startup_id: [u8; 32],
    /// Sum of every position's `units` in this market.
    pub supply: u64,
    /// Always the curve integral from zero to `supply`.
    pub reserve: u64,
    /// This market's fee sink.
    pub fees: u64,
    pub max_supply: u64,
    pub buys_enabled: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Player {
    pub season: Pubkey,
    pub wallet: Pubkey,
    pub enrollment_id: [u8; 32],
    pub available: u64,
    /// The sequence the next order must carry. Starts at 1.
    pub next_sequence: u64,
    pub enrolled_at: i64,
    pub bump: u8,
}

/// Marks an enrollment authorization as used. It is never closed.
#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Enrollment {
    pub season: Pubkey,
    pub player: Pubkey,
    pub enrollment_id: [u8; 32],
    pub bump: u8,
}

/// Kept after a full sell, so the date of the first purchase survives.
#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Position {
    pub market: Pubkey,
    pub player: Pubkey,
    pub units: u64,
    pub first_bought_at: i64,
    pub first_bought_slot: u64,
    pub bump: u8,
}
