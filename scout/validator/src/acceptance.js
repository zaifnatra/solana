import assert from 'node:assert/strict';
import { Keypair, PublicKey } from '@solana/web3.js';
import { badgePda, enrollmentPda, playerPda, seasonPda, startupPda } from './pda.js';
import { validateSnapshot } from './snapshot.js';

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

    const genesis = await client.genesisHashBytes();
    const mainnetBytes = Array.from(new PublicKey(MAINNET_GENESIS_HASH).toBytes());

    assert.equal(await client.programDeployed(), true, 'scout_game program is not deployed');
    checks.programDeployed = true;

    await client.fund(client.payer.publicKey, 10);
    await client.fund(client.upgradeAuthority.publicKey, 5);

    const alice = Keypair.generate();
    const bob = Keypair.generate();
    const stranger = Keypair.generate();
    await client.fund(stranger.publicKey, 5);

    // 1. Cluster and authority checks on initialize_config.
    const mainnetInit = record(await client.initializeConfig({ genesisHash: mainnetBytes }));
    assert.equal(mainnetInit.ok, false, 'Mainnet genesis hash must be refused');
    assert.equal(mainnetInit.error, 'InvalidCluster');
    checks.rejectsMainnetGenesis = true;

    const strangerInit = record(
        await client.initializeConfig({ genesisHash: genesis.bytes, signer: stranger }),
    );
    assert.equal(strangerInit.ok, false, 'Stranger must not initialize config');
    assert.equal(strangerInit.error, 'Unauthorized');
    checks.rejectsUnauthorizedInit = true;

    const dupRolesInit = record(
        await client.initializeConfig({
            genesisHash: genesis.bytes,
            extraApproverPk: client.approver.publicKey,
        }),
    );
    assert.equal(dupRolesInit.ok, false, 'Duplicate roles must be refused');
    assert.equal(dupRolesInit.error, 'InvalidRoles');
    checks.rejectsDuplicateRoles = true;

    const initOk = record(await client.initializeConfig({ genesisHash: genesis.bytes }));
    assert.equal(initOk.ok, true, `initializeConfig failed: ${initOk.error}`);
    assert.ok(
        initOk.events.some((e) => e.name === 'ConfigChanged' || e.name === 'configChanged'),
        'Expected ConfigChanged event',
    );
    checks.configInitialized = true;

    const configAcc = await client.fetchConfig();
    assert.deepEqual(Array.from(configAcc.genesisHash), genesis.bytes);
    checks.genesisHashVerified = true;

    // 2. Season creation and validation.
    const now = await client.chainTime();
    const seasonId = 1n;
    const season2Id = 2n;

    const strangerSeason = record(
        await client.createSeason({
            seasonId,
            startsAt: now - 60,
            endsAt: now + 3600,
            freeBadgeLimit: 2,
            signer: stranger,
        }),
    );
    assert.equal(strangerSeason.ok, false);
    assert.equal(strangerSeason.error, 'Unauthorized');
    checks.rejectsUnauthorizedSeason = true;

    const zeroLimitSeason = record(
        await client.createSeason({
            seasonId,
            startsAt: now - 60,
            endsAt: now + 3600,
            freeBadgeLimit: 0,
        }),
    );
    assert.equal(zeroLimitSeason.ok, false);
    assert.equal(zeroLimitSeason.error, 'InvalidSeason');
    checks.rejectsZeroFreeLimit = true;

    for (const freeBadgeLimit of [1, 3]) {
        const invalidLimit = record(
            await client.createSeason({
                seasonId,
                startsAt: now - 60,
                endsAt: now + 3600,
                freeBadgeLimit,
            }),
        );
        assert.equal(invalidLimit.ok, false);
        assert.equal(invalidLimit.error, 'InvalidSeason');
    }
    checks.rejectsNonTwoFreeLimits = true;

    const seasonOk = record(
        await client.createSeason({
            seasonId,
            startsAt: now - 60,
            endsAt: now + 3600,
            freeBadgeLimit: 2,
        }),
    );
    assert.equal(seasonOk.ok, true, `createSeason(1) failed: ${seasonOk.error}`);
    const s1Acc = await client.fetchSeason(seasonId);
    assert.equal(s1Acc.extraBadgesEnabled, false, 'extraBadgesEnabled must start false');
    checks.seasonCreated = true;

    const season2Ok = record(
        await client.createSeason({
            seasonId: season2Id,
            startsAt: now - 60,
            endsAt: now + 3600,
            freeBadgeLimit: 2,
        }),
    );
    assert.equal(season2Ok.ok, true, `createSeason(2) failed: ${season2Ok.error}`);

    // 3. Startup registration and approval.
    const startupA = 'startup-alpha-v2';
    const startupB = 'startup-beta-v2';
    const startupC = 'startup-gamma-v2';
    const startupD = 'startup-delta-v2';

    const strangerStartup = record(
        await client.registerStartup({ startupId: startupA, signer: stranger }),
    );
    assert.equal(strangerStartup.ok, false);
    assert.equal(strangerStartup.error, 'Unauthorized');
    checks.rejectsUnauthorizedStartupRegister = true;

    for (const s of [startupA, startupB, startupC, startupD]) {
        const reg = record(await client.registerStartup({ startupId: s }));
        assert.equal(reg.ok, true, `registerStartup(${s}) failed: ${reg.error}`);
    }
    checks.startupsRegistered = true;

    // 4. Enrollment and replay checks.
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
        await client.enroll({ seasonId, walletKp: alice, enrollmentId: 'enroll-alice-1' }),
    );
    assert.equal(enrollAlice.ok, true, `enroll(alice) failed: ${enrollAlice.error}`);
    assert.ok(
        enrollAlice.events.some((e) => e.name === 'PlayerEnrolled' || e.name === 'playerEnrolled'),
        'Expected PlayerEnrolled event',
    );

    const replayWallet = record(
        await client.enroll({ seasonId, walletKp: alice, enrollmentId: 'enroll-alice-2' }),
    );
    assert.equal(replayWallet.ok, false, 'Duplicate wallet enrollment must fail');
    checks.rejectsDuplicateWalletEnroll = true;

    const replayEnrollmentId = record(
        await client.enroll({ seasonId, walletKp: bob, enrollmentId: 'enroll-alice-1' }),
    );
    assert.equal(replayEnrollmentId.ok, false, 'Reused enrollment_id must fail');
    checks.rejectsReusedEnrollmentId = true;

    const enrollBob = record(
        await client.enroll({ seasonId, walletKp: bob, enrollmentId: 'enroll-bob-1' }),
    );
    assert.equal(enrollBob.ok, true, `enroll(bob) failed: ${enrollBob.error}`);
    checks.twoPlayersEnrolled = true;

    const season1Pk = seasonPda(client.programId, seasonId);
    const season2Pk = seasonPda(client.programId, season2Id);
    const startupAPk = startupPda(client.programId, startupA);
    const startupBPk = startupPda(client.programId, startupB);
    const startupCPk = startupPda(client.programId, startupC);
    const startupDPk = startupPda(client.programId, startupD);
    const alicePlayerPk = playerPda(client.programId, season1Pk, alice.publicKey);
    const bobPlayerPk = playerPda(client.programId, season1Pk, bob.publicKey);

    const watchedAccounts = [
        client.config,
        season1Pk,
        startupAPk,
        startupBPk,
        startupCPk,
        startupDPk,
        alicePlayerPk,
        bobPlayerPk,
        badgePda(client.programId, startupAPk, alice.publicKey),
        badgePda(client.programId, startupAPk, bob.publicKey),
        badgePda(client.programId, startupBPk, alice.publicKey),
        badgePda(client.programId, startupCPk, alice.publicKey),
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
            startupIds: [startupA, startupB, startupC, startupD],
            playerWallets: [alice.publicKey, bob.publicKey],
        });
        assert.equal(
            snap.invariants.ok,
            true,
            `${label} invariants failed: ${snap.invariants.errors.join('; ')}`,
        );
        const validated = validateSnapshot(snap);
        assert.equal(validated.ok, true, `${label} validateSnapshot failed: ${validated.errors.join('; ')}`);
        return snap;
    }

    await assertSnapshotClean('afterEnroll');
    checks.initialSnapshotValid = true;

    // 5. Closed startup refused; open startups for backing.
    await assertRejectedUnchanged(
        'rejectsClosedStartupBack',
        () => client.back({ seasonId, walletKp: alice, startupId: startupA }),
        'StartupNotOpen',
    );

    for (const s of [startupA, startupB, startupC, startupD]) {
        const open = record(await client.setStartup({ startupId: s, backingEnabled: true }));
        assert.equal(open.ok, true, `setStartup(${s}, true) failed: ${open.error}`);
    }

    // 6. Simultaneous backing on startupA by Alice and Bob.
    const [simAlice, simBob] = await Promise.all([
        client.back({ seasonId, walletKp: alice, startupId: startupA }),
        client.back({ seasonId, walletKp: bob, startupId: startupA }),
    ]);
    record(simAlice);
    record(simBob);
    assert.equal(simAlice.ok, true, `simultaneous back(alice) failed: ${simAlice.error}`);
    assert.equal(simBob.ok, true, `simultaneous back(bob) failed: ${simBob.error}`);
    const badgeAAlice = await client.fetchBadge(startupA, alice.publicKey);
    const badgeABob = await client.fetchBadge(startupA, bob.publicKey);
    const simNumbers = [Number(badgeAAlice.number), Number(badgeABob.number)].sort((a, b) => a - b);
    assert.deepEqual(simNumbers, [1, 2], 'Simultaneous backing must assign contiguous numbers 1 and 2');
    checks.simultaneousBackingContiguous = true;

    // 7. Duplicate backing on same startup fails and leaves state unchanged.
    await assertRejectedUnchanged('rejectsDuplicateBadge', () =>
        client.back({ seasonId, walletKp: alice, startupId: startupA }),
    );

    // 8. Second free badge succeeds; third free badge fails with FreeBadgeLimitReached.
    const aliceBackB = record(await client.back({ seasonId, walletKp: alice, startupId: startupB }));
    assert.equal(aliceBackB.ok, true, `back(alice, B) failed: ${aliceBackB.error}`);
    assert.ok(
        aliceBackB.events.some((e) => e.name === 'BadgeMinted' || e.name === 'badgeMinted'),
        'Expected BadgeMinted event',
    );
    checks.twoFreeBadgesUsed = true;

    await assertRejectedUnchanged(
        'rejectsThirdFreeBadge',
        () => client.back({ seasonId, walletKp: alice, startupId: startupC }),
        'FreeBadgeLimitReached',
    );

    // 9. Extra badges: refused while off, refused while free remain, refused without approver, succeeds with approver.
    await assertRejectedUnchanged(
        'rejectsExtraWhileDisabled',
        () => client.backExtra({ seasonId, walletKp: alice, startupId: startupC }),
        'ExtraBadgesDisabled',
    );

    const enableExtras = record(
        await client.setSeasonExtraBadges({ seasonId, extraBadgesEnabled: true }),
    );
    assert.equal(enableExtras.ok, true, `setSeasonExtraBadges(true) failed: ${enableExtras.error}`);

    await assertRejectedUnchanged(
        'rejectsExtraWhileFreeRemaining',
        () => client.backExtra({ seasonId, walletKp: bob, startupId: startupB }),
        'FreeBadgesRemaining',
    );

    await assertRejectedUnchanged(
        'rejectsExtraWithoutApproval',
        () =>
            client.backExtra({
                seasonId,
                walletKp: alice,
                startupId: startupC,
                extraApproverKp: stranger,
            }),
        'Unauthorized',
    );

    const extraOk = record(await client.backExtra({ seasonId, walletKp: alice, startupId: startupC }));
    assert.equal(extraOk.ok, true, `backExtra(alice, C) failed: ${extraOk.error}`);
    const badgeCAlice = await client.fetchBadge(startupC, alice.publicKey);
    assert.ok('bought' in badgeCAlice.kind, 'Extra badge kind must be Bought');
    checks.extraBadgeWithApproval = true;

    // 10. Invalid / mismatched accounts rejected.
    await assertRejectedUnchanged('rejectsUnenrolledWallet', () =>
        client.back({ seasonId, walletKp: stranger, startupId: startupD }),
    );

    await assertRejectedUnchanged('rejectsMismatchedSeasonAccount', () =>
        client.back({
            seasonId,
            walletKp: alice,
            startupId: startupD,
            accounts: { season: season2Pk },
        }),
    );

    await assertRejectedUnchanged('rejectsMismatchedBadgeAccount', () =>
        client.back({
            seasonId,
            walletKp: bob,
            startupId: startupB,
            accounts: { badge: badgePda(client.programId, startupCPk, bob.publicKey) },
        }),
    );

    // 11. Pauses block enrollment and backing, leaving existing badges intact.
    const pauseOk = record(
        await client.setSeasonPauses({ seasonId, enrollmentPaused: true, backingPaused: true }),
    );
    assert.equal(pauseOk.ok, true, `setSeasonPauses(true, true) failed: ${pauseOk.error}`);

    await assertRejectedUnchanged(
        'rejectsPausedBacking',
        () => client.back({ seasonId, walletKp: bob, startupId: startupB }),
        'BackingPaused',
    );
    await assertRejectedUnchanged(
        'rejectsPausedEnrollment',
        () => client.enroll({ seasonId, walletKp: stranger, enrollmentId: 'enroll-stranger' }),
        'EnrollmentPaused',
    );

    // 12. Season end check: create a short-lived season and wait until it expires.
    const shortSeasonId = 99n;
    const t0 = await client.chainTime();
    const shortCreated = record(
        await client.createSeason({
            seasonId: shortSeasonId,
            startsAt: t0 - 10,
            endsAt: t0 + 3,
            freeBadgeLimit: 2,
        }),
    );
    assert.equal(shortCreated.ok, true, `createSeason(99) failed: ${shortCreated.error}`);
    const enrollShort = record(
        await client.enroll({
            seasonId: shortSeasonId,
            walletKp: bob,
            enrollmentId: 'enroll-bob-99',
        }),
    );
    assert.equal(enrollShort.ok, true, `enroll(bob, 99) failed: ${enrollShort.error}`);
    while ((await client.chainTime()) < t0 + 4) {
        await new Promise((resolve) => setTimeout(resolve, 400));
    }
    const afterEnd = record(
        await client.back({ seasonId: shortSeasonId, walletKp: bob, startupId: startupD }),
    );
    assert.equal(afterEnd.ok, false, 'Backing after season end must fail');
    assert.equal(afterEnd.error, 'SeasonNotActive');
    checks.rejectsAfterSeasonEnd = true;

    const finalSnapshot = await assertSnapshotClean('final');
    checks.finalSnapshotValid = true;

    return {
        pass: true,
        programId: client.programId.toBase58(),
        idlSha256: client.idlSha256,
        genesisHash: genesis.base58,
        checksCount: Object.keys(checks).length,
        checks,
        metrics,
        finalSnapshot,
    };
}
