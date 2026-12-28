// CLI entrypoint for the Scout local-validator acceptance harness.
// Usage: node src/cli.js --rpc-url http://127.0.0.1:18899 --idl <path> --upgrade-authority-keypair <path> [--vectors <path>] [--snapshot-out <path>]
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Keypair } from '@solana/web3.js';
import { loadIdl } from './idl.js';
import { assertLocalGenesisHash } from './ports.js';
import { createGameClient } from './client.js';
import { runAcceptance } from './acceptance.js';
import { INITIAL_GRANT, quoteBuy, quoteSell, reserveForSupply } from './curve.js';

export const EXPECTED_V1_QUOTES_COUNT = 20;
export const EXPECTED_V1_HISTORY_COUNT = 6;

export function verifyPublishedVectors(vectorsPath) {
    const raw = JSON.parse(readFileSync(vectorsPath, 'utf8'));
    assert.ok(raw && typeof raw === 'object', 'Vectors file must be a JSON object');
    assert.equal(raw.version, '1', `Expected vectors version "1", got ${String(raw.version)}`);
    assert.equal(raw.unit, 'microcredits', `Expected unit "microcredits", got ${String(raw.unit)}`);
    assert.equal(BigInt(raw.initial_grant), INITIAL_GRANT);
    assert.equal(BigInt(raw.max_buy), 10_000n);
    assert.equal(BigInt(raw.max_supply), 100_000n);
    assert.equal(BigInt(raw.max_order_lifetime), 60n);

    assert.ok(Array.isArray(raw.quotes), 'Vectors file must contain a quotes array');
    assert.ok(Array.isArray(raw.history), 'Vectors file must contain a history array');
    assert.equal(
        raw.quotes.length,
        EXPECTED_V1_QUOTES_COUNT,
        `Expected ${EXPECTED_V1_QUOTES_COUNT} frozen v1 quote vectors, got ${raw.quotes.length}`,
    );
    assert.equal(
        raw.history.length,
        EXPECTED_V1_HISTORY_COUNT,
        `Expected ${EXPECTED_V1_HISTORY_COUNT} frozen v1 history vectors, got ${raw.history.length}`,
    );

    for (const q of raw.quotes) {
        const supply = BigInt(q.supply);
        const amount = BigInt(q.amount);
        const res = q.side === 'buy' ? quoteBuy(supply, amount) : quoteSell(supply, amount);
        assert.ok(res, `Curve quote returned null for ${JSON.stringify(q)}`);
        assert.equal(res.gross, BigInt(q.gross), `Gross mismatch for ${JSON.stringify(q)}`);
        assert.equal(res.fee, BigInt(q.fee), `Fee mismatch for ${JSON.stringify(q)}`);
        const total = q.side === 'buy' ? res.total : res.net;
        assert.equal(total, BigInt(q.total), `Total mismatch for ${JSON.stringify(q)}`);
    }

    let available = INITIAL_GRANT;
    let units = 0n;
    let supply = 0n;
    let reserve = 0n;
    let fees = 0n;
    let sequence = 1n;

    for (const step of raw.history) {
        assert.equal(BigInt(step.sequence), sequence, `History sequence mismatch at ${JSON.stringify(step)}`);
        const amount = BigInt(step.amount);
        const limit = BigInt(step.limit);
        if (step.side === 'buy') {
            const res = quoteBuy(supply, amount);
            assert.ok(res, `Buy quote returned null for ${JSON.stringify(step)}`);
            assert.ok(res.total <= limit, `Buy limit exceeded for ${JSON.stringify(step)}`);
            assert.equal(res.total, BigInt(step.total));
            available -= res.total;
            units += amount;
            supply += amount;
            reserve += res.gross;
            fees += res.fee;
        } else {
            const res = quoteSell(supply, amount);
            assert.ok(res, `Sell quote returned null for ${JSON.stringify(step)}`);
            assert.ok(res.net >= limit, `Sell limit violated for ${JSON.stringify(step)}`);
            assert.equal(res.net, BigInt(step.total));
            available += res.net;
            units -= amount;
            supply -= amount;
            reserve -= res.gross;
            fees += res.fee;
        }
        sequence += 1n;
        assert.equal(available, BigInt(step.available), `History available mismatch at seq ${step.sequence}`);
        assert.equal(units, BigInt(step.units), `History units mismatch at seq ${step.sequence}`);
        assert.equal(supply, BigInt(step.supply), `History supply mismatch at seq ${step.sequence}`);
        assert.equal(reserve, BigInt(step.reserve), `History reserve mismatch at seq ${step.sequence}`);
        assert.equal(reserve, reserveForSupply(supply), `History reserve integral mismatch at seq ${step.sequence}`);
        assert.equal(fees, BigInt(step.fees), `History fees mismatch at seq ${step.sequence}`);
        assert.equal(available + reserve + fees, INITIAL_GRANT, `History conservation mismatch at seq ${step.sequence}`);
    }

    return {
        verified: true,
        quotesChecked: raw.quotes.length,
        historyStepsChecked: raw.history.length,
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { values } = parseArgs({
        options: {
            'rpc-url': { type: 'string', default: process.env.SCOUT_RPC_URL ?? 'http://127.0.0.1:18899' },
            idl: { type: 'string', default: process.env.SCOUT_IDL ?? '' },
            'upgrade-authority-keypair': { type: 'string', default: process.env.SCOUT_UPGRADE_AUTHORITY_KEYPAIR ?? '' },
            vectors: { type: 'string', default: process.env.SCOUT_VECTORS ?? '' },
            'snapshot-out': { type: 'string', default: '' },
        },
    });

    if (!values.idl) {
        console.error('Missing --idl <path-to-generated-scout_game.json>');
        process.exit(2);
    }
    if (!values['upgrade-authority-keypair']) {
        console.error('Missing --upgrade-authority-keypair <path-to-ephemeral-keypair.json>');
        process.exit(2);
    }

    const vectorsResult = values.vectors ? verifyPublishedVectors(values.vectors) : null;

    const { idl, idlSha256 } = loadIdl(values.idl);
    const secret = JSON.parse(readFileSync(values['upgrade-authority-keypair'], 'utf8'));
    const upgradeAuthority = Keypair.fromSecretKey(Uint8Array.from(secret));

    const client = createGameClient({
        idl,
        idlSha256,
        rpcUrl: values['rpc-url'],
        upgradeAuthority,
    });

    // Fail closed on public clusters BEFORE any airdrop or transaction.
    const liveGenesis = await client.connection.getGenesisHash();
    assertLocalGenesisHash(liveGenesis);

    const result = await runAcceptance(client);
    const output = vectorsResult ? { ...result, vectors: vectorsResult } : result;

    if (values['snapshot-out']) {
        writeFileSync(values['snapshot-out'], `${JSON.stringify(result.finalSnapshot, null, 2)}\n`, 'utf8');
    }

    console.log(JSON.stringify(output, null, 2));
    process.exit(result.pass ? 0 : 1);
}
