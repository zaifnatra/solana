// CLI entrypoint for the Scout local-validator acceptance harness.
// Usage: node src/cli.js --rpc-url http://127.0.0.1:18899 --idl <path> --upgrade-authority-keypair <path> [--snapshot-out <path>]
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Keypair } from '@solana/web3.js';
import { loadIdl } from './idl.js';
import { createGameClient } from './client.js';
import { runAcceptance } from './acceptance.js';

const { values } = parseArgs({
    options: {
        'rpc-url': { type: 'string', default: process.env.SCOUT_RPC_URL ?? 'http://127.0.0.1:18899' },
        idl: { type: 'string', default: process.env.SCOUT_IDL ?? '' },
        'upgrade-authority-keypair': { type: 'string', default: process.env.SCOUT_UPGRADE_AUTHORITY_KEYPAIR ?? '' },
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

if (values['snapshot-out']) {
    writeFileSync(values['snapshot-out'], `${JSON.stringify(result.finalSnapshot, null, 2)}\n`, 'utf8');
}

console.log(JSON.stringify(result, null, 2));
process.exit(result.pass ? 0 : 1);
