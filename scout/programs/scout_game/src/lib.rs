//! Non-transferable supporter badge program. Badges record the startup, wallet,
//! season, sequential number, kind (free or bought), timestamp and slot. There is
//! no token mint, credit balance, curve, transfer, edit, close or payout.

use anchor_lang::prelude::*;

pub mod error;
pub mod ledger;
pub mod state;

use error::GameError;
use state::*;

declare_id!("WwiZbMWAa1z1QRCy9nEEbTznxKV76XxHXzjAPJuog9v");

/// Seeds carry `-v2`, so v2 accounts never collide with v1 layouts.
#[constant]
pub const CONFIG_SEED: &[u8] = b"config-v2";
#[constant]
pub const SEASON_SEED: &[u8] = b"season-v2";
#[constant]
pub const STARTUP_SEED: &[u8] = b"startup-v2";
#[constant]
pub const PLAYER_SEED: &[u8] = b"player-v2";
#[constant]
pub const ENROLLMENT_SEED: &[u8] = b"enrollment-v2";
#[constant]
pub const BADGE_SEED: &[u8] = b"badge-v2";

/// Default free badges per player per season.
#[constant]
pub const DEFAULT_FREE_BADGE_LIMIT: u64 = 2;

/// Mainnet-beta's genesis hash. Refused until explicitly lifted.
pub const MAINNET_GENESIS: Pubkey = pubkey!("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");

fn check_roles(
    admin: Pubkey,
    approver: Pubkey,
    enroller: Pubkey,
    extra_approver: Pubkey,
) -> Result<()> {
    let none = Pubkey::default();
    let roles = [admin, approver, enroller, extra_approver];
    for (i, a) in roles.iter().enumerate() {
        require!(*a != none, GameError::InvalidRoles);
        for b in roles.iter().skip(i + 1) {
            require!(a != b, GameError::InvalidRoles);
        }
    }
    Ok(())
}

#[program]
pub mod scout_game {
    use super::*;

    /// Creates the one configuration. Only the program's upgrade authority may call
    /// it, so nobody can claim a fresh deployment first.
    ///
    /// A program cannot read its cluster's genesis hash, so `genesis_hash` is the
    /// admin's statement. Clients must compare it with the RPC's `getGenesisHash`.
    pub fn initialize_config(
        ctx: Context<InitializeConfig>,
        genesis_hash: [u8; 32],
        admin: Pubkey,
        approver: Pubkey,
        enroller: Pubkey,
        extra_approver: Pubkey,
    ) -> Result<()> {
        require!(
            genesis_hash != [0; 32] && genesis_hash != MAINNET_GENESIS.to_bytes(),
            GameError::InvalidCluster
        );
        check_roles(admin, approver, enroller, extra_approver)?;
        let config = &mut ctx.accounts.config;
        config.genesis_hash = genesis_hash;
        config.admin = admin;
        config.approver = approver;
        config.enroller = enroller;
        config.extra_approver = extra_approver;
        config.bump = ctx.bumps.config;
        emit_config(config);
        Ok(())
    }

    pub fn set_roles(
        ctx: Context<AdminConfig>,
        approver: Pubkey,
        enroller: Pubkey,
        extra_approver: Pubkey,
    ) -> Result<()> {
        let config = &mut ctx.accounts.config;
        check_roles(config.admin, approver, enroller, extra_approver)?;
        config.approver = approver;
        config.enroller = enroller;
        config.extra_approver = extra_approver;
        emit_config(config);
        Ok(())
    }

    /// Names the next admin, who must accept. The default key cancels the proposal.
    pub fn propose_admin(ctx: Context<AdminConfig>, next: Pubkey) -> Result<()> {
        let config = &mut ctx.accounts.config;
        config.pending_admin = next;
        emit_config(config);
        Ok(())
    }

    pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
        let config = &mut ctx.accounts.config;
        let admin = ctx.accounts.pending_admin.key();
        check_roles(
            admin,
            config.approver,
            config.enroller,
            config.extra_approver,
        )?;
        config.admin = admin;
        config.pending_admin = Pubkey::default();
        emit_config(config);
        Ok(())
    }

    /// Creates a season. Its dates and `free_badge_limit` are final; extra badges
    /// start switched off.
    pub fn create_season(
        ctx: Context<CreateSeason>,
        season_id: u64,
        starts_at: i64,
        ends_at: i64,
        free_badge_limit: u64,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(
            season_id != 0
                && free_badge_limit == DEFAULT_FREE_BADGE_LIMIT
                && ends_at > starts_at
                && ends_at > now,
            GameError::InvalidSeason
        );
        let season = &mut ctx.accounts.season;
        season.season_id = season_id;
        season.starts_at = starts_at;
        season.ends_at = ends_at;
        season.free_badge_limit = free_badge_limit;
        season.enrollment_paused = false;
        season.backing_paused = false;
        season.extra_badges_enabled = false;
        season.bump = ctx.bumps.season;
        emit_season(season);
        Ok(())
    }

    /// Pauses or resumes enrolling and backing. Existing badges never change.
    pub fn set_season_pauses(
        ctx: Context<AdminSeason>,
        enrollment_paused: bool,
        backing_paused: bool,
    ) -> Result<()> {
        let season = &mut ctx.accounts.season;
        season.enrollment_paused = enrollment_paused;
        season.backing_paused = backing_paused;
        emit_season(season);
        Ok(())
    }

    /// Switches extra badges on or off for this season.
    pub fn set_season_extra_badges(
        ctx: Context<AdminSeason>,
        extra_badges_enabled: bool,
    ) -> Result<()> {
        let season = &mut ctx.accounts.season;
        season.extra_badges_enabled = extra_badges_enabled;
        emit_season(season);
        Ok(())
    }

    /// Registers a startup once across all seasons, closed to backing until
    /// `set_startup` opens it.
    pub fn register_startup(ctx: Context<RegisterStartup>, startup_id: [u8; 32]) -> Result<()> {
        require!(startup_id != [0; 32], GameError::InvalidIdentifier);
        let now = Clock::get()?.unix_timestamp;
        let startup = &mut ctx.accounts.startup;
        startup.startup_id = startup_id;
        startup.backing_enabled = false;
        startup.badge_count = 0;
        startup.free_badges = 0;
        startup.extra_badges = 0;
        startup.registered_at = now;
        startup.bump = ctx.bumps.startup;
        emit_startup(startup);
        Ok(())
    }

    /// Opens or closes a startup for new badges. Existing badges never change.
    pub fn set_startup(ctx: Context<ApproverStartup>, backing_enabled: bool) -> Result<()> {
        let startup = &mut ctx.accounts.startup;
        startup.backing_enabled = backing_enabled;
        emit_startup(startup);
        Ok(())
    }

    /// Enrolls a player wallet in a season. Both the wallet and the enrollment ID
    /// can be used once per season: each creates an account that is never closed.
    pub fn enroll(ctx: Context<Enroll>, enrollment_id: [u8; 32]) -> Result<()> {
        require!(enrollment_id != [0; 32], GameError::InvalidIdentifier);
        let now = Clock::get()?.unix_timestamp;
        let season_key = ctx.accounts.season.key();
        let player_key = ctx.accounts.player.key();

        let player = &mut ctx.accounts.player;
        player.season = season_key;
        player.wallet = ctx.accounts.wallet.key();
        player.enrollment_id = enrollment_id;
        player.bump = ctx.bumps.player;
        ledger::enroll(&mut ctx.accounts.season, player, now)?;

        let enrollment = &mut ctx.accounts.enrollment;
        enrollment.season = season_key;
        enrollment.player = player_key;
        enrollment.enrollment_id = enrollment_id;
        enrollment.bump = ctx.bumps.enrollment;

        emit!(PlayerEnrolled {
            season: season_key,
            season_id: ctx.accounts.season.season_id,
            player: player_key,
            wallet: player.wallet,
            enrollment_id,
            timestamp: now,
        });
        Ok(())
    }

    /// Mints one free badge for the enrolled wallet on an open startup.
    /// Date, slot, sequential number and kind are set exclusively by the program.
    pub fn back(ctx: Context<Back>) -> Result<()> {
        let clock = Clock::get()?;
        let badge = &mut ctx.accounts.badge;
        badge.startup = ctx.accounts.startup.key();
        badge.wallet = ctx.accounts.wallet.key();
        badge.bump = ctx.bumps.badge;
        ledger::back(
            &mut ctx.accounts.season,
            &mut ctx.accounts.startup,
            &mut ctx.accounts.player,
            badge,
            clock.unix_timestamp,
            clock.slot,
        )?;
        emit_badge(
            &ctx.accounts.season,
            &ctx.accounts.startup,
            &ctx.accounts.player,
            &ctx.accounts.badge,
        );
        Ok(())
    }

    /// Mints one bought (extra) badge after the player's free badges for the season
    /// are used. Requires `season.extra_badges_enabled` and `extra_approver`'s signature.
    pub fn back_extra(ctx: Context<BackExtra>) -> Result<()> {
        let clock = Clock::get()?;
        let badge = &mut ctx.accounts.badge;
        badge.startup = ctx.accounts.startup.key();
        badge.wallet = ctx.accounts.wallet.key();
        badge.bump = ctx.bumps.badge;
        ledger::back_extra(
            &mut ctx.accounts.season,
            &mut ctx.accounts.startup,
            &mut ctx.accounts.player,
            badge,
            clock.unix_timestamp,
            clock.slot,
        )?;
        emit_badge(
            &ctx.accounts.season,
            &ctx.accounts.startup,
            &ctx.accounts.player,
            &ctx.accounts.badge,
        );
        Ok(())
    }
}

fn emit_config(config: &Config) {
    emit!(ConfigChanged {
        genesis_hash: config.genesis_hash,
        admin: config.admin,
        pending_admin: config.pending_admin,
        approver: config.approver,
        enroller: config.enroller,
        extra_approver: config.extra_approver,
    });
}

fn emit_season(season: &Account<Season>) {
    emit!(SeasonChanged {
        season: season.key(),
        season_id: season.season_id,
        starts_at: season.starts_at,
        ends_at: season.ends_at,
        free_badge_limit: season.free_badge_limit,
        enrollment_paused: season.enrollment_paused,
        backing_paused: season.backing_paused,
        extra_badges_enabled: season.extra_badges_enabled,
    });
}

fn emit_startup(startup: &Account<Startup>) {
    emit!(StartupChanged {
        startup: startup.key(),
        startup_id: startup.startup_id,
        backing_enabled: startup.backing_enabled,
        badge_count: startup.badge_count,
    });
}

fn emit_badge(
    season: &Account<Season>,
    startup: &Account<Startup>,
    player: &Account<Player>,
    badge: &Account<Badge>,
) {
    emit!(BadgeMinted {
        season: season.key(),
        season_id: season.season_id,
        startup: startup.key(),
        startup_id: startup.startup_id,
        player: player.key(),
        wallet: player.wallet,
        badge: badge.key(),
        number: badge.number,
        kind: badge.kind,
        free_badges_used: player.free_badges_used,
        extra_badges_used: player.extra_badges_used,
        timestamp: badge.backed_at,
        slot: badge.backed_slot,
    });
}

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    #[account(mut)]
    pub upgrade_authority: Signer<'info>,
    #[account(
        init,
        payer = upgrade_authority,
        space = 8 + Config::INIT_SPACE,
        seeds = [CONFIG_SEED],
        bump
    )]
    pub config: Account<'info, Config>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ GameError::Unauthorized)]
    pub program: Program<'info, crate::program::ScoutGame>,
    #[account(constraint = program_data.upgrade_authority_address == Some(upgrade_authority.key()) @ GameError::Unauthorized)]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ GameError::Unauthorized)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    pub pending_admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = pending_admin @ GameError::Unauthorized)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
#[instruction(season_id: u64)]
pub struct CreateSeason<'info> {
    /// Pays rent and holds no other power.
    #[account(mut)]
    pub payer: Signer<'info>,
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ GameError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(
        init,
        payer = payer,
        space = 8 + Season::INIT_SPACE,
        seeds = [SEASON_SEED, &season_id.to_le_bytes()],
        bump
    )]
    pub season: Account<'info, Season>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminSeason<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ GameError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SEASON_SEED, &season.season_id.to_le_bytes()], bump = season.bump)]
    pub season: Account<'info, Season>,
}

#[derive(Accounts)]
#[instruction(startup_id: [u8; 32])]
pub struct RegisterStartup<'info> {
    /// Pays rent and holds no other power.
    #[account(mut)]
    pub payer: Signer<'info>,
    pub approver: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = approver @ GameError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(
        init,
        payer = payer,
        space = 8 + Startup::INIT_SPACE,
        seeds = [STARTUP_SEED, startup_id.as_ref()],
        bump
    )]
    pub startup: Account<'info, Startup>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ApproverStartup<'info> {
    pub approver: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = approver @ GameError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [STARTUP_SEED, startup.startup_id.as_ref()],
        bump = startup.bump
    )]
    pub startup: Account<'info, Startup>,
}

#[derive(Accounts)]
#[instruction(enrollment_id: [u8; 32])]
pub struct Enroll<'info> {
    /// Pays rent and holds no other power. May be a sponsor or the player.
    #[account(mut)]
    pub payer: Signer<'info>,
    pub wallet: Signer<'info>,
    pub enroller: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = enroller @ GameError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEASON_SEED, &season.season_id.to_le_bytes()], bump = season.bump)]
    pub season: Box<Account<'info, Season>>,
    #[account(
        init,
        payer = payer,
        space = 8 + Player::INIT_SPACE,
        seeds = [PLAYER_SEED, season.key().as_ref(), wallet.key().as_ref()],
        bump
    )]
    pub player: Box<Account<'info, Player>>,
    #[account(
        init,
        payer = payer,
        space = 8 + Enrollment::INIT_SPACE,
        seeds = [ENROLLMENT_SEED, season.key().as_ref(), enrollment_id.as_ref()],
        bump
    )]
    pub enrollment: Box<Account<'info, Enrollment>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Back<'info> {
    /// Pays rent for the new badge and holds no other power.
    #[account(mut)]
    pub payer: Signer<'info>,
    pub wallet: Signer<'info>,
    #[account(mut, seeds = [SEASON_SEED, &season.season_id.to_le_bytes()], bump = season.bump)]
    pub season: Box<Account<'info, Season>>,
    #[account(
        mut,
        seeds = [STARTUP_SEED, startup.startup_id.as_ref()],
        bump = startup.bump
    )]
    pub startup: Box<Account<'info, Startup>>,
    #[account(
        mut,
        seeds = [PLAYER_SEED, season.key().as_ref(), wallet.key().as_ref()],
        bump = player.bump,
        has_one = season @ GameError::AccountMismatch,
        has_one = wallet @ GameError::Unauthorized
    )]
    pub player: Box<Account<'info, Player>>,
    #[account(
        init,
        payer = payer,
        space = 8 + Badge::INIT_SPACE,
        seeds = [BADGE_SEED, startup.key().as_ref(), wallet.key().as_ref()],
        bump
    )]
    pub badge: Box<Account<'info, Badge>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct BackExtra<'info> {
    /// Pays rent for the new badge and holds no other power.
    #[account(mut)]
    pub payer: Signer<'info>,
    pub wallet: Signer<'info>,
    pub extra_approver: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = extra_approver @ GameError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [SEASON_SEED, &season.season_id.to_le_bytes()], bump = season.bump)]
    pub season: Box<Account<'info, Season>>,
    #[account(
        mut,
        seeds = [STARTUP_SEED, startup.startup_id.as_ref()],
        bump = startup.bump
    )]
    pub startup: Box<Account<'info, Startup>>,
    #[account(
        mut,
        seeds = [PLAYER_SEED, season.key().as_ref(), wallet.key().as_ref()],
        bump = player.bump,
        has_one = season @ GameError::AccountMismatch,
        has_one = wallet @ GameError::Unauthorized
    )]
    pub player: Box<Account<'info, Player>>,
    #[account(
        init,
        payer = payer,
        space = 8 + Badge::INIT_SPACE,
        seeds = [BADGE_SEED, startup.key().as_ref(), wallet.key().as_ref()],
        bump
    )]
    pub badge: Box<Account<'info, Badge>>,
    pub system_program: Program<'info, System>,
}

#[event]
pub struct ConfigChanged {
    pub genesis_hash: [u8; 32],
    pub admin: Pubkey,
    pub pending_admin: Pubkey,
    pub approver: Pubkey,
    pub enroller: Pubkey,
    pub extra_approver: Pubkey,
}

#[event]
pub struct SeasonChanged {
    pub season: Pubkey,
    pub season_id: u64,
    pub starts_at: i64,
    pub ends_at: i64,
    pub free_badge_limit: u64,
    pub enrollment_paused: bool,
    pub backing_paused: bool,
    pub extra_badges_enabled: bool,
}

#[event]
pub struct StartupChanged {
    pub startup: Pubkey,
    pub startup_id: [u8; 32],
    pub backing_enabled: bool,
    pub badge_count: u64,
}

#[event]
pub struct PlayerEnrolled {
    pub season: Pubkey,
    pub season_id: u64,
    pub player: Pubkey,
    pub wallet: Pubkey,
    pub enrollment_id: [u8; 32],
    pub timestamp: i64,
}

#[event]
pub struct BadgeMinted {
    pub season: Pubkey,
    pub season_id: u64,
    pub startup: Pubkey,
    pub startup_id: [u8; 32],
    pub player: Pubkey,
    pub wallet: Pubkey,
    pub badge: Pubkey,
    pub number: u64,
    pub kind: BadgeKind,
    pub free_badges_used: u64,
    pub extra_badges_used: u64,
    pub timestamp: i64,
    pub slot: u64,
}
