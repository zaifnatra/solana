// Real local-validator acceptance suite for the standalone scout_game program.
// Exercises two players, signup, replay, two startups, capped buys, partial and
// full sells, invalid accounts, expiry, supply, fee sink, and deterministic snapshots.
import assert from 'node:assert/strict';
import { Keypair, PublicKey } from '@solana/web3.js';
import { INITIAL_GRANT, quoteBuy, quoteSell } from './curve.js';
import { enrollmentPda, marketPda, playerPda, positionPda, seasonPda } from './pda.js';
import { canonicalizeSnapshot, validateSnapshot } from './snapshot.js';

// Mainnet-beta genesis hash (must be refused by initialize_config).
const MAINNET_GENESIS_HASH = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';

export async function runAcceptance(client) {
    const checks = {};
    const metrics = {
        transactions: [],
    };
    const record = (res) => {
        metrics.transactions.push({
            action: res.action,
            ok: res.ok,
            cu: res.cu ?? 0,
            error: res.error ?? null,
        });
        return res;
    };

    // Verify local cluster genesis BEFORE any airdrop or transaction.
    const genesis = await client.genesisHashBytes();
    const mainnetBytes = Array.from(new PublicKey(MAINNET_GENESIS_HASH).toBytes());

    assert.equal(await client.programDeployed(), true, 'scout_game program is not deployed');
    checks.programDeployed = true;

    // Fund isolated fee payer, upgrade authority, and stranger (so unauthorized
    // initialize_config reaches Anchor's authority constraint rather than rent failure).
    // Players (alice, bob) remain at 0 SOL.
    await client.fund(client.payer.publicKey, 10);
    await client.fund(client.upgradeAuthority.publicKey, 5);

    const alice = Keypair.generate();
    const bob = Keypair.generate();
    const stranger = Keypair.generate();
    await client.fund(stranger.publicKey, 5);

    // 1. Cluster & authority guards on initialize_config
    const mainnetInit = record(
        await client.initializeConfig({ genesisHash: mainnetBytes }),
    );
    assert.equal(mainnetInit.ok, false, 'Mainnet genesis hash must be refused');
    assert.equal(mainnetInit.error, 'InvalidCluster');
    checks.rejectsMainnetGenesis = true;

    const strangerInit = record(
        await client.initializeConfig({ genesisHash: genesis.bytes, signer: stranger }),
    );
    assert.equal(strangerInit.ok, false, 'Stranger must not initialize config');
    assert.equal(strangerInit.error, 'Unauthorized', `Expected Unauthorized, got ${strangerInit.error}`);
    checks.rejectsUnauthorizedInit = true;

    const initOk = record(await client.initializeConfig({ genesisHash: genesis.bytes }));
    assert.equal(initOk.ok, true, `initializeConfig failed: ${initOk.error}`);
    assert.ok(
        initOk.events.some((e) => e.name === 'ConfigChanged' || e.name === 'configChanged'),
        'Expected ConfigChanged event',
    );
    checks.configInitialized = true;

    // Verify stored genesis hash matches validator getGenesisHash
    const configAcc = await client.fetchConfig();
    assert.deepEqual(Array.from(configAcc.genesisHash), genesis.bytes);
    checks.genesisHashVerified = true;

    // 2. Season creation & authority
    const now = await client.chainTime();
    const seasonId = 1n;
    const otherSeasonId = 2n;

    const strangerSeason = record(
        await client.createSeason({
            seasonId,
            startsAt: now - 60,
            endsAt: now + 3600,
            signer: stranger,
        }),
    );
    assert.equal(strangerSeason.ok, false);
    assert.equal(strangerSeason.error, 'Unauthorized');
    checks.rejectsUnauthorizedSeason = true;

    const badWindow = record(
        await client.createSeason({
            seasonId,
            startsAt: now + 3600,
            endsAt: now + 60,
        }),
    );
    assert.equal(badWindow.ok, false);
    assert.equal(badWindow.error, 'InvalidSeason');
    checks.rejectsInvalidSeasonWindow = true;

    const seasonOk = record(
        await client.createSeason({
            seasonId,
            startsAt: now - 60,
            endsAt: now + 3600,
        }),
    );
    assert.equal(seasonOk.ok, true, `createSeason failed: ${seasonOk.error}`);
    checks.seasonCreated = true;

    // Create a second season for cross-season invalid-account checks
    const season2Ok = record(
        await client.createSeason({
            seasonId: otherSeasonId,
            startsAt: now - 60,
            endsAt: now + 3600,
        }),
    );
    assert.equal(season2Ok.ok, true, `createSeason(2) failed: ${season2Ok.error}`);

    // 3. Two startups registered by authorized approver
    const startupA = 'startup-alpha-v1';
    const startupB = 'startup-beta-v1';

    const strangerMarket = record(
        await client.registerMarket({
            seasonId,
            startupId: startupA,
            maxSupply: 20,
            signer: stranger,
        }),
    );
    assert.equal(strangerMarket.ok, false);
    assert.equal(strangerMarket.error, 'Unauthorized');
    checks.rejectsUnauthorizedMarketRegister = true;

    const regA = record(
        await client.registerMarket({ seasonId, startupId: startupA, maxSupply: 20 }),
    );
    assert.equal(regA.ok, true, `registerMarket(A) failed: ${regA.error}`);

    const regB = record(
        await client.registerMarket({ seasonId, startupId: startupB, maxSupply: 50 }),
    );
    assert.equal(regB.ok, true, `registerMarket(B) failed: ${regB.error}`);
    checks.twoStartupsRegistered = true;

    // 4. Two players enroll (10,000 whole credits = 10,000,000,000 microcredits once) + replay protection
    const enrollBadSigner = record(
        await client.enroll({
            seasonId,
            walletKp: alice,
            enrollmentId: 'enroll-alice-bad',
            enrollerKp: stranger,
        }),
    );
    assert.equal(enrollBadSigner.ok, false);
    assert.equal(enrollBadSigner.error, 'Unauthorized');
    checks.rejectsUnauthorizedEnroll = true;

    const enrollAlice = record(
        await client.enroll({
            seasonId,
            walletKp: alice,
            enrollmentId: 'enroll-alice-1',
        }),
    );
    assert.equal(enrollAlice.ok, true, `enroll(alice) failed: ${enrollAlice.error}`);
    assert.ok(
        enrollAlice.events.some((e) => e.name === 'PlayerEnrolled' || e.name === 'playerEnrolled'),
        'Expected PlayerEnrolled event',
    );

    // Replay: same wallet cannot enroll again with a new enrollment_id (SystemProgram AccountAlreadyInUse = Custom(0))
    const replayWallet = record(
        await client.enroll({
            seasonId,
            walletKp: alice,
            enrollmentId: 'enroll-alice-2',
        }),
    );
    assert.equal(replayWallet.ok, false, 'Duplicate wallet enrollment must fail');
    assert.equal(replayWallet.error, 'Custom(0)', `Expected Custom(0), got ${replayWallet.error}`);
    checks.rejectsDuplicateWalletEnroll = true;

    // Replay: different wallet cannot reuse alice's enrollment_id (SystemProgram AccountAlreadyInUse = Custom(0))
    const replayEnrollmentId = record(
        await client.enroll({
            seasonId,
            walletKp: bob,
            enrollmentId: 'enroll-alice-1',
        }),
    );
    assert.equal(replayEnrollmentId.ok, false, 'Reused enrollment_id must fail');
    assert.equal(replayEnrollmentId.error, 'Custom(0)', `Expected Custom(0), got ${replayEnrollmentId.error}`);
    checks.rejectsReusedEnrollmentId = true;

    const enrollBob = record(
        await client.enroll({
            seasonId,
            walletKp: bob,
            enrollmentId: 'enroll-bob-1',
        }),
    );
    assert.equal(enrollBob.ok, true, `enroll(bob) failed: ${enrollBob.error}`);
    checks.twoPlayersEnrolled = true;

    // Helper to watch all core season accounts for byte-for-byte immutability on rejected tx
    const season1Pk = seasonPda(client.programId, seasonId);
    const season2Pk = seasonPda(client.programId, otherSeasonId);
    const marketAPk = marketPda(client.programId, season1Pk, startupA);
    const marketBPk = marketPda(client.programId, season1Pk, startupB);
    const alicePlayerPk = playerPda(client.programId, season1Pk, alice.publicKey);
    const bobPlayerPk = playerPda(client.programId, season1Pk, bob.publicKey);
    const watchedAccounts = [
        client.config,
        season1Pk,
        marketAPk,
        marketBPk,
        alicePlayerPk,
        bobPlayerPk,
        positionPda(client.programId, marketAPk, alicePlayerPk),
        positionPda(client.programId, marketAPk, bobPlayerPk),
        positionPda(client.programId, marketBPk, alicePlayerPk),
        positionPda(client.programId, marketBPk, bobPlayerPk),
        enrollmentPda(client.programId, season1Pk, 'enroll-alice-1'),
        enrollmentPda(client.programId, season1Pk, 'enroll-bob-1'),
    ];

    async function assertRejectedUnchanged(name, fn, expectedError) {
        const before = await client.captureRawAccounts(watchedAccounts);
        const res = record(await fn());
        assert.equal(res.ok, false, `${name}: unexpectedly succeeded`);
        if (expectedError) {
            assert.equal(res.error, expectedError, `${name}: expected ${expectedError}, got ${res.error}`);
        }
        const after = await client.captureRawAccounts(watchedAccounts);
        assert.deepEqual(after, before, `${name}: rejected transaction mutated on-chain state`);
        checks[name] = true;
    }

    async function assertSnapshotClean(label) {
        const snap = await client.snapshotSeason({
            seasonId,
            startupIds: [startupA, startupB],
            playerWallets: [alice.publicKey, bob.publicKey],
        });
        assert.equal(
            snap.conservation.ok,
            true,
            `${label} conservation failed: ${snap.conservation.errors.join('; ')}`,
        );
        return snap;
    }

    const snapAfterEnroll = await assertSnapshotClean('afterEnroll');
    assert.equal(snapAfterEnroll.season.totalGrants, (INITIAL_GRANT * 2n).toString());
    assert.equal(snapAfterEnroll.season.feeSink, '0');
    checks.initialConservation = true;

    // 5. Unopened market blocks buys, then approver opens both startups
    const freshExpiry = async () => (await client.chainTime()) + 30;
    const vecBuy1 = quoteBuy(0n, 1n);

    await assertRejectedUnchanged(
        'rejectsUnopenedMarketBuy',
        async () =>
            client.buy({
                seasonId,
                walletKp: alice,
                startupId: startupA,
                amount: 1,
                maxDebit: vecBuy1.total,
                expiresAt: await freshExpiry(),
                sequence: 1,
            }),
        'MarketNotOpen',
    );

    assert.equal(
        record(await client.setMarket({ seasonId, startupId: startupA, buysEnabled: true, maxSupply: 20 })).ok,
        true,
    );
    assert.equal(
        record(await client.setMarket({ seasonId, startupId: startupB, buysEnabled: true, maxSupply: 50 })).ok,
        true,
    );
    checks.marketsOpened = true;

    // 6. Golden vector: buy 1 at supply 0 (debit 525,000), sell 1 back (receipt 475,000), fee sink = 50,000
    const buy1 = record(
        await client.buy({
            seasonId,
            walletKp: alice,
            startupId: startupA,
            amount: 1,
            maxDebit: vecBuy1.total, // exact limit equality must pass
            expiresAt: await freshExpiry(),
            sequence: 1,
        }),
    );
    assert.equal(buy1.ok, true, `golden buy1 failed: ${buy1.error}`);
    assert.ok(
        buy1.events.some((e) => e.name === 'TradeExecuted' || e.name === 'tradeExecuted'),
        'Expected TradeExecuted event on buy',
    );

    const vecSell1 = quoteSell(1n, 1n);
    const sell1 = record(
        await client.sell({
            seasonId,
            walletKp: alice,
            startupId: startupA,
            amount: 1,
            minReceipt: vecSell1.net, // exact limit equality must pass
            expiresAt: await freshExpiry(),
            sequence: 2,
        }),
    );
    assert.equal(sell1.ok, true, `golden sell1 failed: ${sell1.error}`);

    const snapAfterVector = await assertSnapshotClean('afterGoldenVector');
    const aliceRow = snapAfterVector.players.find((p) => p.signer === alice.publicKey.toBase58());
    assert.equal(aliceRow.balance, '9999950000');
    assert.equal(snapAfterVector.season.feeSink, '50000');
    checks.goldenVectorExact = true;

    // 7. Capped buys, competing order slippage, and two-startup activity
    const qA10 = quoteBuy(0n, 10n);
    assert.equal(
        record(
            await client.buy({
                seasonId,
                walletKp: alice,
                startupId: startupA,
                amount: 10,
                maxDebit: qA10.total,
                expiresAt: await freshExpiry(),
                sequence: 3,
            }),
        ).ok,
        true,
    );

    // Bob quotes 5 at supply 10, but Alice front-runs with 2 (supply -> 12)
    const staleBobQuote = quoteBuy(10n, 5n);
    const qA2 = quoteBuy(10n, 2n);
    assert.equal(
        record(
            await client.buy({
                seasonId,
                walletKp: alice,
                startupId: startupA,
                amount: 2,
                maxDebit: qA2.total,
                expiresAt: await freshExpiry(),
                sequence: 4,
            }),
        ).ok,
        true,
    );

    await assertRejectedUnchanged(
        'rejectsStaleBuyLimit',
        async () =>
            client.buy({
                seasonId,
                walletKp: bob,
                startupId: startupA,
                amount: 5,
                maxDebit: staleBobQuote.total,
                expiresAt: await freshExpiry(),
                sequence: 1,
            }),
        'PriceLimitExceeded',
    );

    // Bob re-quotes at supply 12 and buys 5 (supply -> 17)
    const freshBobQuote = quoteBuy(12n, 5n);
    assert.equal(
        record(
            await client.buy({
                seasonId,
                walletKp: bob,
                startupId: startupA,
                amount: 5,
                maxDebit: freshBobQuote.total,
                expiresAt: await freshExpiry(),
                sequence: 1,
            }),
        ).ok,
        true,
    );

    // Supply cap check on startup A (maxSupply = 20, current = 17): buy 4 must fail, buy 3 must pass
    const qOverCap = quoteBuy(17n, 4n);
    await assertRejectedUnchanged(
        'rejectsBuyAboveSupplyCap',
        async () =>
            client.buy({
                seasonId,
                walletKp: bob,
                startupId: startupA,
                amount: 4,
                maxDebit: qOverCap.total,
                expiresAt: await freshExpiry(),
                sequence: 2,
            }),
        'SupplyLimitExceeded',
    );

    const qAtCap = quoteBuy(17n, 3n);
    assert.equal(
        record(
            await client.buy({
                seasonId,
                walletKp: bob,
                startupId: startupA,
                amount: 3,
                maxDebit: qAtCap.total,
                expiresAt: await freshExpiry(),
                sequence: 2,
            }),
        ).ok,
        true,
    );
    checks.cappedBuysVerified = true;

    // Both players also buy startup B
    const qB8 = quoteBuy(0n, 8n);
    assert.equal(
        record(
            await client.buy({
                seasonId,
                walletKp: alice,
                startupId: startupB,
                amount: 8,
                maxDebit: qB8.total,
                expiresAt: await freshExpiry(),
                sequence: 5,
            }),
        ).ok,
        true,
    );
    const qB6 = quoteBuy(8n, 6n);
    assert.equal(
        record(
            await client.buy({
                seasonId,
                walletKp: bob,
                startupId: startupB,
                amount: 6,
                maxDebit: qB6.total,
                expiresAt: await freshExpiry(),
                sequence: 3,
            }),
        ).ok,
        true,
    );
    await assertSnapshotClean('afterTwoStartupBuys');

    // 8. Replay (stale/future sequence), expiry, zero, oversized, over-sell, 1-unit slippage
    const qB1 = quoteBuy(14n, 1n);
    await assertRejectedUnchanged(
        'rejectsStaleSequence',
        async () =>
            client.buy({
                seasonId,
                walletKp: alice,
                startupId: startupB,
                amount: 1,
                maxDebit: qB1.total,
                expiresAt: await freshExpiry(),
                sequence: 5, // already used; next is 6
            }),
        'StaleSequence',
    );

    await assertRejectedUnchanged(
        'rejectsFutureSequence',
        async () =>
            client.buy({
                seasonId,
                walletKp: alice,
                startupId: startupB,
                amount: 1,
                maxDebit: qB1.total,
                expiresAt: await freshExpiry(),
                sequence: 7, // skipped 6
            }),
        'StaleSequence',
    );

    await assertRejectedUnchanged(
        'rejectsExpiredOrder',
        async () =>
            client.buy({
                seasonId,
                walletKp: alice,
                startupId: startupB,
                amount: 1,
                maxDebit: qB1.total,
                expiresAt: (await client.chainTime()) - 5,
                sequence: 6,
            }),
        'OrderExpired',
    );

    await assertRejectedUnchanged(
        'rejectsExpiryTooFar',
        async () =>
            client.buy({
                seasonId,
                walletKp: alice,
                startupId: startupB,
                amount: 1,
                maxDebit: qB1.total,
                expiresAt: (await client.chainTime()) + 300,
                sequence: 6,
            }),
        'InvalidExpiry',
    );

    await assertRejectedUnchanged(
        'rejectsZeroQuantityBuy',
        async () =>
            client.buy({
                seasonId,
                walletKp: alice,
                startupId: startupB,
                amount: 0,
                maxDebit: 1_000_000n,
                expiresAt: await freshExpiry(),
                sequence: 6,
            }),
        'InvalidQuantity',
    );

    await assertRejectedUnchanged(
        'rejectsOversizedSingleBuy',
        async () =>
            client.buy({
                seasonId,
                walletKp: alice,
                startupId: startupB,
                amount: 10_001,
                maxDebit: INITIAL_GRANT,
                expiresAt: await freshExpiry(),
                sequence: 6,
            }),
        'InvalidQuantity',
    );

    await assertRejectedUnchanged(
        'rejectsOneUnitBuySlippage',
        async () =>
            client.buy({
                seasonId,
                walletKp: alice,
                startupId: startupB,
                amount: 1,
                maxDebit: qB1.total - 1n,
                expiresAt: await freshExpiry(),
                sequence: 6,
            }),
        'PriceLimitExceeded',
    );

    const qSellB1 = quoteSell(14n, 1n);
    await assertRejectedUnchanged(
        'rejectsOneUnitSellSlippage',
        async () =>
            client.sell({
                seasonId,
                walletKp: alice,
                startupId: startupB,
                amount: 1,
                minReceipt: qSellB1.net + 1n,
                expiresAt: await freshExpiry(),
                sequence: 6,
            }),
        'PriceLimitExceeded',
    );

    await assertRejectedUnchanged(
        'rejectsOverSell',
        async () =>
            client.sell({
                seasonId,
                walletKp: bob,
                startupId: startupB,
                amount: 7, // bob only holds 6
                minReceipt: 0n,
                expiresAt: await freshExpiry(),
                sequence: 4,
            }),
        'InsufficientUnits',
    );

    // 9. Invalid account substitutions (wrong position, wrong player, wrong season)
    await assertRejectedUnchanged(
        'rejectsWrongPositionMarket',
        async () =>
            client.sell({
                seasonId,
                walletKp: alice,
                startupId: startupB,
                amount: 1,
                minReceipt: 0n,
                expiresAt: await freshExpiry(),
                sequence: 6,
                accounts: {
                    position: positionPda(client.programId, marketAPk, alicePlayerPk),
                },
            }),
        'ConstraintSeeds',
    );

    await assertRejectedUnchanged(
        'rejectsWrongPlayerSigner',
        async () =>
            client.sell({
                seasonId,
                walletKp: alice,
                startupId: startupA,
                amount: 1,
                minReceipt: 0n,
                expiresAt: await freshExpiry(),
                sequence: 6,
                accounts: {
                    player: bobPlayerPk,
                    position: positionPda(client.programId, marketAPk, bobPlayerPk),
                },
            }),
        'ConstraintSeeds',
    );

    await assertRejectedUnchanged(
        'rejectsCrossSeasonSubstitution',
        async () =>
            client.sell({
                seasonId,
                walletKp: alice,
                startupId: startupA,
                amount: 1,
                minReceipt: 0n,
                expiresAt: await freshExpiry(),
                sequence: 6,
                accounts: {
                    season: season2Pk,
                },
            }),
        'ConstraintSeeds',
    );

    // 10. Pause buys & enrollment + close market + lower cap: buys & enroll blocked, partial & full sells MUST succeed
    assert.equal(
        record(await client.setSeasonPauses({ seasonId, enrollmentPaused: true, buysPaused: true })).ok,
        true,
    );
    const charlie = Keypair.generate();
    await assertRejectedUnchanged(
        'rejectsEnrollWhilePaused',
        async () =>
            client.enroll({
                seasonId,
                walletKp: charlie,
                enrollmentId: 'enroll-charlie-paused',
            }),
        'EnrollmentPaused',
    );
    await assertRejectedUnchanged(
        'rejectsBuyWhilePaused',
        async () =>
            client.buy({
                seasonId,
                walletKp: alice,
                startupId: startupB,
                amount: 1,
                maxDebit: qB1.total,
                expiresAt: await freshExpiry(),
                sequence: 6,
            }),
        'BuysPaused',
    );

    assert.equal(
        record(await client.setMarket({ seasonId, startupId: startupA, buysEnabled: false, maxSupply: 1 })).ok,
        true,
    );

    // Partial sell of startup A by alice (holds 12 -> sells 4 -> holds 8; supply 20 -> 16)
    const sA4 = quoteSell(20n, 4n);
    assert.equal(
        record(
            await client.sell({
                seasonId,
                walletKp: alice,
                startupId: startupA,
                amount: 4,
                minReceipt: sA4.net,
                expiresAt: await freshExpiry(),
                sequence: 6,
            }),
        ).ok,
        true,
    );
    await assertSnapshotClean('afterPartialSellWhilePaused');
    checks.partialSellWhilePaused = true;

    // Full exit of startup A by alice (8 units, supply 16 -> 8) and bob (8 units, supply 8 -> 0)
    const sA8a = quoteSell(16n, 8n);
    assert.equal(
        record(
            await client.sell({
                seasonId,
                walletKp: alice,
                startupId: startupA,
                amount: 8,
                minReceipt: sA8a.net,
                expiresAt: await freshExpiry(),
                sequence: 7,
            }),
        ).ok,
        true,
    );
    const sA8b = quoteSell(8n, 8n);
    assert.equal(
        record(
            await client.sell({
                seasonId,
                walletKp: bob,
                startupId: startupA,
                amount: 8,
                minReceipt: sA8b.net,
                expiresAt: await freshExpiry(),
                sequence: 4,
            }),
        ).ok,
        true,
    );

    // Full exit of startup B by alice (8 units, supply 14 -> 6) and bob (6 units, supply 6 -> 0)
    const sB8 = quoteSell(14n, 8n);
    assert.equal(
        record(
            await client.sell({
                seasonId,
                walletKp: alice,
                startupId: startupB,
                amount: 8,
                minReceipt: sB8.net,
                expiresAt: await freshExpiry(),
                sequence: 8,
            }),
        ).ok,
        true,
    );
    const sB6 = quoteSell(6n, 6n);
    assert.equal(
        record(
            await client.sell({
                seasonId,
                walletKp: bob,
                startupId: startupB,
                amount: 6,
                minReceipt: sB6.net,
                expiresAt: await freshExpiry(),
                sequence: 5,
            }),
        ).ok,
        true,
    );
    checks.fullExitWhilePausedAndClosed = true;

    // 11. Short-lived season 3: after season ends, buy fails (SeasonNotActive) while sell succeeds
    const shortSeasonId = 3n;
    const tShort = await client.chainTime();
    const shortEndsAt = tShort + 6;
    assert.equal(
        record(await client.createSeason({ seasonId: shortSeasonId, startsAt: tShort - 10, endsAt: shortEndsAt })).ok,
        true,
    );
    assert.equal(
        record(await client.registerMarket({ seasonId: shortSeasonId, startupId: 'startup-short-v1', maxSupply: 10 })).ok,
        true,
    );
    assert.equal(
        record(await client.setMarket({ seasonId: shortSeasonId, startupId: 'startup-short-v1', buysEnabled: true, maxSupply: 10 })).ok,
        true,
    );
    assert.equal(
        record(await client.enroll({ seasonId: shortSeasonId, walletKp: alice, enrollmentId: 'enroll-alice-s3' })).ok,
        true,
    );
    const qShortBuy = quoteBuy(0n, 2n);
    const shortBuyRes = record(
        await client.buy({
            seasonId: shortSeasonId,
            walletKp: alice,
            startupId: 'startup-short-v1',
            amount: 2,
            maxDebit: qShortBuy.total,
            expiresAt: await freshExpiry(),
            sequence: 1,
        }),
    );
    assert.equal(shortBuyRes.ok, true, `Short-season buy failed: ${shortBuyRes.error}`);
    // Wait for chain clock to advance past shortEndsAt
    for (let i = 0; i < 50; i++) {
        if ((await client.chainTime()) >= shortEndsAt) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.ok((await client.chainTime()) >= shortEndsAt, 'Chain clock did not advance past short season end');
    const qLateBuy = quoteBuy(2n, 1n);
    const lateBuy = record(
        await client.buy({
            seasonId: shortSeasonId,
            walletKp: alice,
            startupId: 'startup-short-v1',
            amount: 1,
            maxDebit: qLateBuy.total,
            expiresAt: await freshExpiry(),
            sequence: 2,
        }),
    );
    assert.equal(lateBuy.ok, false);
    assert.equal(lateBuy.error, 'SeasonNotActive', `Expected SeasonNotActive, got ${lateBuy.error}`);
    checks.rejectsBuyAfterSeasonEnds = true;

    const qLateSell = quoteSell(2n, 2n);
    const lateSell = record(
        await client.sell({
            seasonId: shortSeasonId,
            walletKp: alice,
            startupId: 'startup-short-v1',
            amount: 2,
            minReceipt: qLateSell.net,
            expiresAt: await freshExpiry(),
            sequence: 2,
        }),
    );
    assert.equal(lateSell.ok, true, `Sell after season end failed: ${lateSell.error}`);
    const snapS3 = await client.snapshotSeason({
        seasonId: shortSeasonId,
        startupIds: ['startup-short-v1'],
        playerWallets: [alice.publicKey],
    });
    assert.equal(snapS3.conservation.ok, true, snapS3.conservation.errors.join('; '));
    checks.sellAfterSeasonEnds = true;

    // 12. Final deterministic snapshot & conservation check for season 1
    const finalSnapshot = await assertSnapshotClean('final');
    const repeatSnapshot = await assertSnapshotClean('finalRepeat');
    assert.equal(validateSnapshot(finalSnapshot).ok, true, 'finalSnapshot failed strict validateSnapshot');
    assert.equal(validateSnapshot(repeatSnapshot).ok, true, 'repeatSnapshot failed strict validateSnapshot');
    // Compare exact canonical SHA-256 hashes for identical state (aligning slot only if validator advanced between reads)
    const repeatAtSameSlot = canonicalizeSnapshot({
        ...repeatSnapshot,
        slot: finalSnapshot.slot,
    });
    assert.equal(
        repeatAtSameSlot.snapshotSha256,
        finalSnapshot.snapshotSha256,
        'Repeated canonical snapshot hash diverged for identical on-chain state',
    );
    for (const m of finalSnapshot.markets) {
        assert.equal(m.supply, '0', `Expected market ${m.startupId} supply 0`);
        assert.equal(m.reserve, '0', `Expected market ${m.startupId} reserve 0`);
    }
    assert.ok(BigInt(finalSnapshot.season.feeSink) > 0n, 'Expected strictly positive fee sink');
    checks.finalSupplyZeroAndFeeSinkConserved = true;
    checks.deterministicSnapshotHash = true;

    const succeeded = metrics.transactions.filter((t) => t.ok);
    const rejected = metrics.transactions.filter((t) => !t.ok);
    const cuMax = Math.max(0, ...succeeded.map((t) => t.cu));

    return {
        pass: Object.values(checks).every(Boolean),
        programId: client.programId.toBase58(),
        idlSha256: client.idlSha256,
        genesisHash: genesis.base58,
        checks,
        summary: {
            totalChecks: Object.keys(checks).length,
            succeededTransactions: succeeded.length,
            rejectedTransactions: rejected.length,
            maxComputeUnits: cuMax,
        },
        finalSnapshot,
    };
}
