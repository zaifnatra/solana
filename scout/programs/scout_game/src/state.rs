//! Accounts of the badge program. Every badge is created once and never edited,
//! transferred or closed.

use anchor_lang::prelude::*;

/// Whether a badge used a free season allowance or an approved extra badge.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub enum BadgeKind {
    Free,
    Bought,
}

/// Roles for the whole deployment. No role can edit, transfer or delete a badge.
#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Config {
    /// The cluster this deployment was set up for. Set once.
    pub genesis_hash: [u8; 32],
    /// Creates seasons, controls season switches and assigns the other roles.
    pub admin: Pubkey,
    pub pending_admin: Pubkey,
    /// Registers startups and opens or closes them for backing.
    pub approver: Pubkey,
    /// Co-signs each enrollment so one identity gets one season allowance.
    pub enroller: Pubkey,
    /// Co-signs each extra badge when extra badges are enabled for a season.
    pub extra_approver: Pubkey,
    pub bump: u8,
}

/// One season, its dates, its immutable free badge limit and its totals.
#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Season {
    pub season_id: u64,
    /// Enrolling and backing are possible in `starts_at <= now < ends_at`.
    pub starts_at: i64,
    pub ends_at: i64,
    /// Number of free badges each enrolled player may mint in this season. Immutable.
    pub free_badge_limit: u64,
    pub enrollment_paused: bool,
    pub backing_paused: bool,
    /// Switched off when a season is created. Admin may toggle it while the season runs.
    pub extra_badges_enabled: bool,
    pub players: u64,
    pub free_badges: u64,
    pub extra_badges: u64,
    pub bump: u8,
}

/// A startup registered once across all seasons.
#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Startup {
    /// Opaque identifier. Never put a name, URL or email in it.
    pub startup_id: [u8; 32],
    pub backing_enabled: bool,
    /// Total badges issued for this startup across all seasons (`free_badges + extra_badges`).
    pub badge_count: u64,
    pub free_badges: u64,
    pub extra_badges: u64,
    pub registered_at: i64,
    pub bump: u8,
}

/// One player wallet enrolled in one season.
#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Player {
    pub season: Pubkey,
    pub wallet: Pubkey,
    pub enrollment_id: [u8; 32],
    pub free_badges_used: u64,
    pub extra_badges_used: u64,
    pub enrolled_at: i64,
    pub bump: u8,
}

/// Marks an enrollment authorization as used in a season. Never closed.
#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Enrollment {
    pub season: Pubkey,
    pub player: Pubkey,
    pub enrollment_id: [u8; 32],
    pub bump: u8,
}

/// Permanent, non-transferable record that a wallet backed a startup.
/// Seeded by `(startup, wallet)`, so a wallet can back a startup at most once across all seasons.
#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Badge {
    pub startup: Pubkey,
    pub wallet: Pubkey,
    pub season_id: u64,
    /// 1-indexed sequential number assigned by the program (`1..=startup.badge_count`).
    pub number: u64,
    pub kind: BadgeKind,
    pub backed_at: i64,
    pub backed_slot: u64,
    pub bump: u8,
}
