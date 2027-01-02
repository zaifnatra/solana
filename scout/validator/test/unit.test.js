import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PublicKey } from '@solana/web3.js';

import {
    SNAPSHOT_SCHEMA_VERSION,
    asciiCompare,
    canonicalizeSnapshot,
    validateSnapshot,
    verifyBadgeInvariants,
} from '../src/snapshot.js';
import {
    assertLocalGenesisHash,
    assertLocalRpcUrl,
    assertPortsFree,
    assertValidatorPortsFree,
    isPortFree,
    isUdpPortFree,
} from '../src/ports.js';
import { assertIdlHasSymbols, loadIdl } from '../src/idl.js';
import {
    badgePda,
    configPda,
    enrollmentPda,
    opaqueId32,
    playerPda,
    seasonPda,
    startupPda,
    u64Le,
} from '../src/pda.js';

function makeValidRawSnapshot() {
    return {
        cluster: 'localnet',
        genesisHash: 'GenesisHash111111111111111111111111111111111',
        slot: '18446744073709551615',
        programId: 'WwiZbMWAa1z1QRCy9nEEbTznxKV76XxHXzjAPJuog9v',
        idlSha256: 'd58a1b3814b949368c9bcca44697de7d437ab451338c344a1cc7c5491145b89b',
        season: {
            seasonId: '1',
            address: 'SeasonPDA1',
            freeBadgeLimit: '2',
            enrollmentPaused: false,
            backingPaused: false,
            extraBadgesEnabled: true,
            players: '2',
            freeBadges: '2',
            extraBadges: '1',
        },
        startups: [
            {
                startupId: 'startup-b',
                address: 'StartupB',
                backingEnabled: true,
                badgeCount: '2',
                freeBadges: '1',
                extraBadges: '1',
            },
            {
                startupId: 'Startup-A',
                address: 'StartupA',
                backingEnabled: true,
                badgeCount: '2',
                freeBadges: '2',
                extraBadges: '0',
            },
        ],
        players: [
            { signer: 'bob-signer', address: 'BobPDA', freeBadgesUsed: '1', extraBadgesUsed: '0' },
            {
                signer: 'Alice-signer',
                address: 'AlicePDA',
                freeBadgesUsed: '1',
                extraBadgesUsed: '1',
            },
        ],
        badges: [
            {
                startupId: 'startup-b',
                wallet: 'Alice-signer',
                address: 'BadgeBAlice',
                seasonId: '1',
                number: '2',
                kind: 'bought',
                backedAt: '1800000020',
                backedSlot: '102',
            },
            {
                startupId: 'startup-b',
                wallet: 'bob-signer',
                address: 'BadgeBBob',
                seasonId: '1',
                number: '1',
                kind: 'free',
                backedAt: '1800000010',
                backedSlot: '101',
            },
            {
                startupId: 'Startup-A',
                wallet: 'Alice-signer',
                address: 'BadgeAAlice',
                seasonId: '1',
                number: '1',
                kind: 'free',
                backedAt: '1800000001',
                backedSlot: '100',
            },
            {
                startupId: 'Startup-A',
                wallet: 'Alice-signer-2',
                address: 'BadgeAOther',
                seasonId: '99',
                number: '2',
                kind: 'free',
                backedAt: '1800000002',
                backedSlot: '100',
            },
        ],
    };
}

test('canonicalizeSnapshot preserves u64 slot string, ASCII order, and deterministic hash', () => {
    const raw = makeValidRawSnapshot();
    const snap1 = canonicalizeSnapshot(raw);
    assert.equal(snap1.schemaVersion, SNAPSHOT_SCHEMA_VERSION);
    assert.equal(snap1.slot, '18446744073709551615');
    assert.equal(typeof snap1.slot, 'string');
    assert.equal(snap1.invariants.ok, true, snap1.invariants.errors.join('; '));

    assert.equal(asciiCompare('B', 'a'), -1);
    assert.equal(snap1.startups[0].startupId, 'Startup-A');
    assert.equal(snap1.startups[1].startupId, 'startup-b');
    assert.equal(snap1.players[0].signer, 'Alice-signer');
    assert.equal(snap1.players[1].signer, 'bob-signer');

    const snap2 = canonicalizeSnapshot({
        ...raw,
        startups: [...raw.startups].reverse(),
        players: [...raw.players].reverse(),
        badges: [...raw.badges].reverse(),
    });
    assert.equal(snap1.snapshotSha256, snap2.snapshotSha256);

    const validated = validateSnapshot(snap1);
    assert.equal(validated.ok, true, validated.errors.join('; '));

    const tampered = validateSnapshot({ ...snap1, snapshotSha256: '0'.repeat(64) });
    assert.equal(tampered.ok, false);
    assert.ok(tampered.errors.some((e) => e.includes('snapshotSha256 mismatch')));
});

test('snapshot validation rejects numbering gaps, limit violations, duplicates, and orphans', () => {
    const gap = makeValidRawSnapshot();
    gap.badges[0].number = '3';
    assert.equal(verifyBadgeInvariants(gap).ok, false);
    assert.ok(verifyBadgeInvariants(gap).errors.some((e) => e.includes('numbering gap')));

    const overLimit = makeValidRawSnapshot();
    overLimit.players[1].freeBadgesUsed = '3';
    assert.equal(verifyBadgeInvariants(overLimit).ok, false);
    assert.ok(verifyBadgeInvariants(overLimit).errors.some((e) => e.includes('exceeded freeBadgeLimit')));

    for (const limit of ['1', '3']) {
        const wrongLimit = makeValidRawSnapshot();
        wrongLimit.season.freeBadgeLimit = limit;
        const result = verifyBadgeInvariants(wrongLimit);
        assert.equal(result.ok, false);
        assert.ok(result.errors.includes('season.freeBadgeLimit must be 2'));
    }

    const dupBadge = makeValidRawSnapshot();
    dupBadge.badges.push({ ...dupBadge.badges[0], address: 'BadgeDup' });
    assert.equal(verifyBadgeInvariants(dupBadge).ok, false);
    assert.ok(verifyBadgeInvariants(dupBadge).errors.some((e) => e.includes('Duplicate badge key')));

    const orphan = makeValidRawSnapshot();
    orphan.badges.push({
        startupId: 'missing-startup',
        wallet: 'Alice-signer',
        address: 'BadgeOrphan',
        seasonId: '1',
        number: '1',
        kind: 'free',
        backedAt: '1800000050',
        backedSlot: '105',
    });
    assert.equal(verifyBadgeInvariants(orphan).ok, false);
    assert.ok(verifyBadgeInvariants(orphan).errors.some((e) => e.includes('Orphan badge for unknown startup')));
});

test('ports guard catches 127.0.0.1, 0.0.0.0, and :: wildcard listeners', async () => {
    for (const host of ['127.0.0.1', '0.0.0.0', '::']) {
        const server = net.createServer();
        try {
            await new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(0, host, resolve);
            });
        } catch (err) {
            if (host === '::' && (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL')) {
                continue;
            }
            throw err;
        }
        const { port } = server.address();
        try {
            assert.equal(await isPortFree(port), false);
            await assert.rejects(
                () => assertPortsFree([port]),
                (err) => err.code === 'PORTS_OCCUPIED' && err.occupied.includes(port),
            );
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
        assert.equal(await isPortFree(port), true);
        await assertPortsFree([port]);
    }
});

test('assertLocalRpcUrl and assertLocalGenesisHash refuse public clusters', () => {
    assert.equal(assertLocalRpcUrl('http://127.0.0.1:18899').hostname, '127.0.0.1');
    assert.equal(assertLocalRpcUrl('http://localhost:8899').hostname, 'localhost');
    assert.throws(() => assertLocalRpcUrl('https://api.mainnet-beta.solana.com'));
    assert.throws(() => assertLocalRpcUrl('https://api.devnet.solana.com'));
    assert.throws(() => assertLocalRpcUrl('not-a-url'));

    assert.throws(() => assertLocalGenesisHash('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'));
    assert.throws(() => assertLocalGenesisHash('EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'));
    assert.throws(() => assertLocalGenesisHash('4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'));
    assertLocalGenesisHash('LocalGenesisHash1111111111111111111111111111');
});

test('loadIdl validates structure, computes digest, and checks v2 symbols', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scout-idl-test-'));
    try {
        const idlPath = join(dir, 'sample.json');
        writeFileSync(
            idlPath,
            JSON.stringify({
                address: 'WwiZbMWAa1z1QRCy9nEEbTznxKV76XxHXzjAPJuog9v',
                instructions: [{ name: 'back' }, { name: 'back_extra' }],
                accounts: [{ name: 'Startup' }, { name: 'Badge' }],
                events: [{ name: 'BadgeMinted' }],
            }),
        );
        const loaded = loadIdl(idlPath);
        assert.equal(loaded.address, 'WwiZbMWAa1z1QRCy9nEEbTznxKV76XxHXzjAPJuog9v');
        assert.equal(loaded.idlSha256.length, 64);

        assertIdlHasSymbols(loaded.idl, {
            instructions: ['back', 'backExtra'],
            accounts: ['startup', 'badge'],
            events: ['BadgeMinted'],
        });
        assert.throws(() => assertIdlHasSymbols(loaded.idl, { instructions: ['missing_ix'] }));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('PDA derivation matches scout_game v2 seeds deterministically', () => {
    const programId = new PublicKey('WwiZbMWAa1z1QRCy9nEEbTznxKV76XxHXzjAPJuog9v');
    const wallet = new PublicKey('11111111111111111111111111111111');

    assert.equal(u64Le(1n).toString('hex'), '0100000000000000');
    assert.equal(opaqueId32('startup-alpha-v2').length, 32);

    const cfg = configPda(programId);
    const s1 = seasonPda(programId, 1n);
    const s2 = seasonPda(programId, 2n);
    assert.notEqual(s1.toBase58(), s2.toBase58());

    const stA = startupPda(programId, 'startup-alpha-v2');
    const stB = startupPda(programId, 'startup-beta-v2');
    assert.notEqual(stA.toBase58(), stB.toBase58());

    const p1 = playerPda(programId, s1, wallet);
    const e1 = enrollmentPda(programId, s1, 'enroll-1');
    const bA = badgePda(programId, stA, wallet);
    const bB = badgePda(programId, stB, wallet);

    assert.equal(cfg.toBase58(), configPda(programId).toBase58());
    assert.notEqual(p1.toBase58(), e1.toBase58());
    assert.notEqual(bA.toBase58(), bB.toBase58());
});

test('run.sh check-ports refuses an occupied RPC or UDP gossip port with exit code 2', async () => {
    const validatorDir = dirname(dirname(fileURLToPath(import.meta.url)));
    const runSh = join(validatorDir, 'run.sh');
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
        assert.throws(
            () =>
                execFileSync(runSh, ['check-ports'], {
                    env: {
                        ...process.env,
                        SCOUT_RPC_PORT: String(port),
                        SCOUT_FAUCET_PORT: String(port - 100),
                        SCOUT_GOSSIP_PORT: String(port - 400),
                        SCOUT_DYNAMIC_PORT_RANGE: `${port - 399}-${port - 335}`,
                    },
                    stdio: 'pipe',
                }),
            (err) => err.status === 2 && String(err.stderr).includes(String(port)),
        );
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }

    const udp = dgram.createSocket('udp4');
    await new Promise((resolve) => udp.bind(0, '0.0.0.0', resolve));
    const gossipPort = udp.address().port;
    try {
        assert.equal(await isUdpPortFree(gossipPort), false);
        await assert.rejects(
            () =>
                assertValidatorPortsFree({
                    rpcPort: gossipPort - 100,
                    faucetPort: gossipPort - 110,
                    gossipPort,
                    dynamicStart: gossipPort - 50,
                    dynamicEnd: gossipPort - 11,
                }),
            (err) => err.code === 'PORTS_OCCUPIED' && err.message.includes(`${gossipPort}/udp`),
        );
    } finally {
        await new Promise((resolve) => udp.close(resolve));
    }
});

test('run.sh accept with SCOUT_NO_BUILD=1 fails closed without both expected SHA-256 digests', () => {
    const validatorDir = dirname(dirname(fileURLToPath(import.meta.url)));
    const runSh = join(validatorDir, 'run.sh');
    const dir = mkdtempSync(join(tmpdir(), 'scout-nobuild-test-'));
    try {
        const fakeSo = join(dir, 'scout_game.so');
        const fakeIdl = join(dir, 'scout_game.json');
        writeFileSync(fakeSo, 'dummy-so');
        writeFileSync(
            fakeIdl,
            JSON.stringify({
                address: 'WwiZbMWAa1z1QRCy9nEEbTznxKV76XxHXzjAPJuog9v',
                instructions: [{ name: 'back' }],
            }),
        );
        assert.throws(
            () =>
                execFileSync(runSh, ['accept'], {
                    env: {
                        ...process.env,
                        SCOUT_NO_BUILD: '1',
                        SCOUT_SO: fakeSo,
                        SCOUT_IDL: fakeIdl,
                        SCOUT_RPC_PORT: '23899',
                        SCOUT_FAUCET_PORT: '24900',
                        SCOUT_GOSSIP_PORT: '24100',
                        SCOUT_DYNAMIC_PORT_RANGE: '24101-24165',
                        SCOUT_EXPECTED_SO_SHA256: '',
                        SCOUT_EXPECTED_IDL_SHA256: '',
                    },
                    stdio: 'pipe',
                }),
            (err) => err.status === 2 && String(err.stderr).includes('SCOUT_EXPECTED_SO_SHA256'),
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('run.sh rejects unpinned beta artifacts before starting a validator', () => {
    const validatorDir = dirname(dirname(fileURLToPath(import.meta.url)));
    const runSh = join(validatorDir, 'run.sh');
    const dir = mkdtempSync(join(tmpdir(), 'scout-pin-test-'));
    try {
        const fakeSo = join(dir, 'scout_game.so');
        const fakeIdl = join(dir, 'scout_game.json');
        writeFileSync(fakeSo, 'dummy-so');
        writeFileSync(fakeIdl, JSON.stringify({ address: 'WwiZbMWAa1z1QRCy9nEEbTznxKV76XxHXzjAPJuog9v', instructions: [{ name: 'back' }] }));
        assert.throws(
            () => execFileSync(runSh, ['accept'], {
                env: {
                    ...process.env,
                    SCOUT_NO_BUILD: '1',
                    SCOUT_SO: fakeSo,
                    SCOUT_IDL: fakeIdl,
                    SCOUT_RPC_PORT: '23899',
                    SCOUT_FAUCET_PORT: '24900',
                    SCOUT_GOSSIP_PORT: '24100',
                    SCOUT_DYNAMIC_PORT_RANGE: '24101-24165',
                    SCOUT_EXPECTED_SO_SHA256: 'provided',
                    SCOUT_EXPECTED_IDL_SHA256: 'provided',
                },
                stdio: 'pipe',
            }),
            (err) => err.status === 1 && String(err.stderr).includes('differs from the pinned beta artifacts'),
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
