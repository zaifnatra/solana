// CLI entrypoint for the Scout local-validator acceptance harness.
// Usage: node src/cli.js --rpc-url http://127.0.0.1:18899 --idl <path> --upgrade-authority-keypair <path> [--vectors <path>] [--snapshot-out <path>]
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Keypair } from '@solana/web3.js';
import { loadIdl } from './idl.js';
import { createGameClient } from './client.js';
import { runAcceptance } from './acceptance.js';
import { INITIAL_GRANT, quoteBuy, quoteSell } from './curve.js';

function verifyPublishedVectors(vectorsPath) {
    const raw = JSON.parse(readFileSync(vectorsPath, 'utf8'));
    assert.equal(BigInt(raw.initial_grant), INITIAL_GRANT);
    for (const q of raw.quotes ?? []) {
        const supply = BigInt(q.supply);
        const amount = BigInt(q.amount);
        const res = q.side === 'buy' ? quoteBuy(supply, amount) : quoteSell(supply, amount);
        assert.ok(res, `Curve quote returned null for ${JSON.stringify(q)}`);
        assert.equal(res.gross, BigInt(q.gross), `Gross mismatch for ${JSON.stringify(q)}`);
        assert.equal(res.fee, BigInt(q.fee), `Fee mismatch for ${JSON.stringify(q)}`);
        const total = q.side === 'buy' ? res.total : res.net;
        assert.equal(total, BigInt(q.total), `Total mismatch for ${JSON.stringify(q)}`);
    }
    return { verified: true, quotesChecked: (raw.quotes ?? []).length };
}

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

const result = await runAcceptance(client);
const output = vectorsResult ? { ...result, vectors: vectorsResult } : result;

if (values['snapshot-out']) {
    writeFileSync(values['snapshot-out'], `${JSON.stringify(result.finalSnapshot, null, 2)}\n`, 'utf8');
}

console.log(JSON.stringify(output, null, 2));
process.exit(result.pass ? 0 : 1);
