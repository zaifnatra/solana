//! Free startup discovery game. Credits and units are entries in this program's
//! accounts: there is no token mint, no deposit, no transfer and no withdrawal.

use anchor_lang::prelude::*;

pub mod error;
pub mod ledger;
pub mod state;

/// The engine's pricing. It speaks of lamports; this program reads every number it
/// returns as microcredits.
pub use curve;
use error::GameError;
use ledger::{Fill, Order, MAX_SUPPLY};
use state::*;

declare_id!("HSup5GSJHCYXYDNjhNKVzLUmmSLwtpp4vn8k7rtsibQU");

/// Seeds carry the version, so a v2 layout can never read a v1 account.
#[constant]
pub const CONFIG_SEED: &[u8] = b"config-v1";
#[constant]
pub const SEASON_SEED: &[u8] = b"season-v1";
#[constant]
pub const MARKET_SEED: &[u8] = b"market-v1";
#[constant]
pub const PLAYER_SEED: &[u8] = b"player-v1";
#[constant]
pub const ENROLLMENT_SEED: &[u8] = b"enrollment-v1";
#[constant]
pub const POSITION_SEED: &[u8] = b"position-v1";

/// Mainnet-beta's genesis hash. The game holds no real value and never runs there.
pub const MAINNET_GENESIS: Pubkey = pubkey!("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");

fn check_roles(admin: Pubkey, approver: Pubkey, enroller: Pubkey) -> Result<()> {
    let none = Pubkey::default();
    require!(
        admin != none && approver != none && enroller != none,
        GameError::InvalidRoles
    );
    require!(
        admin != approver && admin != enroller && approver != enroller,
        GameError::InvalidRoles
    );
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
    ) -> Result<()> {
        require!(
            genesis_hash != [0; 32] && genesis_hash != MAINNET_GENESIS.to_bytes(),
            GameError::InvalidCluster
        );
        check_roles(admin, approver, enroller)?;
        let config = &mut ctx.accounts.config;
        config.genesis_hash = genesis_hash;
        config.admin = admin;
        config.approver = approver;
        config.enroller = enroller;
        config.bump = ctx.bumps.config;
        emit_config(config);
        Ok(())
    }

    pub fn set_roles(ctx: Context<AdminConfig>, approver: Pubkey, enroller: Pubkey) -> Result<()> {
        let config = &mut ctx.accounts.config;
        check_roles(config.admin, approver, enroller)?;
        config.approver = approver;
        config.enroller = enroller;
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
        check_roles(admin, config.approver, config.enroller)?;
        config.admin = admin;
        config.pending_admin = Pubkey::default();
        emit_config(config);
        Ok(())
    }

    /// The window is final: it cannot be changed after creation.
    pub fn create_season(
        ctx: Context<CreateSeason>,
        season_id: u64,
        starts_at: i64,
        ends_at: i64,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(
            season_id != 0 && ends_at > starts_at && ends_at > now,
            GameError::InvalidSeason
        );
        let season = &mut ctx.accounts.season;
        season.season_id = season_id;
        season.starts_at = starts_at;
        season.ends_at = ends_at;
        season.bump = ctx.bumps.season;
        emit_season(season);
        Ok(())
    }

    /// Pauses or resumes enrolling and buying. Selling cannot be paused.
    pub fn set_season_pauses(
        ctx: Context<AdminSeason>,
        enrollment_paused: bool,
        buys_paused: bool,
    ) -> Result<()> {
        let season = &mut ctx.accounts.season;
        season.enrollment_paused = enrollment_paused;
        season.buys_paused = buys_paused;
        emit_season(season);
        Ok(())
    }

    /// Creates a market that is closed to buying until `set_market` opens it.
    pub fn register_market(
        ctx: Context<RegisterMarket>,
        startup_id: [u8; 32],
        max_supply: u64,
    ) -> Result<()> {
        require!(startup_id != [0; 32], GameError::InvalidIdentifier);
        require!(max_supply <= MAX_SUPPLY, GameError::SupplyLimitExceeded);
        let season = &mut ctx.accounts.season;
        season.markets = season
            .markets
            .checked_add(1)
            .ok_or(GameError::MathOverflow)?;
        let market = &mut ctx.accounts.market;
        market.season = season.key();
        market.startup_id = startup_id;
        market.max_supply = max_supply;
        market.bump = ctx.bumps.market;
        emit_market(season, market);
        Ok(())
    }

    /// A cap below the current supply only stops new buys.
    pub fn set_market(
        ctx: Context<ApproverMarket>,
        buys_enabled: bool,
        max_supply: u64,
    ) -> Result<()> {
        require!(max_supply <= MAX_SUPPLY, GameError::SupplyLimitExceeded);
        let market = &mut ctx.accounts.market;
        market.buys_enabled = buys_enabled;
        market.max_supply = max_supply;
        emit_market(&ctx.accounts.season, market);
        Ok(())
    }

    /// Creates the player and its one grant. Both the wallet and the authorization
    /// can be used once per season: each names an account that is never closed.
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
        ledger::grant(&mut ctx.accounts.season, player, now)?;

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
            granted: player.available,
            timestamp: now,
        });
        Ok(())
    }

    pub fn buy(
        ctx: Context<Buy>,
        amount: u64,
        max_debit: u64,
        expires_at: i64,
        sequence: u64,
    ) -> Result<()> {
        let clock = Clock::get()?;
        let position = &mut ctx.accounts.position;
        position.market = ctx.accounts.market.key();
        position.player = ctx.accounts.player.key();
        position.bump = ctx.bumps.position;
        let order = Order {
            amount,
            limit: max_debit,
            expires_at,
            sequence,
        };
        let fill = ledger::buy(
            &mut ctx.accounts.season,
            &mut ctx.accounts.market,
            &mut ctx.accounts.player,
            position,
            &order,
            clock.unix_timestamp,
            clock.slot,
        )?;
        emit_trade(
            &ctx.accounts.season,
            &ctx.accounts.market,
            &ctx.accounts.player,
            &ctx.accounts.position,
            &order,
            &fill,
            true,
            &clock,
        );
        Ok(())
    }

    /// Needs only the player's signature. No pause, cap or season end can block it.
    pub fn sell(
        ctx: Context<Sell>,
        amount: u64,
        min_receipt: u64,
        expires_at: i64,
        sequence: u64,
    ) -> Result<()> {
        let clock = Clock::get()?;
        let order = Order {
            amount,
            limit: min_receipt,
            expires_at,
            sequence,
        };
        let fill = ledger::sell(
            &mut ctx.accounts.season,
            &mut ctx.accounts.market,
            &mut ctx.accounts.player,
            &mut ctx.accounts.position,
            &order,
            clock.unix_timestamp,
        )?;
        emit_trade(
            &ctx.accounts.season,
            &ctx.accounts.market,
            &ctx.accounts.player,
            &ctx.accounts.position,
            &order,
            &fill,
            false,
            &clock,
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
    });
}

fn emit_season(season: &Account<Season>) {
    emit!(SeasonChanged {
        season: season.key(),
        season_id: season.season_id,
        starts_at: season.starts_at,
        ends_at: season.ends_at,
        enrollment_paused: season.enrollment_paused,
        buys_paused: season.buys_paused,
    });
}

fn emit_market(season: &Season, market: &Account<Market>) {
    emit!(MarketChanged {
        season: market.season,
        season_id: season.season_id,
        market: market.key(),
        startup_id: market.startup_id,
        buys_enabled: market.buys_enabled,
        max_supply: market.max_supply,
    });
}

#[allow(clippy::too_many_arguments)]
fn emit_trade(
    season: &Season,
    market: &Account<Market>,
    player: &Account<Player>,
    position: &Position,
    order: &Order,
    fill: &Fill,
    is_buy: bool,
    clock: &Clock,
) {
    emit!(TradeExecuted {
        season: market.season,
        season_id: season.season_id,
        market: market.key(),
        startup_id: market.startup_id,
        player: player.key(),
        wallet: player.wallet,
        sequence: order.sequence,
        is_buy,
        amount: order.amount,
        gross: fill.gross,
        fee: fill.fee,
        total: fill.total,
        supply_before: fill.supply_before,
        supply_after: fill.supply_after,
        reserve_after: market.reserve,
        available_after: player.available,
        units_after: position.units,
        timestamp: clock.unix_timestamp,
        slot: clock.slot,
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
pub struct RegisterMarket<'info> {
    /// Pays rent and holds no other power.
    #[account(mut)]
    pub payer: Signer<'info>,
    pub approver: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = approver @ GameError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [SEASON_SEED, &season.season_id.to_le_bytes()], bump = season.bump)]
    pub season: Account<'info, Season>,
    #[account(
        init,
        payer = payer,
        space = 8 + Market::INIT_SPACE,
        seeds = [MARKET_SEED, season.key().as_ref(), startup_id.as_ref()],
        bump
    )]
    pub market: Account<'info, Market>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ApproverMarket<'info> {
    pub approver: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = approver @ GameError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(seeds = [SEASON_SEED, &season.season_id.to_le_bytes()], bump = season.bump)]
    pub season: Account<'info, Season>,
    #[account(
        mut,
        seeds = [MARKET_SEED, season.key().as_ref(), market.startup_id.as_ref()],
        bump = market.bump,
        has_one = season @ GameError::AccountMismatch
    )]
    pub market: Account<'info, Market>,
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
pub struct Buy<'info> {
    /// Pays rent for a first position and holds no other power.
    #[account(mut)]
    pub payer: Signer<'info>,
    pub wallet: Signer<'info>,
    #[account(mut, seeds = [SEASON_SEED, &season.season_id.to_le_bytes()], bump = season.bump)]
    pub season: Box<Account<'info, Season>>,
    #[account(
        mut,
        seeds = [MARKET_SEED, season.key().as_ref(), market.startup_id.as_ref()],
        bump = market.bump,
        has_one = season @ GameError::AccountMismatch
    )]
    pub market: Box<Account<'info, Market>>,
    #[account(
        mut,
        seeds = [PLAYER_SEED, season.key().as_ref(), wallet.key().as_ref()],
        bump = player.bump,
        has_one = season @ GameError::AccountMismatch,
        has_one = wallet @ GameError::Unauthorized
    )]
    pub player: Box<Account<'info, Player>>,
    // Reuse is safe: a position is never closed, so it is only created once.
    #[account(
        init_if_needed,
        payer = payer,
        space = 8 + Position::INIT_SPACE,
        seeds = [POSITION_SEED, market.key().as_ref(), player.key().as_ref()],
        bump
    )]
    pub position: Box<Account<'info, Position>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Sell<'info> {
    pub wallet: Signer<'info>,
    #[account(mut, seeds = [SEASON_SEED, &season.season_id.to_le_bytes()], bump = season.bump)]
    pub season: Box<Account<'info, Season>>,
    #[account(
        mut,
        seeds = [MARKET_SEED, season.key().as_ref(), market.startup_id.as_ref()],
        bump = market.bump,
        has_one = season @ GameError::AccountMismatch
    )]
    pub market: Box<Account<'info, Market>>,
    #[account(
        mut,
        seeds = [PLAYER_SEED, season.key().as_ref(), wallet.key().as_ref()],
        bump = player.bump,
        has_one = season @ GameError::AccountMismatch,
        has_one = wallet @ GameError::Unauthorized
    )]
    pub player: Box<Account<'info, Player>>,
    #[account(
        mut,
        seeds = [POSITION_SEED, market.key().as_ref(), player.key().as_ref()],
        bump = position.bump,
        has_one = market @ GameError::AccountMismatch,
        has_one = player @ GameError::AccountMismatch
    )]
    pub position: Box<Account<'info, Position>>,
}

#[event]
pub struct ConfigChanged {
    pub genesis_hash: [u8; 32],
    pub admin: Pubkey,
    pub pending_admin: Pubkey,
    pub approver: Pubkey,
    pub enroller: Pubkey,
}

#[event]
pub struct SeasonChanged {
    pub season: Pubkey,
    pub season_id: u64,
    pub starts_at: i64,
    pub ends_at: i64,
    pub enrollment_paused: bool,
    pub buys_paused: bool,
}

#[event]
pub struct MarketChanged {
    pub season: Pubkey,
    pub season_id: u64,
    pub market: Pubkey,
    pub startup_id: [u8; 32],
    pub buys_enabled: bool,
    pub max_supply: u64,
}

#[event]
pub struct PlayerEnrolled {
    pub season: Pubkey,
    pub season_id: u64,
    pub player: Pubkey,
    pub wallet: Pubkey,
    pub enrollment_id: [u8; 32],
    pub granted: u64,
    pub timestamp: i64,
}

#[event]
pub struct TradeExecuted {
    pub season: Pubkey,
    pub season_id: u64,
    pub market: Pubkey,
    pub startup_id: [u8; 32],
    pub player: Pubkey,
    pub wallet: Pubkey,
    /// The accepted order sequence of this player.
    pub sequence: u64,
    pub is_buy: bool,
    pub amount: u64,
    pub gross: u64,
    pub fee: u64,
    pub total: u64,
    pub supply_before: u64,
    pub supply_after: u64,
    /// This market's reserve.
    pub reserve_after: u64,
    pub available_after: u64,
    pub units_after: u64,
    pub timestamp: i64,
    pub slot: u64,
}
