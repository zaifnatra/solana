//! Runs the built v2 badge program in an in-process LiteSVM simulator.
//! Build first with `anchor build` in `scout/`; no validator or network is used.

use anchor_lang::{
    prelude::Pubkey, AccountDeserialize, AnchorDeserialize, Discriminator, InstructionData,
    ToAccountMetas,
};
use litesvm::{types::TransactionMetadata, LiteSVM};
use scout_game::{accounts, error::GameError, instruction, state::*, BadgeMinted};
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
    pda(&[b"config-v2"])
}
fn season(id: u64) -> Pubkey {
    pda(&[b"season-v2", &id.to_le_bytes()])
}
fn startup(id: u8) -> Pubkey {
    pda(&[b"startup-v2", &[id; 32]])
}
fn player(season_id: u64, wallet: &Keypair) -> Pubkey {
    pda(&[
        b"player-v2",
        season(season_id).as_ref(),
        key(wallet).as_ref(),
    ])
}
fn enrollment(season_id: u64, id: u8) -> Pubkey {
    pda(&[b"enrollment-v2", season(season_id).as_ref(), &[id; 32]])
}
fn badge(startup_id: u8, wallet: &Keypair) -> Pubkey {
    pda(&[
        b"badge-v2",
        startup(startup_id).as_ref(),
        key(wallet).as_ref(),
    ])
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
    extra_approver: Keypair,
}

impl Game {
    /// Loads the compiled program without initializing Config.
    fn bare() -> Self {
        let mut svm = LiteSVM::new();
        let [sponsor, upgrade, admin, approver, enroller, extra_approver] =
            [(); 6].map(|_| Keypair::new());
        for who in [&sponsor, &upgrade] {
            svm.airdrop(&who.pubkey(), 100_000_000_000).unwrap();
        }
        let elf = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../target/deploy/scout_game.so"
        ))
        .expect("run `anchor build` in scout/ first");
        let program_data = Pubkey::find_program_address(&[scout_game::ID.as_ref()], &LOADER).0;
        let mut data = vec![3, 0, 0, 0];
        data.extend(0u64.to_le_bytes());
        data.push(1);
        data.extend(upgrade.pubkey().to_bytes());
        data.extend(elf);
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
            extra_approver,
        };
        game.set_time(START);
        game
    }

    /// Initializes Config, creates seasons 1 and 2 (each with limit 2), and
    /// registers and opens startups 1, 2, 3, and 4.
    fn new() -> Self {
        let mut game = Self::bare();
        let upgrade = game.upgrade.insecure_clone();
        game.initialize(&upgrade, GENESIS).unwrap();
        for id in [1, 2] {
            game.create_season(id, 2).unwrap();
        }
        let approver = game.approver.insecure_clone();
        for s in [1, 2, 3, 4] {
            game.register_startup(&approver, s).unwrap();
            game.set_startup(&approver, s, true).unwrap();
        }
        game
    }

    fn set_time(&mut self, now: i64) {
        let mut clock: Clock = self.svm.get_sysvar();
        clock.unix_timestamp = now;
        clock.slot += 1;
        self.svm.set_sysvar(&clock);
    }

    fn send(&mut self, ix: Instruction, signers: &[&Keypair]) -> Result<TransactionMetadata, u32> {
        self.send_many(&[ix], signers)
    }

    fn send_many(
        &mut self,
        ixs: &[Instruction],
        signers: &[&Keypair],
    ) -> Result<TransactionMetadata, u32> {
        self.svm.expire_blockhash();
        let sponsor = self.sponsor.insecure_clone();
        let mut all = vec![&sponsor];
        all.extend(signers.iter().filter(|s| s.pubkey() != sponsor.pubkey()));
        let message = Message::new(ixs, Some(&sponsor.pubkey()));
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
                extra_approver: key(&self.extra_approver),
            },
        );
        self.send(ix, &[signer])
    }

    fn create_season(
        &mut self,
        season_id: u64,
        free_badge_limit: u64,
    ) -> Result<TransactionMetadata, u32> {
        let admin = self.admin.insecure_clone();
        self.create_season_as(&admin, season_id, START, START + 86_400, free_badge_limit)
    }

    fn create_season_as(
        &mut self,
        admin: &Keypair,
        season_id: u64,
        starts_at: i64,
        ends_at: i64,
        free_badge_limit: u64,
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
                starts_at,
                ends_at,
                free_badge_limit,
            },
        );
        self.send(ix, &[admin])
    }

    fn set_pauses(
        &mut self,
        admin: &Keypair,
        season_id: u64,
        enrollment_paused: bool,
        backing_paused: bool,
    ) -> Result<TransactionMetadata, u32> {
        let ix = ix(
            accounts::AdminSeason {
                admin: key(admin),
                config: config(),
                season: season(season_id),
            },
            instruction::SetSeasonPauses {
                enrollment_paused,
                backing_paused,
            },
        );
        self.send(ix, &[admin])
    }

    fn set_extra_badges(
        &mut self,
        admin: &Keypair,
        season_id: u64,
        extra_badges_enabled: bool,
    ) -> Result<TransactionMetadata, u32> {
        let ix = ix(
            accounts::AdminSeason {
                admin: key(admin),
                config: config(),
                season: season(season_id),
            },
            instruction::SetSeasonExtraBadges {
                extra_badges_enabled,
            },
        );
        self.send(ix, &[admin])
    }

    fn register_startup(
        &mut self,
        approver: &Keypair,
        startup_id: u8,
    ) -> Result<TransactionMetadata, u32> {
        let ix = ix(
            accounts::RegisterStartup {
                payer: key(&self.sponsor),
                approver: key(approver),
                config: config(),
                startup: startup(startup_id),
                system_program: SYSTEM,
            },
            instruction::RegisterStartup {
                startup_id: [startup_id; 32],
            },
        );
        self.send(ix, &[approver])
    }

    fn set_startup(
        &mut self,
        approver: &Keypair,
        startup_id: u8,
        backing_enabled: bool,
    ) -> Result<TransactionMetadata, u32> {
        let ix = ix(
            accounts::ApproverStartup {
                approver: key(approver),
                config: config(),
                startup: startup(startup_id),
            },
            instruction::SetStartup { backing_enabled },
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
                enrollment: enrollment(season_id, id),
                system_program: SYSTEM,
            },
            instruction::Enroll {
                enrollment_id: [id; 32],
            },
        );
        self.send(ix, &[wallet, enroller])
    }

    fn back_ix(&self, season_id: u64, wallet: &Keypair, startup_id: u8) -> Instruction {
        ix(
            accounts::Back {
                payer: key(&self.sponsor),
                wallet: key(wallet),
                season: season(season_id),
                startup: startup(startup_id),
                player: player(season_id, wallet),
                badge: badge(startup_id, wallet),
                system_program: SYSTEM,
            },
            instruction::Back {},
        )
    }

    fn back(
        &mut self,
        season_id: u64,
        wallet: &Keypair,
        startup_id: u8,
    ) -> Result<TransactionMetadata, u32> {
        let ix = self.back_ix(season_id, wallet, startup_id);
        self.send(ix, &[wallet])
    }

    fn back_extra_as(
        &mut self,
        extra_approver: &Keypair,
        season_id: u64,
        wallet: &Keypair,
        startup_id: u8,
    ) -> Result<TransactionMetadata, u32> {
        let ix = ix(
            accounts::BackExtra {
                payer: key(&self.sponsor),
                wallet: key(wallet),
                extra_approver: key(extra_approver),
                config: config(),
                season: season(season_id),
                startup: startup(startup_id),
                player: player(season_id, wallet),
                badge: badge(startup_id, wallet),
                system_program: SYSTEM,
            },
            instruction::BackExtra {},
        );
        self.send(ix, &[wallet, extra_approver])
    }

    fn back_extra(
        &mut self,
        season_id: u64,
        wallet: &Keypair,
        startup_id: u8,
    ) -> Result<TransactionMetadata, u32> {
        let extra_approver = self.extra_approver.insecure_clone();
        self.back_extra_as(&extra_approver, season_id, wallet, startup_id)
    }

    fn fetch<T: AccountDeserialize>(&self, address: Pubkey) -> T {
        let account = self
            .svm
            .get_account(&addr(address))
            .expect("account should exist");
        T::try_deserialize(&mut account.data.as_slice()).unwrap()
    }

    fn raw_account(&self, address: Pubkey) -> Option<Vec<u8>> {
        self.svm.get_account(&addr(address)).map(|a| a.data)
    }
}

fn code(err: GameError) -> u32 {
    anchor_lang::error::ERROR_CODE_OFFSET + err as u32
}

fn decode_badge_events(meta: &TransactionMetadata) -> Vec<BadgeMinted> {
    meta.logs
        .iter()
        .filter_map(|line| line.strip_prefix("Program data: "))
        .filter_map(decode_base64)
        .filter(|bytes| bytes.starts_with(BadgeMinted::DISCRIMINATOR))
        .map(|bytes| BadgeMinted::try_from_slice(&bytes[8..]).unwrap())
        .collect()
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::new();
    let mut buf = 0u32;
    let mut bits = 0u8;
    for byte in input.bytes() {
        if byte == b'=' {
            break;
        }
        let val = TABLE.iter().position(|&c| c == byte)? as u32;
        buf = (buf << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    Some(out)
}

#[test]
fn initialize_authority_cluster_and_roles() {
    let mut game = Game::bare();
    let stranger = Keypair::new();
    game.svm
        .airdrop(&stranger.pubkey(), 10_000_000_000)
        .unwrap();
    let upgrade = game.upgrade.insecure_clone();

    // Non-upgrade-authority rejected.
    assert_eq!(
        game.initialize(&stranger, GENESIS).unwrap_err(),
        code(GameError::Unauthorized)
    );
    // Mainnet and zero genesis hash rejected.
    assert_eq!(
        game.initialize(&upgrade, scout_game::MAINNET_GENESIS.to_bytes())
            .unwrap_err(),
        code(GameError::InvalidCluster)
    );
    assert_eq!(
        game.initialize(&upgrade, [0; 32]).unwrap_err(),
        code(GameError::InvalidCluster)
    );

    // Duplicate roles rejected.
    let bad_init = ix(
        accounts::InitializeConfig {
            upgrade_authority: key(&upgrade),
            config: config(),
            program: scout_game::ID,
            program_data: Pubkey::find_program_address(&[scout_game::ID.as_ref()], &LOADER).0,
            system_program: SYSTEM,
        },
        instruction::InitializeConfig {
            genesis_hash: GENESIS,
            admin: key(&game.admin),
            approver: key(&game.approver),
            enroller: key(&game.enroller),
            extra_approver: key(&game.approver),
        },
    );
    assert_eq!(
        game.send(bad_init, &[&upgrade]).unwrap_err(),
        code(GameError::InvalidRoles)
    );

    // Valid initialization succeeds.
    game.initialize(&upgrade, GENESIS).unwrap();
    let cfg: Config = game.fetch(config());
    assert_eq!(cfg.genesis_hash, GENESIS);
    assert_eq!(cfg.admin, key(&game.admin));
    assert_eq!(cfg.extra_approver, key(&game.extra_approver));

    // Role rotation and two-step admin handover.
    let admin = game.admin.insecure_clone();
    let next_admin = Keypair::new();
    let next_extra = Keypair::new();
    let set_roles_ix = ix(
        accounts::AdminConfig {
            admin: key(&admin),
            config: config(),
        },
        instruction::SetRoles {
            approver: key(&game.approver),
            enroller: key(&game.enroller),
            extra_approver: key(&next_extra),
        },
    );
    game.send(set_roles_ix, &[&admin]).unwrap();
    assert_eq!(
        game.fetch::<Config>(config()).extra_approver,
        key(&next_extra)
    );

    let propose_ix = ix(
        accounts::AdminConfig {
            admin: key(&admin),
            config: config(),
        },
        instruction::ProposeAdmin {
            next: key(&next_admin),
        },
    );
    game.send(propose_ix, &[&admin]).unwrap();

    // Wrong pending admin cannot accept.
    let bad_accept = ix(
        accounts::AcceptAdmin {
            pending_admin: key(&stranger),
            config: config(),
        },
        instruction::AcceptAdmin {},
    );
    assert_eq!(
        game.send(bad_accept, &[&stranger]).unwrap_err(),
        code(GameError::Unauthorized)
    );

    let accept_ix = ix(
        accounts::AcceptAdmin {
            pending_admin: key(&next_admin),
            config: config(),
        },
        instruction::AcceptAdmin {},
    );
    game.send(accept_ix, &[&next_admin]).unwrap();
    let cfg: Config = game.fetch(config());
    assert_eq!(cfg.admin, key(&next_admin));
    assert_eq!(cfg.pending_admin, Pubkey::default());
}

#[test]
fn free_limit_duplicates_and_cross_season_rules() {
    let mut game = Game::new();
    let alice = Keypair::new();
    let bob = Keypair::new();
    let stranger = Keypair::new();

    // Wrong enroller rejected.
    assert_eq!(
        game.enroll_as(&stranger, 1, &alice, 1).unwrap_err(),
        code(GameError::Unauthorized)
    );

    // Zero enrollment_id rejected.
    assert_eq!(
        game.enroll(1, &alice, 0).unwrap_err(),
        code(GameError::InvalidIdentifier)
    );

    game.enroll(1, &alice, 1).unwrap();
    // Duplicate wallet enrollment fails (SystemProgram AccountAlreadyInUse = 0).
    assert_eq!(game.enroll(1, &alice, 2).unwrap_err(), 0);
    // Duplicate enrollment_id for another wallet fails.
    assert_eq!(game.enroll(1, &bob, 1).unwrap_err(), 0);
    game.enroll(1, &bob, 2).unwrap();

    // Alice uses both free badges in season 1.
    let meta1 = game.back(1, &alice, 1).unwrap();
    let events1 = decode_badge_events(&meta1);
    assert_eq!(events1.len(), 1);
    assert_eq!(events1[0].number, 1);
    assert_eq!(events1[0].kind, BadgeKind::Free);
    assert_eq!(events1[0].free_badges_used, 1);
    assert_eq!(events1[0].timestamp, START);

    // Duplicate badge for same startup in same season fails and leaves state intact.
    let badge_before = game.raw_account(badge(1, &alice)).unwrap();
    assert_eq!(game.back(1, &alice, 1).unwrap_err(), 0);
    assert_eq!(game.raw_account(badge(1, &alice)).unwrap(), badge_before);
    assert_eq!(game.fetch::<Startup>(startup(1)).badge_count, 1);

    // Second free badge succeeds.
    game.back(1, &alice, 2).unwrap();
    assert_eq!(game.fetch::<Player>(player(1, &alice)).free_badges_used, 2);

    // Third free badge in season 1 fails with FreeBadgeLimitReached.
    assert_eq!(
        game.back(1, &alice, 3).unwrap_err(),
        code(GameError::FreeBadgeLimitReached)
    );
    assert!(game.raw_account(badge(3, &alice)).is_none());

    // Season 2 gives Alice two fresh free badges, but she still cannot re-back startup 1.
    game.enroll(2, &alice, 1).unwrap();
    assert_eq!(game.back(2, &alice, 1).unwrap_err(), 0);
    game.back(2, &alice, 3).unwrap();
    assert_eq!(game.fetch::<Player>(player(2, &alice)).free_badges_used, 1);
    assert_eq!(game.fetch::<Badge>(badge(3, &alice)).season_id, 2);
}

#[test]
fn simultaneous_backing_produces_contiguous_numbers() {
    let mut game = Game::new();
    let alice = Keypair::new();
    let bob = Keypair::new();
    game.enroll(1, &alice, 1).unwrap();
    game.enroll(1, &bob, 2).unwrap();

    // Both instructions in the same transaction / slot.
    let ix_a = game.back_ix(1, &alice, 1);
    let ix_b = game.back_ix(1, &bob, 1);
    game.send_many(&[ix_a, ix_b], &[&alice, &bob]).unwrap();

    let b_a: Badge = game.fetch(badge(1, &alice));
    let b_b: Badge = game.fetch(badge(1, &bob));
    assert_eq!(b_a.number, 1);
    assert_eq!(b_b.number, 2);
    assert_eq!(b_a.backed_slot, b_b.backed_slot);
    assert_eq!(b_a.backed_at, b_b.backed_at);
    let st: Startup = game.fetch(startup(1));
    assert_eq!(st.badge_count, 2);
    assert_eq!(st.free_badges, 2);
    assert_eq!(st.extra_badges, 0);
}

#[test]
fn extra_badges_require_switch_exhausted_free_and_approver_signature() {
    let mut game = Game::new();
    let alice = Keypair::new();
    let stranger = Keypair::new();
    let admin = game.admin.insecure_clone();
    game.enroll(1, &alice, 1).unwrap();

    // Extra badges start switched off.
    assert!(!game.fetch::<Season>(season(1)).extra_badges_enabled);
    assert_eq!(
        game.back_extra(1, &alice, 3).unwrap_err(),
        code(GameError::ExtraBadgesDisabled)
    );

    // Non-admin cannot toggle extra badges.
    assert_eq!(
        game.set_extra_badges(&stranger, 1, true).unwrap_err(),
        code(GameError::Unauthorized)
    );

    // Even when enabled, extra badges cannot be used while free badges remain.
    game.set_extra_badges(&admin, 1, true).unwrap();
    assert_eq!(
        game.back_extra(1, &alice, 3).unwrap_err(),
        code(GameError::FreeBadgesRemaining)
    );

    // Use both free badges.
    game.back(1, &alice, 1).unwrap();
    game.back(1, &alice, 2).unwrap();

    // Wrong extra_approver rejected.
    assert_eq!(
        game.back_extra_as(&stranger, 1, &alice, 3).unwrap_err(),
        code(GameError::Unauthorized)
    );

    // Duplicate startup via back_extra rejected.
    assert_eq!(game.back_extra(1, &alice, 1).unwrap_err(), 0);

    // Valid extra badge succeeds.
    let meta = game.back_extra(1, &alice, 3).unwrap();
    let events = decode_badge_events(&meta);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, BadgeKind::Bought);
    assert_eq!(events[0].number, 1);
    assert_eq!(events[0].extra_badges_used, 1);

    let b: Badge = game.fetch(badge(3, &alice));
    assert_eq!(b.kind, BadgeKind::Bought);
    assert_eq!(b.number, 1);
    let st: Startup = game.fetch(startup(3));
    assert_eq!(st.badge_count, 1);
    assert_eq!(st.free_badges, 0);
    assert_eq!(st.extra_badges, 1);

    // Turning switch back off blocks further extra badges without changing existing ones.
    game.set_extra_badges(&admin, 1, false).unwrap();
    assert_eq!(
        game.back_extra(1, &alice, 4).unwrap_err(),
        code(GameError::ExtraBadgesDisabled)
    );
    assert_eq!(game.fetch::<Badge>(badge(3, &alice)), b);
}

#[test]
fn pauses_closed_startup_and_season_boundaries() {
    let mut game = Game::new();
    let admin = game.admin.insecure_clone();
    let approver = game.approver.insecure_clone();
    let alice = Keypair::new();
    let bob = Keypair::new();

    // Invalid season creation cases.
    assert_eq!(
        game.create_season_as(&admin, 0, START, START + 100, 2)
            .unwrap_err(),
        code(GameError::InvalidSeason)
    );
    assert_eq!(
        game.create_season_as(&admin, 3, START, START + 100, 0)
            .unwrap_err(),
        code(GameError::InvalidSeason)
    );
    for limit in [1, 3] {
        assert_eq!(
            game.create_season_as(&admin, 3, START, START + 100, limit)
                .unwrap_err(),
            code(GameError::InvalidSeason)
        );
    }
    assert_eq!(
        game.create_season_as(&admin, 3, START + 100, START + 100, 2)
            .unwrap_err(),
        code(GameError::InvalidSeason)
    );

    // Future season: [START + 100, START + 200)
    game.create_season_as(&admin, 3, START + 100, START + 200, 2)
        .unwrap();
    assert_eq!(
        game.enroll(3, &alice, 1).unwrap_err(),
        code(GameError::SeasonNotActive)
    );
    game.set_time(START + 100);
    game.enroll(3, &alice, 1).unwrap();
    game.back(3, &alice, 1).unwrap();

    // Pauses block new enrollment and backing, leaving existing badge untouched.
    let badge_before = game.raw_account(badge(1, &alice)).unwrap();
    game.set_pauses(&admin, 3, true, true).unwrap();
    assert_eq!(
        game.enroll(3, &bob, 2).unwrap_err(),
        code(GameError::EnrollmentPaused)
    );
    assert_eq!(
        game.back(3, &alice, 2).unwrap_err(),
        code(GameError::BackingPaused)
    );
    assert_eq!(game.raw_account(badge(1, &alice)).unwrap(), badge_before);

    // Unpause, close startup 2, verify StartupNotOpen.
    game.set_pauses(&admin, 3, false, false).unwrap();
    game.set_startup(&approver, 2, false).unwrap();
    assert_eq!(
        game.back(3, &alice, 2).unwrap_err(),
        code(GameError::StartupNotOpen)
    );

    // Exact end of season is inactive; 1 second before end is active.
    game.set_startup(&approver, 2, true).unwrap();
    game.set_time(START + 199);
    game.enroll(3, &bob, 2).unwrap();
    game.set_time(START + 200);
    assert_eq!(
        game.back(3, &bob, 2).unwrap_err(),
        code(GameError::SeasonNotActive)
    );
    assert_eq!(game.raw_account(badge(1, &alice)).unwrap(), badge_before);
}

#[test]
fn wrong_accounts_and_missing_enrollment_fail() {
    let mut game = Game::new();
    let alice = Keypair::new();
    let bob = Keypair::new();
    game.enroll(1, &alice, 1).unwrap();

    // Unenrolled wallet cannot back.
    assert!(game.back(1, &bob, 1).is_err());

    // Passing season 2 with Alice's season-1 player PDA fails.
    let mismatched_season_ix = ix(
        accounts::Back {
            payer: key(&game.sponsor),
            wallet: key(&alice),
            season: season(2),
            startup: startup(1),
            player: player(1, &alice),
            badge: badge(1, &alice),
            system_program: SYSTEM,
        },
        instruction::Back {},
    );
    assert!(game.send(mismatched_season_ix, &[&alice]).is_err());

    // Passing badge PDA derived for startup 2 while backing startup 1 fails.
    let mismatched_badge_ix = ix(
        accounts::Back {
            payer: key(&game.sponsor),
            wallet: key(&alice),
            season: season(1),
            startup: startup(1),
            player: player(1, &alice),
            badge: badge(2, &alice),
            system_program: SYSTEM,
        },
        instruction::Back {},
    );
    assert!(game.send(mismatched_badge_ix, &[&alice]).is_err());

    // Account sizes match README specification.
    game.back(1, &alice, 1).unwrap();
    assert_eq!(game.raw_account(config()).unwrap().len(), 201);
    assert_eq!(game.raw_account(season(1)).unwrap().len(), 68);
    assert_eq!(game.raw_account(startup(1)).unwrap().len(), 74);
    assert_eq!(game.raw_account(player(1, &alice)).unwrap().len(), 129);
    assert_eq!(game.raw_account(enrollment(1, 1)).unwrap().len(), 105);
    assert_eq!(game.raw_account(badge(1, &alice)).unwrap().len(), 106);
}
