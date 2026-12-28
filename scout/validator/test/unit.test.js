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
    INITIAL_GRANT,
    U64_MAX,
    buyCost,
    fee,
    quoteBuy,
    quoteSell,
    reserveForSupply,
    sellRefund,
} from '../src/curve.js';
import {
    SNAPSHOT_SCHEMA_VERSION,
    asciiCompare,
    canonicalizeSnapshot,
    validateSnapshot,
    verifyConservation,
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
import { verifyPublishedVectors } from '../src/cli.js';
import {
    configPda,
    enrollmentPda,
    marketPda,
    opaqueId32,
    playerPda,
    positionPda,
    seasonPda,
    u64Le,
} from '../src/pda.js';

function makeValidRawSnapshot() {
    const b1 = quoteBuy(0n, 5n); // startup A, alice buys 5
    const b2 = quoteBuy(5n, 3n); // startup A, bob buys 3 -> supply 8
    const b3 = quoteBuy(0n, 4n); // startup B, bob buys 4 -> supply 4
    const s1 = quoteSell(8n, 2n); // startup A, alice sells 2 -> supply 6

    const aliceBalance = INITIAL_GRANT - b1.total + s1.net;
    const bobBalance = INITIAL_GRANT - b2.total - b3.total;
    const marketAFees = b1.fee + b2.fee + s1.fee;
    const marketBFees = b3.fee;
    const feeSink = marketAFees + marketBFees;

    return {
        cluster: 'localnet',
        genesisHash: 'GenesisHash111111111111111111111111111111111',
        slot: '18446744073709551615', // u64::MAX preserved as decimal string
        programId: 'HSup5GSJHCYXYDNjhNKVzLUmmSLwtpp4vn8k7rtsibQU',
        idlSha256: 'a'.repeat(64),
        season: {
            seasonId: '1',
            address: 'SeasonPDA1',
            buysPaused: false,
            players: 2n,
            available: aliceBalance + bobBalance,
            reserve: reserveForSupply(6n) + reserveForSupply(4n),
            feeSink,
            totalGrants: INITIAL_GRANT * 2n,
        },
        markets: [
            {
                startupId: 'startup-b',
                address: 'MarketB',
                supply: 4n,
                reserve: reserveForSupply(4n),
                fees: marketBFees,
            },
            {
                startupId: 'Startup-A',
                address: 'MarketA',
                supply: 6n,
                reserve: reserveForSupply(6n),
                fees: marketAFees,
            },
        ],
        players: [
            { signer: 'bob-signer', address: 'BobPDA', balance: bobBalance, sequence: 2n },
            { signer: 'Alice-signer', address: 'AlicePDA', balance: aliceBalance, sequence: 2n },
        ],
        positions: [
            { market: 'startup-b', player: 'bob-signer', address: 'PosB2', quantity: 4n },
            { market: 'Startup-A', player: 'bob-signer', address: 'PosA2', quantity: 3n },
            { market: 'Startup-A', player: 'Alice-signer', address: 'PosA1', quantity: 3n },
        ],
    };
}

test('curve golden vector matches engine/programs/sol_proj/src/curve.rs', () => {
    const buy1 = quoteBuy(0n, 1n);
    assert.deepEqual(buy1, {
        gross: 500_000n,
        fee: 25_000n,
        total: 525_000n,
    });

    const sell1 = quoteSell(1n, 1n);
    assert.deepEqual(sell1, {
        gross: 500_000n,
        fee: 25_000n,
        net: 475_000n,
    });

    const afterBalance = INITIAL_GRANT - buy1.total + sell1.net;
    const feeSink = buy1.fee + sell1.fee;
    assert.equal(afterBalance, 9_999_950_000n);
    assert.equal(feeSink, 50_000n);
    assert.equal(afterBalance + feeSink, INITIAL_GRANT);
});

test('curve additivity, symmetry, fee rounding, and overflow bounds', () => {
    assert.equal(buyCost(0n, 10n), 50_000_000n);
    assert.equal(buyCost(0n, 100n), buyCost(0n, 40n) + buyCost(40n, 60n));

    for (const [supply, amount] of [
        [0n, 1n],
        [0n, 1_000n],
        [7n, 13n],
        [1_000_000n, 42n],
    ]) {
        assert.equal(buyCost(supply, amount), sellRefund(supply + amount, amount));
    }

    assert.equal(fee(1_000_000n), 50_000n);
    assert.equal(fee(19n), 0n);
    assert.equal(fee(U64_MAX), U64_MAX / 20n);

    assert.equal(buyCost(U64_MAX, 1n), null);
    assert.equal(buyCost(0n, U64_MAX), null);
    assert.equal(sellRefund(5n, 6n), null);
});

test('canonicalizeSnapshot preserves u64 slot string, ASCII order, and deterministic hash', () => {
    const raw = makeValidRawSnapshot();
    const snap1 = canonicalizeSnapshot(raw);
    assert.equal(snap1.schemaVersion, SNAPSHOT_SCHEMA_VERSION);
    assert.equal(snap1.slot, '18446744073709551615');
    assert.equal(typeof snap1.slot, 'string');
    assert.equal(snap1.conservation.ok, true, snap1.conservation.errors.join('; '));

    // Stable ASCII order: uppercase 'S' (83) sorts before lowercase 's' (115).
    assert.equal(asciiCompare('B', 'a'), -1);
    assert.equal(snap1.markets[0].startupId, 'Startup-A');
    assert.equal(snap1.markets[1].startupId, 'startup-b');
    assert.equal(snap1.players[0].signer, 'Alice-signer');
    assert.equal(snap1.players[1].signer, 'bob-signer');

    // Reordering input arrays produces the exact same canonical SHA-256 digest.
    const snap2 = canonicalizeSnapshot({
        ...raw,
        markets: [...raw.markets].reverse(),
        players: [...raw.players].reverse(),
        positions: [...raw.positions].reverse(),
    });
    assert.equal(snap1.snapshotSha256, snap2.snapshotSha256);

    const validated = validateSnapshot(snap1);
    assert.equal(validated.ok, true, validated.errors.join('; '));

    // Tampered hash fails closed.
    const tampered = validateSnapshot({ ...snap1, snapshotSha256: '0'.repeat(64) });
    assert.equal(tampered.ok, false);
    assert.ok(tampered.errors.some((e) => e.includes('snapshotSha256 mismatch')));
});

test('snapshot validation fails closed on missing required fields', () => {
    for (const field of ['cluster', 'genesisHash', 'slot', 'programId', 'idlSha256', 'season']) {
        const bad = makeValidRawSnapshot();
        delete bad[field];
        assert.throws(() => canonicalizeSnapshot(bad), `Expected missing ${field} to throw`);
        const res = verifyConservation(bad);
        assert.equal(res.ok, false, `Expected verifyConservation to fail for missing ${field}`);
    }
    const missingSeasonAddr = makeValidRawSnapshot();
    missingSeasonAddr.season.address = '';
    assert.throws(() => canonicalizeSnapshot(missingSeasonAddr));
});

test('snapshot validation rejects duplicate keys, orphan zero positions, and fee sink mismatch', () => {
    // 1. Duplicate market key
    const dupMarket = makeValidRawSnapshot();
    dupMarket.markets.push({ ...dupMarket.markets[0], address: 'MarketDup' });
    assert.equal(verifyConservation(dupMarket).ok, false);
    assert.ok(verifyConservation(dupMarket).errors.some((e) => e.includes('Duplicate market startupId')));

    // 2. Duplicate player key
    const dupPlayer = makeValidRawSnapshot();
    dupPlayer.players.push({ ...dupPlayer.players[0], address: 'PlayerDup' });
    assert.equal(verifyConservation(dupPlayer).ok, false);
    assert.ok(verifyConservation(dupPlayer).errors.some((e) => e.includes('Duplicate player signer')));

    // 3. Duplicate position key
    const dupPos = makeValidRawSnapshot();
    dupPos.positions.push({ ...dupPos.positions[0], address: 'PosDup', quantity: 0n });
    assert.equal(verifyConservation(dupPos).ok, false);
    assert.ok(verifyConservation(dupPos).errors.some((e) => e.includes('Duplicate position key')));

    // 4. Orphan position for unknown market EVEN WITH quantity = 0
    const orphanZeroMarket = makeValidRawSnapshot();
    orphanZeroMarket.positions.push({
        market: 'unknown-market',
        player: 'Alice-signer',
        address: 'PosOrphanMarket',
        quantity: 0n,
    });
    const orphanMarketRes = verifyConservation(orphanZeroMarket);
    assert.equal(orphanMarketRes.ok, false);
    assert.ok(orphanMarketRes.errors.some((e) => e.includes('Orphan position for unknown market')));

    // 5. Orphan position for unknown player EVEN WITH quantity = 0
    const orphanZeroPlayer = makeValidRawSnapshot();
    orphanZeroPlayer.positions.push({
        market: 'Startup-A',
        player: 'unknown-player',
        address: 'PosOrphanPlayer',
        quantity: 0n,
    });
    const orphanPlayerRes = verifyConservation(orphanZeroPlayer);
    assert.equal(orphanPlayerRes.ok, false);
    assert.ok(orphanPlayerRes.errors.some((e) => e.includes('Orphan position for unknown player')));

    // 6. Per-market fees sum mismatch against season.feeSink
    const badFees = makeValidRawSnapshot();
    badFees.markets[0].fees = badFees.markets[0].fees + 1n;
    const badFeesRes = verifyConservation(badFees);
    assert.equal(badFeesRes.ok, false);
    assert.ok(badFeesRes.errors.some((e) => e.includes('Fee sink mismatch')));

    // 7. Season aggregate drift (available, reserve, players) fails closed
    const badAvail = makeValidRawSnapshot();
    badAvail.season.available = badAvail.season.available + 1n;
    assert.equal(verifyConservation(badAvail).ok, false);
    assert.ok(verifyConservation(badAvail).errors.some((e) => e.includes('Season available mismatch')));

    const badReserve = makeValidRawSnapshot();
    badReserve.season.reserve = badReserve.season.reserve + 1n;
    assert.equal(verifyConservation(badReserve).ok, false);
    assert.ok(verifyConservation(badReserve).errors.some((e) => e.includes('Season reserve mismatch')));

    const badPlayers = makeValidRawSnapshot();
    badPlayers.season.players = 3n;
    assert.equal(verifyConservation(badPlayers).ok, false);
    assert.ok(verifyConservation(badPlayers).errors.some((e) => e.includes('Season players count mismatch')));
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
            assert.equal(await isPortFree(port), false, `Expected port ${port} on ${host} to be detected as occupied`);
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

test('loadIdl validates structure, computes digest, and checks symbols', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scout-idl-test-'));
    try {
        const idlPath = join(dir, 'sample.json');
        writeFileSync(
            idlPath,
            JSON.stringify({
                address: '11111111111111111111111111111111',
                instructions: [{ name: 'buy_bounded' }, { name: 'sell_bounded' }],
                accounts: [{ name: 'Season' }],
                events: [{ name: 'TradeExecuted' }],
            }),
        );
        const loaded = loadIdl(idlPath);
        assert.equal(loaded.address, '11111111111111111111111111111111');
        assert.equal(loaded.idlSha256.length, 64);

        assertIdlHasSymbols(loaded.idl, {
            instructions: ['buyBounded', 'sell_bounded'],
            accounts: ['season'],
            events: ['TradeExecuted'],
        });
        assert.throws(() =>
            assertIdlHasSymbols(loaded.idl, { instructions: ['missing_ix'] }),
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('PDA derivation matches scout_game v1 seeds deterministically', () => {
    const programId = new PublicKey('HSup5GSJHCYXYDNjhNKVzLUmmSLwtpp4vn8k7rtsibQU');
    const wallet = new PublicKey('11111111111111111111111111111111');

    assert.equal(u64Le(1n).toString('hex'), '0100000000000000');
    assert.equal(opaqueId32('startup-alpha-v1').length, 32);

    const cfg = configPda(programId);
    const s1 = seasonPda(programId, 1n);
    const s2 = seasonPda(programId, 2n);
    assert.notEqual(s1.toBase58(), s2.toBase58());

    const mA = marketPda(programId, s1, 'startup-alpha-v1');
    const mB = marketPda(programId, s1, 'startup-beta-v1');
    assert.notEqual(mA.toBase58(), mB.toBase58());

    const p1 = playerPda(programId, s1, wallet);
    const e1 = enrollmentPda(programId, s1, 'enroll-1');
    const posA = positionPda(programId, mA, p1);
    const posB = positionPda(programId, mB, p1);

    assert.equal(cfg.toBase58(), configPda(programId).toBase58());
    assert.notEqual(p1.toBase58(), e1.toBase58());
    assert.notEqual(posA.toBase58(), posB.toBase58());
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
                        SCOUT_FAUCET_PORT: String(port + 100),
                        SCOUT_GOSSIP_PORT: String(port + 200),
                        SCOUT_DYNAMIC_PORT_RANGE: `${port + 201}-${port + 265}`,
                    },
                    stdio: 'pipe',
                }),
            (err) => err.status === 2 && String(err.stderr).includes(String(port)),
        );
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }

    // Also verify UDP occupancy on gossip port fails closed with exit code 2.
    const udp = dgram.createSocket('udp4');
    await new Promise((resolve) => udp.bind(0, '0.0.0.0', resolve));
    const gossipPort = udp.address().port;
    try {
        assert.equal(await isUdpPortFree(gossipPort), false);
        await assert.rejects(
            () =>
                assertValidatorPortsFree({
                    rpcPort: gossipPort + 100,
                    faucetPort: gossipPort + 110,
                    gossipPort,
                    dynamicStart: gossipPort + 1,
                    dynamicEnd: gossipPort + 40,
                }),
            (err) => err.code === 'PORTS_OCCUPIED' && err.message.includes(`${gossipPort}/udp`),
        );
        assert.throws(
            () =>
                execFileSync(runSh, ['check-ports'], {
                    env: {
                        ...process.env,
                        SCOUT_RPC_PORT: String(gossipPort + 100),
                        SCOUT_FAUCET_PORT: String(gossipPort + 110),
                        SCOUT_GOSSIP_PORT: String(gossipPort),
                        SCOUT_DYNAMIC_PORT_RANGE: `${gossipPort + 1}-${gossipPort + 40}`,
                    },
                    stdio: 'pipe',
                }),
            (err) => err.status === 2 && String(err.stderr).includes(`${gossipPort}/udp`),
        );
    } finally {
        await new Promise((resolve) => udp.close(resolve));
    }

    // Self-overlapping dynamic range fails closed before starting.
    await assert.rejects(
        () =>
            assertValidatorPortsFree({
                rpcPort: 22000,
                faucetPort: 22120,
                gossipPort: 22100,
                dynamicStart: 22101,
                dynamicEnd: 22165,
            }),
        (err) => err.code === 'PORTS_OVERLAP',
    );
});

test('validateSnapshot rejects incompatible earlier draft snapshot JSON', () => {
    const valid = canonicalizeSnapshot(makeValidRawSnapshot());
    // Earlier draft omitted season.players/available/reserve and used numeric slot
    const legacyDraft = {
        ...valid,
        slot: 42,
        season: {
            seasonId: valid.season.seasonId,
            address: valid.season.address,
            buysPaused: valid.season.buysPaused,
            feeSink: valid.season.feeSink,
            totalGrants: valid.season.totalGrants,
        },
    };
    const res = validateSnapshot(legacyDraft);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('slot must be a canonical u64 decimal string')));
    assert.ok(res.errors.some((e) => e.includes('season.players')));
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
                address: 'HSup5GSJHCYXYDNjhNKVzLUmmSLwtpp4vn8k7rtsibQU',
                instructions: [{ name: 'buy' }],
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

test('verifyPublishedVectors rejects empty or wrong-count v1 vector files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scout-vectors-test-'));
    try {
        const emptyPath = join(dir, 'empty.json');
        writeFileSync(
            emptyPath,
            JSON.stringify({
                version: '1',
                unit: 'microcredits',
                initial_grant: '10000000000',
                max_buy: '10000',
                max_supply: '100000',
                max_order_lifetime: '60',
                quotes: [],
                history: [],
            }),
        );
        assert.throws(
            () => verifyPublishedVectors(emptyPath),
            /Expected 20 frozen v1 quote vectors, got 0/,
        );

        const truncatedPath = join(dir, 'truncated.json');
        writeFileSync(
            truncatedPath,
            JSON.stringify({
                version: '1',
                unit: 'microcredits',
                initial_grant: '10000000000',
                max_buy: '10000',
                max_supply: '100000',
                max_order_lifetime: '60',
                quotes: [
                    {
                        side: 'buy',
                        supply: '0',
                        amount: '1',
                        gross: '500000',
                        fee: '25000',
                        total: '525000',
                        supply_after: '1',
                    },
                ],
                history: [],
            }),
        );
        assert.throws(
            () => verifyPublishedVectors(truncatedPath),
            /Expected 20 frozen v1 quote vectors, got 1/,
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
