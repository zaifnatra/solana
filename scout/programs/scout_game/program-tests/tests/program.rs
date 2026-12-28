//! Runs the built program in an in-process simulator. Build it first with
//! `anchor build` in `scout/`; no validator or network is used.

use anchor_lang::{
    prelude::Pubkey, AccountDeserialize, AnchorDeserialize, Discriminator, InstructionData,
    ToAccountMetas,
};
use litesvm::{types::TransactionMetadata, LiteSVM};
use scout_game::{accounts, error::GameError, instruction, state::*, TradeExecuted};
use solana_account::Account;
use solana_address::Address;
use solana_clock::Clock;
use solana_instruction::{account_meta::AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

const START: i64 = 1_800_000_000;
const GENESIS: [u8; 32] = [9; 32];
const LOADER: Pubkey = anchor_lang::prelude::pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");
const SYSTEM: Pubkey = anchor_lang::solana_program::system_program::ID;

// Anchor and the simulator use different versions of the same 32-byte key type.
fn addr(key: Pubkey) -> Address {
    Address::from(key.to_bytes())
}
fn key(keypair: &Keypair) -> Pubkey {
    Pubkey::from(keypair.pubkey().to_bytes())
}
fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &scout_game::ID).0
}
fn config() -> Pubkey {
    pda(&[b"config-v1"])
}
fn season(id: u64) -> Pubkey {
    pda(&[b"season-v1", &id.to_le_bytes()])
}
fn market(season_id: u64, startup: u8) -> Pubkey {
    pda(&[b"market-v1", season(season_id).as_ref(), &[startup; 32]])
}
fn player(season_id: u64, wallet: &Keypair) -> Pubkey {
    pda(&[
        b"player-v1",
        season(season_id).as_ref(),
        key(wallet).as_ref(),
    ])
}
fn position(market: Pubkey, player: Pubkey) -> Pubkey {
    pda(&[b"position-v1", market.as_ref(), player.as_ref()])
}
fn ix(accounts: impl ToAccountMetas, data: impl InstructionData) -> Instruction {
    Instruction {
        program_id: addr(scout_game::ID),
        accounts: accounts
            .to_account_metas(None)
            .into_iter()
            .map(|m| AccountMeta {
                pubkey: addr(m.pubkey),
                is_signer: m.is_signer,
                is_writable: m.is_writable,
            })
            .collect(),
        data: data.data(),
    }
}

struct Game {
    svm: LiteSVM,
    sponsor: Keypair,
    upgrade: Keypair,
    admin: Keypair,
    approver: Keypair,
    enroller: Keypair,
}

impl Game {
    /// The program is loaded, but nothing is configured.
    fn bare() -> Self {
        let mut svm = LiteSVM::new();
        let [sponsor, upgrade, admin, approver, enroller] = [(); 5].map(|_| Keypair::new());
        for who in [&sponsor, &upgrade] {
            svm.airdrop(&who.pubkey(), 100_000_000_000).unwrap();
        }
        let elf = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../target/deploy/scout_game.so"
        ))
        .expect("run `anchor build` in scout/ first");
        let program_data = Pubkey::find_program_address(&[scout_game::ID.as_ref()], &LOADER).0;
        // Loader state 3: slot, upgrade authority, then the program.
        let mut data = vec![3, 0, 0, 0];
        data.extend(0u64.to_le_bytes());
        data.push(1);
        data.extend(upgrade.pubkey().to_bytes());
        data.extend(elf);
        // Loader state 2: where the program data is.
        let mut pointer = vec![2, 0, 0, 0];
        pointer.extend(program_data.to_bytes());
        for (address, data, executable) in
            [(program_data, data, false), (scout_game::ID, pointer, true)]
        {
            let account = Account {
                lamports: svm.minimum_balance_for_rent_exemption(data.len()),
                data,
                owner: addr(LOADER),
                executable,
                rent_epoch: 0,
            };
            svm.set_account(addr(address), account).unwrap();
        }
        let mut game = Game {
            svm,
            sponsor,
            upgrade,
            admin,
            approver,
            enroller,
        };
        game.set_time(START);
        game
    }

    /// Seasons 1 and 2 run for a day. Season 1 has open markets 1 and 2, season 2
    /// has open market 1.
    fn new() -> Self {
        let mut game = Self::bare();
        let upgrade = game.upgrade.insecure_clone();
        game.initialize(&upgrade, GENESIS).unwrap();
        for id in [1, 2] {
            game.create_season(id).unwrap();
        }
        for (season_id, startup) in [(1, 1), (1, 2), (2, 1)] {
            let approver = game.approver.insecure_clone();
            game.register(&approver, season_id, startup).unwrap();
            game.set_market(&approver, season_id, startup, true, 100_000)
                .unwrap();
        }
        game
    }

    fn set_time(&mut self, now: i64) {
        let mut clock: Clock = self.svm.get_sysvar();
        clock.unix_timestamp = now;
        clock.slot += 1;
        self.svm.set_sysvar(&clock);
    }

    /// The sponsor pays every network fee. Returns the program's error code.
    fn send(&mut self, ix: Instruction, signers: &[&Keypair]) -> Result<TransactionMetadata, u32> {
        self.svm.expire_blockhash();
        let sponsor = self.sponsor.insecure_clone();
        let mut all = vec![&sponsor];
        all.extend(signers.iter().filter(|s| s.pubkey() != sponsor.pubkey()));
        let message = Message::new(&[ix], Some(&sponsor.pubkey()));
        let tx = Transaction::new(&all, message, self.svm.latest_blockhash());
        self.svm.send_transaction(tx).map_err(|failed| {
            let text = format!("{:?}", failed.err);
            text.split("Custom(")
                .nth(1)
                .and_then(|rest| rest.split(')').next())
                .and_then(|code| code.parse().ok())
                .unwrap_or_else(|| panic!("{text}\n{:#?}", failed.meta.logs))
        })
    }

    fn initialize(
        &mut self,
        signer: &Keypair,
        genesis_hash: [u8; 32],
    ) -> Result<TransactionMetadata, u32> {
        let ix = ix(
            accounts::InitializeConfig {
                upgrade_authority: key(signer),
                config: config(),
                program: scout_game::ID,
                program_data: Pubkey::find_program_address(&[scout_game::ID.as_ref()], &LOADER).0,
                system_program: SYSTEM,
            },
            instruction::InitializeConfig {
                genesis_hash,
                admin: key(&self.admin),
                approver: key(&self.approver),
                enroller: key(&self.enroller),
            },
        );
        self.send(ix, &[signer])
    }

    fn create_season(&mut self, season_id: u64) -> Result<TransactionMetadata, u32> {
        let admin = self.admin.insecure_clone();
        self.create_season_as(&admin, season_id, START + 86_400)
    }

    fn create_season_as(
        &mut self,
        admin: &Keypair,
        season_id: u64,
        ends_at: i64,
    ) -> Result<TransactionMetadata, u32> {
        let ix = ix(
            accounts::CreateSeason {
                payer: key(&self.sponsor),
                admin: key(admin),
                config: config(),
                season: season(season_id),
                system_program: SYSTEM,
            },
            instruction::CreateSeason {
                season_id,
                starts_at: START,
                ends_at,
            },
        );
        self.send(ix, &[admin])
    }

    fn pause(
        &mut self,
        admin: &Keypair,
        enrollment_paused: bool,
        buys_paused: bool,
    ) -> Result<TransactionMetadata, u32> {
        let ix = ix(
            accounts::AdminSeason {
                admin: key(admin),
                config: config(),
                season: season(1),
            },
            instruction::SetSeasonPauses {
                enrollment_paused,
                buys_paused,
            },
        );
        self.send(ix, &[admin])
    }

    fn register(
        &mut self,
        approver: &Keypair,
        season_id: u64,
        startup: u8,
    ) -> Result<TransactionMetadata, u32> {
        let ix = ix(
            accounts::RegisterMarket {
                payer: key(&self.sponsor),
                approver: key(approver),
                config: config(),
                season: season(season_id),
                market: market(season_id, startup),
                system_program: SYSTEM,
            },
            instruction::RegisterMarket {
                startup_id: [startup; 32],
                max_supply: 100_000,
            },
        );
        self.send(ix, &[approver])
    }

    fn set_market(
        &mut self,
        approver: &Keypair,
        season_id: u64,
        startup: u8,
        buys_enabled: bool,
        max_supply: u64,
    ) -> Result<TransactionMetadata, u32> {
        let ix = ix(
            accounts::ApproverMarket {
                approver: key(approver),
                config: config(),
                season: season(season_id),
                market: market(season_id, startup),
            },
            instruction::SetMarket {
                buys_enabled,
                max_supply,
            },
        );
        self.send(ix, &[approver])
    }

    fn enroll(
        &mut self,
        season_id: u64,
        wallet: &Keypair,
        id: u8,
    ) -> Result<TransactionMetadata, u32> {
        let enroller = self.enroller.insecure_clone();
        self.enroll_as(&enroller, season_id, wallet, id)
    }

    fn enroll_as(
        &mut self,
        enroller: &Keypair,
        season_id: u64,
        wallet: &Keypair,
        id: u8,
    ) -> Result<TransactionMetadata, u32> {
        let ix = ix(
            accounts::Enroll {
                payer: key(&self.sponsor),
                wallet: key(wallet),
                enroller: key(enroller),
                config: config(),
                season: season(season_id),
                player: player(season_id, wallet),
                enrollment: pda(&[b"enrollment-v1", season(season_id).as_ref(), &[id; 32]]),
                system_program: SYSTEM,
            },
            instruction::Enroll {
                enrollment_id: [id; 32],
            },
        );
        self.send(ix, &[wallet, enroller])
    }

    fn player(&mut self, id: u8) -> Keypair {
        let wallet = Keypair::new();
        self.enroll(1, &wallet, id).unwrap();
        wallet
    }

    fn buy_accounts(&self, season_id: u64, startup: u8, wallet: &Keypair) -> accounts::Buy {
        let (market, player) = (market(season_id, startup), player(season_id, wallet));
        accounts::Buy {
            payer: key(&self.sponsor),
            wallet: key(wallet),
            season: season(season_id),
            market,
            player,
            position: position(market, player),
            system_program: SYSTEM,
        }
    }

    fn sell_accounts(&self, season_id: u64, startup: u8, wallet: &Keypair) -> accounts::Sell {
        let (market, player) = (market(season_id, startup), player(season_id, wallet));
        accounts::Sell {
            wallet: key(wallet),
            season: season(season_id),
            market,
            player,
            position: position(market, player),
        }
    }

    fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    fn buy(
        &mut self,
        startup: u8,
        wallet: &Keypair,
        amount: u64,
        max_debit: u64,
        sequence: u64,
    ) -> Result<TransactionMetadata, u32> {
        let ix = ix(
            self.buy_accounts(1, startup, wallet),
            instruction::Buy {
                amount,
                max_debit,
                expires_at: self.now() + 30,
                sequence,
            },
        );
        self.send(ix, &[wallet])
    }

    fn sell(
        &mut self,
        startup: u8,
        wallet: &Keypair,
        amount: u64,
        min_receipt: u64,
        sequence: u64,
    ) -> Result<TransactionMetadata, u32> {
        let ix = ix(
            self.sell_accounts(1, startup, wallet),
            instruction::Sell {
                amount,
                min_receipt,
                expires_at: self.now() + 30,
                sequence,
            },
        );
        self.send(ix, &[wallet])
    }

    fn read<T: AccountDeserialize>(&self, address: Pubkey) -> T {
        let account = self.svm.get_account(&addr(address)).expect("account");
        assert_eq!(account.owner, addr(scout_game::ID));
        T::try_deserialize(&mut account.data.as_slice()).unwrap()
    }

    /// Recomputes season 1's totals from the player, market and position accounts.
    fn check_books(&self, wallets: &[&Keypair]) {
        let totals: Season = self.read(season(1));
        let (mut available, mut reserve, mut fees) = (0, 0, 0);
        for wallet in wallets {
            available += self.read::<Player>(player(1, wallet)).available;
        }
        for startup in [1, 2] {
            let address = market(1, startup);
            let market: Market = self.read(address);
            let units: u64 = wallets
                .iter()
                .map(|w| addr(position(address, player(1, w))))
                .filter_map(|a| self.svm.get_account(&a))
                .map(|a| {
                    Position::try_deserialize(&mut a.data.as_slice())
                        .unwrap()
                        .units
                })
                .sum();
            assert_eq!(market.supply, units);
            assert_eq!(market.reserve, 500_000 * units * units);
            reserve += market.reserve;
            fees += market.fees;
        }
        assert_eq!(totals.players, wallets.len() as u64);
        assert_eq!(totals.granted, totals.players * 10_000_000_000);
        assert_eq!(
            (totals.available, totals.reserve, totals.fees),
            (available, reserve, fees)
        );
        assert_eq!(available + reserve + fees, totals.granted);
    }
}

fn code(error: GameError) -> u32 {
    error.into()
}

/// Anchor's `init` on an existing account fails in the System Program.
const ALREADY_IN_USE: u32 = 0;
const CONSTRAINT_SEEDS: u32 = 2006;
const WRONG_DISCRIMINATOR: u32 = 3002;
const NOT_INITIALIZED: u32 = 3012;

fn trade(meta: &TransactionMetadata) -> TradeExecuted {
    use anchor_lang::__private::base64::{engine::general_purpose::STANDARD, Engine};
    let events: Vec<_> = meta
        .logs
        .iter()
        .filter_map(|line| line.strip_prefix("Program data: "))
        .map(|text| STANDARD.decode(text).unwrap())
        .collect();
    assert_eq!(events.len(), 1);
    let body = events[0]
        .strip_prefix(TradeExecuted::DISCRIMINATOR)
        .unwrap();
    TradeExecuted::try_from_slice(body).unwrap()
}

#[test]
fn two_players_trade_and_exit_with_exact_books() {
    let mut game = Game::new();
    let (a, b) = (game.player(1), game.player(2));
    game.check_books(&[&a, &b]);

    let meta = game.buy(1, &a, 1, 525_000, 1).unwrap();
    println!("buy with new position: {} CU", meta.compute_units_consumed);
    let event = trade(&meta);
    assert_eq!(
        (event.gross, event.fee, event.total),
        (500_000, 25_000, 525_000)
    );
    assert_eq!((event.supply_before, event.supply_after), (0, 1));
    assert_eq!(
        (event.sequence, event.is_buy, event.units_after),
        (1, true, 1)
    );
    assert_eq!(event.available_after, 9_999_475_000);
    assert_eq!(event.wallet, key(&a));
    game.check_books(&[&a, &b]);

    let meta = game.sell(1, &a, 1, 475_000, 2).unwrap();
    println!("sell: {} CU", meta.compute_units_consumed);
    assert_eq!(trade(&meta).total, 475_000);
    let state: Player = game.read(player(1, &a));
    assert_eq!((state.available, state.next_sequence), (9_999_950_000, 3));
    assert_eq!(game.read::<Season>(season(1)).fees, 50_000);
    game.check_books(&[&a, &b]);

    game.buy(1, &a, 40, u64::MAX, 3).unwrap();
    game.buy(1, &b, 30, u64::MAX, 1).unwrap();
    game.buy(2, &b, 20, u64::MAX, 2).unwrap();
    game.check_books(&[&a, &b]);
    game.sell(1, &a, 15, 0, 4).unwrap();
    game.sell(2, &b, 20, 0, 3).unwrap();
    game.sell(1, &b, 30, 0, 4).unwrap();
    game.sell(1, &a, 25, 0, 5).unwrap();
    game.check_books(&[&a, &b]);
    assert_eq!(game.read::<Season>(season(1)).reserve, 0);

    // The first purchase stays on record after a full exit.
    let first: Position = game.read(position(market(1, 1), player(1, &a)));
    assert_eq!((first.units, first.first_bought_at), (0, START));

    // Players hold no lamports and pay none.
    assert_eq!(game.svm.get_balance(&a.pubkey()).unwrap_or(0), 0);
}

#[test]
fn one_grant_per_wallet_and_per_enrollment_in_each_season() {
    let mut game = Game::new();
    let (a, b) = (game.player(1), Keypair::new());
    assert_eq!(game.enroll(1, &a, 1).unwrap_err(), ALREADY_IN_USE);
    assert_eq!(game.enroll(1, &a, 2).unwrap_err(), ALREADY_IN_USE);
    assert_eq!(game.enroll(1, &b, 1).unwrap_err(), ALREADY_IN_USE);
    assert_eq!(
        game.enroll(1, &b, 0).unwrap_err(),
        code(GameError::InvalidIdentifier)
    );
    assert_eq!(
        game.enroll_as(&b, 1, &b, 3).unwrap_err(),
        code(GameError::Unauthorized)
    );
    game.check_books(&[&a]);
    // A new season has its own grant.
    game.enroll(2, &a, 1).unwrap();
    game.check_books(&[&a]);
}

#[test]
fn replayed_expired_and_out_of_bounds_orders_change_nothing() {
    let mut game = Game::new();
    let (a, b) = (game.player(1), game.player(2));
    game.buy(1, &a, 1, 525_000, 1).unwrap();
    let before = game.svm.get_account(&addr(season(1))).unwrap().data;

    for (result, error) in [
        (game.buy(1, &a, 1, u64::MAX, 1), GameError::StaleSequence),
        (game.buy(1, &a, 1, u64::MAX, 3), GameError::StaleSequence),
        (game.buy(1, &a, 0, u64::MAX, 2), GameError::InvalidQuantity),
        (
            game.buy(1, &a, 10_001, u64::MAX, 2),
            GameError::InvalidQuantity,
        ),
        (
            game.buy(1, &a, 1_000, u64::MAX, 2),
            GameError::InsufficientCredits,
        ),
        // Someone else bought first, so the old quote no longer covers the price.
        (
            game.buy(1, &b, 1, 525_000, 1),
            GameError::PriceLimitExceeded,
        ),
        (
            game.buy(1, &b, 1, 1_574_999, 1),
            GameError::PriceLimitExceeded,
        ),
        (game.sell(1, &a, 0, 0, 2), GameError::InvalidQuantity),
        (game.sell(1, &a, 2, 0, 2), GameError::InsufficientUnits),
        (
            game.sell(1, &a, u64::MAX, 0, 2),
            GameError::InsufficientUnits,
        ),
        (
            game.sell(1, &a, 1, 475_001, 2),
            GameError::PriceLimitExceeded,
        ),
    ] {
        assert_eq!(result.unwrap_err(), code(error));
    }
    for (offset, error) in [
        (-1, GameError::OrderExpired),
        (0, GameError::OrderExpired),
        (61, GameError::InvalidExpiry),
    ] {
        let expires_at = game.now() + offset;
        let order = ix(
            game.sell_accounts(1, 1, &a),
            instruction::Sell {
                amount: 1,
                min_receipt: 0,
                expires_at,
                sequence: 2,
            },
        );
        assert_eq!(game.send(order, &[&a]).unwrap_err(), code(error));
    }
    assert_eq!(game.svm.get_account(&addr(season(1))).unwrap().data, before);
    assert_eq!(game.read::<Player>(player(1, &a)).next_sequence, 2);
    // A failed first buy leaves no position account behind.
    let absent = addr(position(market(1, 1), player(1, &b)));
    assert!(game.svm.get_account(&absent).is_none());
    game.buy(1, &b, 1, 1_575_000, 1).unwrap();
    game.check_books(&[&a, &b]);
}

#[test]
fn only_the_named_role_can_act() {
    let mut game = Game::bare();
    let sponsor = game.sponsor.insecure_clone();
    let upgrade = game.upgrade.insecure_clone();
    let unauthorized = code(GameError::Unauthorized);
    assert_eq!(
        game.initialize(&sponsor, GENESIS).unwrap_err(),
        unauthorized
    );
    for bad in [[0; 32], scout_game::MAINNET_GENESIS.to_bytes()] {
        assert_eq!(
            game.initialize(&upgrade, bad).unwrap_err(),
            code(GameError::InvalidCluster)
        );
    }
    game.initialize(&upgrade, GENESIS).unwrap();
    assert_eq!(
        game.initialize(&upgrade, GENESIS).unwrap_err(),
        ALREADY_IN_USE
    );

    let (admin, approver, enroller) = (
        game.admin.insecure_clone(),
        game.approver.insecure_clone(),
        game.enroller.insecure_clone(),
    );
    let end = START + 86_400;
    for wrong in [&sponsor, &approver, &enroller] {
        assert_eq!(
            game.create_season_as(wrong, 1, end).unwrap_err(),
            unauthorized
        );
    }
    for (id, ends_at) in [(0, end), (1, START)] {
        assert_eq!(
            game.create_season_as(&admin, id, ends_at).unwrap_err(),
            code(GameError::InvalidSeason)
        );
    }
    game.create_season(1).unwrap();
    assert_eq!(game.create_season(1).unwrap_err(), ALREADY_IN_USE);
    for wrong in [&sponsor, &admin, &enroller] {
        assert_eq!(game.register(wrong, 1, 1).unwrap_err(), unauthorized);
    }
    game.register(&approver, 1, 1).unwrap();
    assert_eq!(game.register(&approver, 1, 1).unwrap_err(), ALREADY_IN_USE);
    assert_eq!(
        game.register(&approver, 1, 0).unwrap_err(),
        code(GameError::InvalidIdentifier)
    );

    // A registered market stays closed until the approver opens it.
    let a = game.player(1);
    assert_eq!(
        game.buy(1, &a, 1, u64::MAX, 1).unwrap_err(),
        code(GameError::MarketNotOpen)
    );
    for wrong in [&sponsor, &admin, &a] {
        assert_eq!(
            game.set_market(wrong, 1, 1, true, 10).unwrap_err(),
            unauthorized
        );
        if wrong.pubkey() != admin.pubkey() {
            assert_eq!(game.pause(wrong, true, true).unwrap_err(), unauthorized);
        }
    }
    assert_eq!(
        game.set_market(&approver, 1, 1, true, 100_001).unwrap_err(),
        code(GameError::SupplyLimitExceeded)
    );
}

#[test]
fn admin_handover_needs_both_sides() {
    let mut game = Game::new();
    let (admin, next) = (game.admin.insecure_clone(), Keypair::new());
    let accept = |who: &Keypair| {
        ix(
            accounts::AcceptAdmin {
                pending_admin: key(who),
                config: config(),
            },
            instruction::AcceptAdmin {},
        )
    };
    let unauthorized = code(GameError::Unauthorized);
    assert_eq!(
        game.send(accept(&next), &[&next]).unwrap_err(),
        unauthorized
    );
    let manage = accounts::AdminConfig {
        admin: key(&admin),
        config: config(),
    };
    let propose = ix(manage, instruction::ProposeAdmin { next: key(&next) });
    game.send(propose, &[&admin]).unwrap();
    game.send(accept(&next), &[&next]).unwrap();
    assert_eq!(game.pause(&admin, true, true).unwrap_err(), unauthorized);
    game.pause(&next, true, true).unwrap();

    // One key cannot hold two roles.
    let roles = ix(
        accounts::AdminConfig {
            admin: key(&next),
            config: config(),
        },
        instruction::SetRoles {
            approver: key(&admin),
            enroller: key(&admin),
        },
    );
    assert_eq!(
        game.send(roles, &[&next]).unwrap_err(),
        code(GameError::InvalidRoles)
    );
}

#[test]
fn nothing_but_the_player_can_stop_an_exit() {
    let mut game = Game::new();
    let a = game.player(1);
    let (admin, approver) = (game.admin.insecure_clone(), game.approver.insecure_clone());
    game.buy(1, &a, 4, u64::MAX, 1).unwrap();

    game.set_market(&approver, 1, 1, true, 3).unwrap();
    assert_eq!(
        game.buy(1, &a, 1, u64::MAX, 2).unwrap_err(),
        code(GameError::SupplyLimitExceeded)
    );
    game.set_market(&approver, 1, 1, false, 0).unwrap();
    assert_eq!(
        game.buy(1, &a, 1, u64::MAX, 2).unwrap_err(),
        code(GameError::MarketNotOpen)
    );
    game.sell(1, &a, 1, 0, 2).unwrap();
    game.pause(&admin, true, true).unwrap();
    assert_eq!(
        game.buy(2, &a, 1, u64::MAX, 3).unwrap_err(),
        code(GameError::BuysPaused)
    );
    assert_eq!(
        game.enroll(1, &Keypair::new(), 2).unwrap_err(),
        code(GameError::EnrollmentPaused)
    );
    game.sell(1, &a, 1, 0, 3).unwrap();

    game.pause(&admin, false, false).unwrap();
    game.set_time(START + 86_400);
    assert_eq!(
        game.buy(2, &a, 1, u64::MAX, 4).unwrap_err(),
        code(GameError::SeasonNotActive)
    );
    assert_eq!(
        game.enroll(1, &Keypair::new(), 2).unwrap_err(),
        code(GameError::SeasonNotActive)
    );
    game.sell(1, &a, 2, 0, 4).unwrap();
    game.check_books(&[&a]);
}

#[test]
fn substituted_accounts_are_rejected() {
    let mut game = Game::new();
    let (a, b) = (game.player(1), game.player(2));
    game.enroll(2, &a, 1).unwrap();
    game.buy(1, &a, 2, u64::MAX, 1).unwrap();
    game.buy(1, &b, 2, u64::MAX, 1).unwrap();
    game.buy(2, &b, 2, u64::MAX, 2).unwrap();
    let expires_at = game.now() + 30;
    let order = |sequence| instruction::Sell {
        amount: 1,
        min_receipt: 0,
        expires_at,
        sequence,
    };
    let good = || {
        let (market, player) = (market(1, 1), player(1, &a));
        accounts::Sell {
            wallet: key(&a),
            season: season(1),
            market,
            player,
            position: position(market, player),
        }
    };
    let (b_player, other_market) = (player(1, &b), market(1, 2));
    let cases = [
        // Another player's credits, units, or both.
        (
            accounts::Sell {
                player: b_player,
                ..good()
            },
            CONSTRAINT_SEEDS,
        ),
        (
            accounts::Sell {
                position: position(market(1, 1), b_player),
                ..good()
            },
            CONSTRAINT_SEEDS,
        ),
        // Wrong market, or a position from another market.
        (
            accounts::Sell {
                market: other_market,
                ..good()
            },
            CONSTRAINT_SEEDS,
        ),
        (
            accounts::Sell {
                position: position(other_market, b_player),
                ..good()
            },
            CONSTRAINT_SEEDS,
        ),
        // Wrong season, market from another season, player from another season.
        (
            accounts::Sell {
                season: season(2),
                ..good()
            },
            CONSTRAINT_SEEDS,
        ),
        (
            accounts::Sell {
                market: market(2, 1),
                ..good()
            },
            CONSTRAINT_SEEDS,
        ),
        (
            accounts::Sell {
                player: player(2, &a),
                ..good()
            },
            CONSTRAINT_SEEDS,
        ),
        // An account of the wrong type, and one this program does not own.
        (
            accounts::Sell {
                market: season(1),
                ..good()
            },
            WRONG_DISCRIMINATOR,
        ),
        (
            accounts::Sell {
                position: key(&a),
                ..good()
            },
            NOT_INITIALIZED,
        ),
    ];
    for (i, (wrong, expected)) in cases.into_iter().enumerate() {
        let result = game.send(ix(wrong, order(2)), &[&a]);
        assert_eq!(result.unwrap_err(), expected, "case {i}");
    }

    // A forged account with valid bytes but another owner.
    let forged = Keypair::new();
    let mut copy = game.svm.get_account(&addr(market(1, 1))).unwrap();
    copy.owner = addr(SYSTEM);
    game.svm.set_account(forged.pubkey(), copy).unwrap();
    let wrong = accounts::Sell {
        market: key(&forged),
        ..good()
    };
    assert_eq!(game.send(ix(wrong, order(2)), &[&a]).unwrap_err(), 3007);

    // The sponsor cannot trade for a player, even as the only signer.
    let sponsor = game.sponsor.insecure_clone();
    let wrong = accounts::Sell {
        wallet: key(&sponsor),
        ..good()
    };
    assert_eq!(
        game.send(ix(wrong, order(2)), &[&sponsor]).unwrap_err(),
        CONSTRAINT_SEEDS
    );
    let mut unsigned = ix(good(), order(2));
    unsigned.accounts[0].is_signer = false;
    assert_eq!(game.send(unsigned, &[]).unwrap_err(), 3010);

    // A position address that belongs to another player cannot be created by a buy.
    let wrong = accounts::Buy {
        position: position(other_market, b_player),
        ..game.buy_accounts(1, 2, &a)
    };
    let buy = instruction::Buy {
        amount: 1,
        max_debit: u64::MAX,
        expires_at,
        sequence: 2,
    };
    assert_eq!(
        game.send(ix(wrong, buy), &[&a]).unwrap_err(),
        CONSTRAINT_SEEDS
    );
    game.check_books(&[&a, &b]);
    game.send(ix(good(), order(2)), &[&a]).unwrap();
    game.check_books(&[&a, &b]);
}

#[test]
fn account_sizes_are_part_of_the_abi() {
    let mut game = Game::new();
    let a = game.player(1);
    game.buy(1, &a, 1, u64::MAX, 1).unwrap();
    let the_player = player(1, &a);
    for (name, address, size) in [
        ("config", config(), 169),
        ("season", season(1), 83),
        ("market", market(1, 1), 106),
        ("player", the_player, 129),
        (
            "enrollment",
            pda(&[b"enrollment-v1", season(1).as_ref(), &[1; 32]]),
            105,
        ),
        ("position", position(market(1, 1), the_player), 97),
    ] {
        let account = game.svm.get_account(&addr(address)).unwrap();
        assert_eq!(account.data.len(), size, "{name}");
        println!("{name}: {size} bytes, {} lamports rent", account.lamports);
    }
}
