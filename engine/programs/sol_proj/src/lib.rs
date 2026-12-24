use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Burn, Mint, MintTo, Token, TokenAccount};

pub mod accounting;
pub mod curve;

pub const MAX_ORDER: u64 = 10_000;
pub const MAX_SUPPLY: u64 = 100_000;
pub const MAX_QUOTE_LIFETIME: i64 = 60;

fn validate_order(amount: u64, expires_at: i64, now: i64) -> Result<()> {
    require!(
        amount > 0 && amount <= MAX_ORDER,
        ErrorCode::InvalidQuantity
    );
    require!(expires_at > now, ErrorCode::QuoteExpired);
    let latest = now
        .checked_add(MAX_QUOTE_LIFETIME)
        .ok_or(ErrorCode::MathOverflow)?;
    require!(expires_at <= latest, ErrorCode::InvalidExpiry);
    Ok(())
}

fn buy_supply(supply: u64, amount: u64, market_cap: u64) -> Result<u64> {
    let next = supply.checked_add(amount).ok_or(ErrorCode::MathOverflow)?;
    require!(
        next <= market_cap.min(MAX_SUPPLY),
        ErrorCode::SupplyLimitExceeded
    );
    Ok(next)
}

fn validate_config(admin: Pubkey, guardian: Pubkey, fee_wallet: Pubkey, share: u16) -> Result<()> {
    for key in [admin, guardian, fee_wallet] {
        require_keys_neq!(key, Pubkey::default(), ErrorCode::InvalidAddress);
    }
    require!(
        share as u64 <= accounting::BPS,
        ErrorCode::InvalidStartupShare
    );
    Ok(())
}

/// Fails the instruction unless the market covers its rent, its whole curve
/// reserve and every unpaid fee. Every path that moves market lamports ends here.
fn check_solvent(profile: &Account<ArtistProfile>) -> Result<()> {
    let info = profile.to_account_info();
    let rent = Rent::get()?.minimum_balance(info.data_len());
    let required = accounting::required_balance(
        rent,
        profile.token_supply,
        profile.platform_fees,
        profile.startup_fees,
    )
    .ok_or(ErrorCode::MathOverflow)?;
    require_gte!(info.lamports(), required, ErrorCode::InsufficientReserve);
    Ok(())
}

/// Moves lamports out of a market. Direct lamport movement must follow every CPI.
fn pay_from_market<'info>(
    market: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    amount: u64,
) -> Result<()> {
    // The same account twice would net to nothing while the books recorded a payment.
    require_keys_neq!(market.key(), to.key(), ErrorCode::InvalidAddress);
    let market_after = market
        .lamports()
        .checked_sub(amount)
        .ok_or(ErrorCode::InsufficientReserve)?;
    let to_after = to
        .lamports()
        .checked_add(amount)
        .ok_or(ErrorCode::MathOverflow)?;
    **market.try_borrow_mut_lamports()? = market_after;
    **to.try_borrow_mut_lamports()? = to_after;
    Ok(())
}

declare_id!("8MJTdU3QNxhcNkU2QT88DV7quGMK5iWq4673rDsdLFjR");

#[program]
pub mod sol_proj {
    use super::*;

    /// Creates the one platform configuration. Only the program's upgrade authority
    /// may call it, so nobody can claim a fresh deployment first.
    pub fn initialize_config(
        ctx: Context<InitializeConfig>,
        admin: Pubkey,
        guardian: Pubkey,
        fee_wallet: Pubkey,
        startup_share_bps: u16,
    ) -> Result<()> {
        validate_config(admin, guardian, fee_wallet, startup_share_bps)?;
        let config = &mut ctx.accounts.config;
        config.admin = admin;
        config.pending_admin = Pubkey::default();
        config.guardian = guardian;
        config.fee_wallet = fee_wallet;
        config.startup_share_bps = startup_share_bps;
        config.buys_paused = false;
        config.bump = ctx.bumps.config;
        emit_config(config);
        Ok(())
    }

    /// Changes the guardian, the fee wallet and the startup's share of later fees.
    /// Fees already earned keep the split they were earned under.
    pub fn update_config(
        ctx: Context<AdminConfig>,
        guardian: Pubkey,
        fee_wallet: Pubkey,
        startup_share_bps: u16,
    ) -> Result<()> {
        let config = &mut ctx.accounts.config;
        validate_config(config.admin, guardian, fee_wallet, startup_share_bps)?;
        config.guardian = guardian;
        config.fee_wallet = fee_wallet;
        config.startup_share_bps = startup_share_bps;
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
        config.admin = ctx.accounts.pending_admin.key();
        config.pending_admin = Pubkey::default();
        emit_config(config);
        Ok(())
    }

    /// Stops or resumes buying in every market. Selling cannot be paused. The
    /// guardian may only stop buying; resuming takes the admin.
    pub fn set_buys_paused(ctx: Context<PauseBuys>, paused: bool) -> Result<()> {
        let config = &mut ctx.accounts.config;
        let signer = ctx.accounts.authority.key();
        require!(
            signer == config.admin || (paused && signer == config.guardian),
            ErrorCode::Unauthorized
        );
        config.buys_paused = paused;
        emit_config(config);
        Ok(())
    }

    /// Anyone may register, but nothing can be bought until the admin enables it.
    pub fn register_artist(ctx: Context<RegisterArtist>) -> Result<()> {
        let authority = ctx.accounts.authority.key();
        let profile = &mut ctx.accounts.artist_profile;
        profile.authority = authority;
        profile.token_mint = ctx.accounts.token_mint.key();
        profile.token_supply = 0;
        profile.profile_bump = ctx.bumps.artist_profile;
        profile.controller = authority;
        profile.payout_wallet = authority;
        profile.buys_enabled = false;
        profile.max_supply = 0;
        profile.platform_fees = 0;
        profile.startup_fees = 0;
        emit!(ArtistRegistered {
            artist: profile.authority,
            profile: profile.key(),
            token_mint: profile.token_mint,
            timestamp: Clock::get()?.unix_timestamp,
        });
        Ok(())
    }

    /// Opens or closes buying in one market and sets its supply cap. A cap below the
    /// current supply only stops new buys.
    pub fn set_market(
        ctx: Context<AdminMarket>,
        buys_enabled: bool,
        max_supply: u64,
    ) -> Result<()> {
        require!(max_supply <= MAX_SUPPLY, ErrorCode::SupplyLimitExceeded);
        let profile = &mut ctx.accounts.artist_profile;
        profile.buys_enabled = buys_enabled;
        profile.max_supply = max_supply;
        emit_market(profile);
        Ok(())
    }

    /// Replaces the key that manages a startup's payouts. The current controller may
    /// hand over, and the admin may recover a lost or stolen one.
    pub fn set_controller(ctx: Context<SetController>, controller: Pubkey) -> Result<()> {
        require_keys_neq!(controller, Pubkey::default(), ErrorCode::InvalidAddress);
        let signer = ctx.accounts.authority.key();
        let profile = &mut ctx.accounts.artist_profile;
        require!(
            signer == profile.controller || signer == ctx.accounts.config.admin,
            ErrorCode::Unauthorized
        );
        profile.controller = controller;
        // Whoever held the old key may have redirected the payouts.
        profile.payout_wallet = controller;
        emit_market(profile);
        Ok(())
    }

    pub fn set_payout_wallet(ctx: Context<ControlMarket>, payout_wallet: Pubkey) -> Result<()> {
        require_keys_neq!(payout_wallet, Pubkey::default(), ErrorCode::InvalidAddress);
        let profile = &mut ctx.accounts.artist_profile;
        profile.payout_wallet = payout_wallet;
        emit_market(profile);
        Ok(())
    }

    /// Pays the startup its earned fees. It can never reach the curve reserve.
    pub fn claim_startup_fees(ctx: Context<ClaimStartupFees>) -> Result<()> {
        let profile = &mut ctx.accounts.artist_profile;
        let amount = std::mem::take(&mut profile.startup_fees);
        require!(amount > 0, ErrorCode::NothingToClaim);
        pay_from_market(
            &profile.to_account_info(),
            &ctx.accounts.payout_wallet.to_account_info(),
            amount,
        )?;
        check_solvent(profile)?;
        emit!(FeesPaid {
            artist: profile.authority,
            to: profile.payout_wallet,
            to_startup: true,
            amount,
        });
        Ok(())
    }

    /// Pays the platform its earned fees. Anyone may trigger it, because the money
    /// can only go to the configured wallet.
    pub fn collect_platform_fees(ctx: Context<CollectPlatformFees>) -> Result<()> {
        let profile = &mut ctx.accounts.artist_profile;
        let amount = std::mem::take(&mut profile.platform_fees);
        require!(amount > 0, ErrorCode::NothingToClaim);
        pay_from_market(
            &profile.to_account_info(),
            &ctx.accounts.fee_wallet.to_account_info(),
            amount,
        )?;
        check_solvent(profile)?;
        emit!(FeesPaid {
            artist: profile.authority,
            to: ctx.accounts.config.fee_wallet,
            to_startup: false,
            amount,
        });
        Ok(())
    }

    pub fn buy_token_bounded(
        ctx: Context<BuyToken>,
        amount: u64,
        max_total_lamports: u64,
        expires_at: i64,
    ) -> Result<()> {
        let timestamp = Clock::get()?.unix_timestamp;
        validate_order(amount, expires_at, timestamp)?;
        let config = &ctx.accounts.config;
        require!(!config.buys_paused, ErrorCode::BuysPaused);
        require!(
            ctx.accounts.artist_profile.buys_enabled,
            ErrorCode::MarketNotOpen
        );
        let supply = ctx.accounts.artist_profile.token_supply;
        let next_supply = buy_supply(supply, amount, ctx.accounts.artist_profile.max_supply)?;
        let cost = curve::buy_cost(supply, amount).ok_or(ErrorCode::MathOverflow)?;
        let fee = curve::fee(cost);
        let total = cost.checked_add(fee).ok_or(ErrorCode::MathOverflow)?;
        require!(total <= max_total_lamports, ErrorCode::PriceLimitExceeded);

        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                system_program::Transfer {
                    from: ctx.accounts.buyer.to_account_info(),
                    to: ctx.accounts.artist_profile.to_account_info(),
                },
            ),
            total,
        )?;
        let profile = &mut ctx.accounts.artist_profile;
        let seeds: &[&[u8]] = &[
            b"artist",
            profile.authority.as_ref(),
            &[profile.profile_bump],
        ];
        token::mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                MintTo {
                    mint: ctx.accounts.token_mint.to_account_info(),
                    to: ctx.accounts.user_token_account.to_account_info(),
                    authority: profile.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )?;

        profile.token_supply = next_supply;
        let startup_fee = profile.accrue_fee(fee, config.startup_share_bps)?;
        check_solvent(profile)?;
        emit!(TradeExecuted {
            artist: profile.authority,
            trader: ctx.accounts.buyer.key(),
            token_mint: profile.token_mint,
            is_buy: true,
            amount,
            gross_lamports: cost,
            fee_lamports: fee,
            total_lamports: total,
            supply_before: supply,
            supply_after: next_supply,
            timestamp,
            startup_fee_lamports: startup_fee,
        });
        Ok(())
    }

    /// Selling ignores the pause, the market switch and the supply cap.
    pub fn sell_token_bounded(
        ctx: Context<SellToken>,
        amount: u64,
        min_total_lamports: u64,
        expires_at: i64,
    ) -> Result<()> {
        let timestamp = Clock::get()?.unix_timestamp;
        validate_order(amount, expires_at, timestamp)?;
        let supply = ctx.accounts.artist_profile.token_supply;
        let refund = curve::sell_refund(supply, amount).ok_or(ErrorCode::MathOverflow)?;
        let fee = curve::fee(refund);
        let total = refund.checked_sub(fee).ok_or(ErrorCode::MathOverflow)?;
        require!(total >= min_total_lamports, ErrorCode::PriceLimitExceeded);

        token::burn(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Burn {
                    mint: ctx.accounts.token_mint.to_account_info(),
                    from: ctx.accounts.user_token_account.to_account_info(),
                    authority: ctx.accounts.seller.to_account_info(),
                },
            ),
            amount,
        )?;

        let profile = &mut ctx.accounts.artist_profile;
        profile.token_supply = supply - amount; // checked inside sell_refund
        let startup_fee = profile.accrue_fee(fee, ctx.accounts.config.startup_share_bps)?;
        pay_from_market(
            &profile.to_account_info(),
            &ctx.accounts.seller.to_account_info(),
            total,
        )?;
        check_solvent(profile)?;
        emit!(TradeExecuted {
            artist: profile.authority,
            trader: ctx.accounts.seller.key(),
            token_mint: profile.token_mint,
            is_buy: false,
            amount,
            gross_lamports: refund,
            fee_lamports: fee,
            total_lamports: total,
            supply_before: supply,
            supply_after: profile.token_supply,
            timestamp,
            startup_fee_lamports: startup_fee,
        });
        Ok(())
    }
}

fn emit_config(config: &PlatformConfig) {
    emit!(ConfigChanged {
        admin: config.admin,
        pending_admin: config.pending_admin,
        guardian: config.guardian,
        fee_wallet: config.fee_wallet,
        startup_share_bps: config.startup_share_bps,
        buys_paused: config.buys_paused,
    });
}

fn emit_market(profile: &ArtistProfile) {
    emit!(MarketChanged {
        artist: profile.authority,
        controller: profile.controller,
        payout_wallet: profile.payout_wallet,
        buys_enabled: profile.buys_enabled,
        max_supply: profile.max_supply,
    });
}

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    #[account(mut)]
    pub upgrade_authority: Signer<'info>,

    #[account(
        init,
        payer = upgrade_authority,
        space = 8 + PlatformConfig::INIT_SPACE,
        seeds = [b"config"],
        bump
    )]
    pub config: Account<'info, PlatformConfig>,

    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ ErrorCode::Unauthorized)]
    pub program: Program<'info, crate::program::SolProj>,

    #[account(constraint = program_data.upgrade_authority_address == Some(upgrade_authority.key()) @ ErrorCode::Unauthorized)]
    pub program_data: Account<'info, ProgramData>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin @ ErrorCode::Unauthorized)]
    pub config: Account<'info, PlatformConfig>,
}

#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    pub pending_admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = pending_admin @ ErrorCode::Unauthorized)]
    pub config: Account<'info, PlatformConfig>,
}

#[derive(Accounts)]
pub struct PauseBuys<'info> {
    pub authority: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, PlatformConfig>,
}

#[derive(Accounts)]
pub struct AdminMarket<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin @ ErrorCode::Unauthorized)]
    pub config: Account<'info, PlatformConfig>,
    #[account(
        mut,
        seeds = [b"artist", artist_profile.authority.as_ref()],
        bump = artist_profile.profile_bump
    )]
    pub artist_profile: Account<'info, ArtistProfile>,
}

#[derive(Accounts)]
pub struct SetController<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, PlatformConfig>,
    #[account(
        mut,
        seeds = [b"artist", artist_profile.authority.as_ref()],
        bump = artist_profile.profile_bump
    )]
    pub artist_profile: Account<'info, ArtistProfile>,
}

#[derive(Accounts)]
pub struct ControlMarket<'info> {
    pub controller: Signer<'info>,
    #[account(
        mut,
        seeds = [b"artist", artist_profile.authority.as_ref()],
        bump = artist_profile.profile_bump,
        has_one = controller @ ErrorCode::Unauthorized
    )]
    pub artist_profile: Account<'info, ArtistProfile>,
}

#[derive(Accounts)]
pub struct ClaimStartupFees<'info> {
    pub controller: Signer<'info>,
    #[account(
        mut,
        seeds = [b"artist", artist_profile.authority.as_ref()],
        bump = artist_profile.profile_bump,
        has_one = controller @ ErrorCode::Unauthorized,
        has_one = payout_wallet @ ErrorCode::InvalidAddress
    )]
    pub artist_profile: Account<'info, ArtistProfile>,
    #[account(mut)]
    pub payout_wallet: SystemAccount<'info>,
}

#[derive(Accounts)]
pub struct CollectPlatformFees<'info> {
    #[account(seeds = [b"config"], bump = config.bump, has_one = fee_wallet @ ErrorCode::InvalidAddress)]
    pub config: Account<'info, PlatformConfig>,
    #[account(
        mut,
        seeds = [b"artist", artist_profile.authority.as_ref()],
        bump = artist_profile.profile_bump
    )]
    pub artist_profile: Account<'info, ArtistProfile>,
    #[account(mut)]
    pub fee_wallet: SystemAccount<'info>,
}

#[derive(Accounts)]
pub struct RegisterArtist<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    // The PDA that stores artist state. It will also be the Mint Authority.
    #[account(
        init,
        payer = authority,
        space = 8 + ArtistProfile::INIT_SPACE,
        seeds = [b"artist", authority.key().as_ref()],
        bump
    )]
    pub artist_profile: Account<'info, ArtistProfile>,

    // The SPL Token Mint. We create it here, without a freeze authority: nobody can
    // lock a holder's tokens.
    #[account(
        init,
        payer = authority,
        mint::decimals = 0,
        mint::authority = artist_profile,
        seeds = [b"mint", authority.key().as_ref()],
        bump
    )]
    pub token_mint: Account<'info, Mint>,

    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct BuyToken<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,

    #[account(
        mut,
        seeds = [b"artist", artist_profile.authority.as_ref()],
        bump = artist_profile.profile_bump
    )]
    pub artist_profile: Account<'info, ArtistProfile>,

    #[account(
        mut,
        address = artist_profile.token_mint
    )]
    pub token_mint: Account<'info, Mint>,

    #[account(
        init_if_needed,
        payer = buyer,
        associated_token::mint = token_mint,
        associated_token::authority = buyer,
    )]
    pub user_token_account: Account<'info, TokenAccount>,

    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, PlatformConfig>>,

    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
}

#[derive(Accounts)]
pub struct SellToken<'info> {
    #[account(mut)]
    pub seller: Signer<'info>,

    #[account(
        mut,
        seeds = [b"artist", artist_profile.authority.as_ref()],
        bump = artist_profile.profile_bump
    )]
    pub artist_profile: Account<'info, ArtistProfile>,

    #[account(
        mut,
        address = artist_profile.token_mint
    )]
    pub token_mint: Account<'info, Mint>,

    // Owner-only redemption: approved SPL delegates cannot redeem into their own SOL wallet.
    #[account(mut, token::mint = token_mint, token::authority = seller)]
    pub user_token_account: Account<'info, TokenAccount>,

    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, PlatformConfig>>,

    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
}

#[account]
#[derive(InitSpace)]
pub struct PlatformConfig {
    /// Approves markets and changes this account. Use a multisig on a real network.
    pub admin: Pubkey,
    pub pending_admin: Pubkey,
    /// May stop buying in an emergency, and nothing else.
    pub guardian: Pubkey,
    pub fee_wallet: Pubkey,
    /// The startup's part of each trading fee, in basis points of that fee.
    pub startup_share_bps: u16,
    pub buys_paused: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct ArtistProfile {
    /// The key that registered the market. It names the market's addresses and never
    /// changes, so it holds no power: `controller` does.
    pub authority: Pubkey,
    pub token_mint: Pubkey,
    /// Curve-issued supply net of program redemptions. An external SPL burn is a
    /// donation: it does not lower this counter or release reserve. This preserves
    /// existing redemption economics and can leave permanently unclaimed reserve.
    pub token_supply: u64,
    pub profile_bump: u8,
    pub controller: Pubkey,
    pub payout_wallet: Pubkey,
    pub buys_enabled: bool,
    pub max_supply: u64,
    /// Earned and not yet withdrawn. Held on top of the reserve, never part of it.
    pub platform_fees: u64,
    pub startup_fees: u64,
}

impl ArtistProfile {
    /// Records a fee and returns the startup's part.
    fn accrue_fee(&mut self, fee: u64, startup_share_bps: u16) -> Result<u64> {
        let (platform, startup) =
            accounting::split_fee(fee, startup_share_bps).ok_or(ErrorCode::InvalidStartupShare)?;
        self.platform_fees = self
            .platform_fees
            .checked_add(platform)
            .ok_or(ErrorCode::MathOverflow)?;
        self.startup_fees = self
            .startup_fees
            .checked_add(startup)
            .ok_or(ErrorCode::MathOverflow)?;
        Ok(startup)
    }
}

#[error_code]
pub enum ErrorCode {
    #[msg("Math overflow.")]
    MathOverflow,
    #[msg("Reserve cannot cover this sale and stay rent-exempt.")]
    InsufficientReserve,
    #[msg("Order quantity must be between 1 and 10000 tokens.")]
    InvalidQuantity,
    #[msg("Quote expired; request a fresh quote.")]
    QuoteExpired,
    #[msg("Quote expiry must be within 60 seconds of the chain clock.")]
    InvalidExpiry,
    #[msg("Buy would exceed the market supply cap.")]
    SupplyLimitExceeded,
    #[msg("Execution price exceeds the signed fee-inclusive limit.")]
    PriceLimitExceeded,
    #[msg("This key may not perform the action.")]
    Unauthorized,
    #[msg("This address cannot be used here.")]
    InvalidAddress,
    #[msg("The startup share must be between 0 and 10000 basis points.")]
    InvalidStartupShare,
    #[msg("Buying is paused. Selling stays open.")]
    BuysPaused,
    #[msg("This market is not open for buying.")]
    MarketNotOpen,
    #[msg("There are no fees to pay out.")]
    NothingToClaim,
}

#[event]
pub struct ArtistRegistered {
    pub artist: Pubkey,
    pub profile: Pubkey,
    pub token_mint: Pubkey,
    pub timestamp: i64,
}

#[event]
pub struct TradeExecuted {
    pub artist: Pubkey,
    pub trader: Pubkey,
    pub token_mint: Pubkey,
    pub is_buy: bool,
    pub amount: u64,
    pub gross_lamports: u64,
    pub fee_lamports: u64,
    pub total_lamports: u64,
    pub supply_before: u64,
    pub supply_after: u64,
    pub timestamp: i64,
    /// The startup's part of `fee_lamports`.
    pub startup_fee_lamports: u64,
}

#[event]
pub struct ConfigChanged {
    pub admin: Pubkey,
    pub pending_admin: Pubkey,
    pub guardian: Pubkey,
    pub fee_wallet: Pubkey,
    pub startup_share_bps: u16,
    pub buys_paused: bool,
}

#[event]
pub struct MarketChanged {
    pub artist: Pubkey,
    pub controller: Pubkey,
    pub payout_wallet: Pubkey,
    pub buys_enabled: bool,
    pub max_supply: u64,
}

#[event]
pub struct FeesPaid {
    pub artist: Pubkey,
    pub to: Pubkey,
    pub to_startup: bool,
    pub amount: u64,
}

#[cfg(test)]
mod order_tests {
    use super::*;

    #[test]
    fn bounded_instruction_discriminators_cannot_dispatch_to_legacy_trades() {
        use anchor_lang::Discriminator;
        assert_eq!(
            instruction::BuyTokenBounded::DISCRIMINATOR,
            &[34, 39, 248, 194, 140, 154, 2, 184]
        );
        assert_eq!(
            instruction::SellTokenBounded::DISCRIMINATOR,
            &[208, 134, 122, 98, 49, 103, 152, 175]
        );
        assert_ne!(
            instruction::BuyTokenBounded::DISCRIMINATOR,
            &[138, 127, 14, 91, 38, 87, 115, 105]
        );
        assert_ne!(
            instruction::SellTokenBounded::DISCRIMINATOR,
            &[109, 61, 40, 187, 230, 176, 135, 174]
        );
    }

    #[test]
    fn quote_deadline_and_quantity_bounds() {
        assert!(validate_order(1, 101, 100).is_ok());
        assert!(validate_order(MAX_ORDER, 160, 100).is_ok());
        assert!(validate_order(0, 101, 100).is_err());
        assert!(validate_order(MAX_ORDER + 1, 101, 100).is_err());
        assert!(validate_order(1, 100, 100).is_err());
        assert!(validate_order(1, 99, 100).is_err());
        assert!(validate_order(1, 161, 100).is_err());
    }

    #[test]
    fn supply_cap_only_applies_to_new_buys() {
        assert_eq!(
            buy_supply(MAX_SUPPLY - 1, 1, MAX_SUPPLY).unwrap(),
            MAX_SUPPLY
        );
        assert!(buy_supply(MAX_SUPPLY, 1, u64::MAX).is_err());
        assert!(buy_supply(u64::MAX, 1, MAX_SUPPLY).is_err());
        assert_eq!(buy_supply(5, 5, 10).unwrap(), 10);
        assert!(buy_supply(5, 6, 10).is_err());
        assert!(buy_supply(0, 1, 0).is_err());
        // Legacy markets above the cap can still redeem through the same curve.
        assert!(curve::sell_refund(MAX_SUPPLY + 1, 1).is_some());
    }
}
