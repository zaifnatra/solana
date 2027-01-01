// Started by authority-rehearsal.sh, which owns the throwaway chain and its keys.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createStaging } from '../staging/src/engine.js';

const { Keypair, PublicKey } = createRequire(new URL('../staging/package.json', import.meta.url))('@solana/web3.js');
const { REHEARSAL_RUNTIME: runtime, REHEARSAL_RPC: rpc, REHEARSAL_WORK: work, REHEARSAL_IDL, CURRENT_SO, NEXT_SO } = process.env;
assert.match(rpc ?? '', /^http:\/\/127\.0\.0\.1:\d+$/, 'The rehearsal only runs against a local chain');

const load = (name) => Keypair.fromSecretKey(new Uint8Array(JSON.parse(readFileSync(`${work}/${name}.json`))));
const deployer = load('deployer');
const vault = load('vault');
const [admin, nextAdmin, guardian, feeWallet, artist, buyer, stranger] = Array.from({ length: 7 }, () => Keypair.generate());
const s = createStaging({ idl: JSON.parse(readFileSync(REHEARSAL_IDL)), rpcUrl: rpc });
const { program, config, programData, connection } = s;
const programId = program.programId.toBase58();
const checks = [];
const pass = (name) => { checks.push(name); console.error(`ok  ${name}`); };

const cli = (command, args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const solana = (signer, ...args) => cli('solana', ['program', ...args, '--url', rpc, '--keypair', `${work}/${signer}.json`, '--commitment', 'confirmed']);
const fileHash = (path) => cli('solana-verify', ['get-executable-hash', path]);
// Solana Verify reads finalized state, which trails the confirmed transactions sent here.
async function chainHash(kind, address) {
    const slot = await connection.getSlot('confirmed');
    for (let i = 0; await connection.getSlot('finalized') < slot; i++) {
        assert.ok(i < 120, 'The chain stopped finalizing');
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return cli('solana-verify', [`get-${kind}-hash`, address, '--url', rpc]).split('\n').at(-1);
}
// ProgramData layout: u32 tag, u64 slot, u8 option, 32-byte authority.
const upgradeAuthority = async () => {
    const { data } = await connection.getAccountInfo(programData, 'confirmed');
    return data[12] === 1 ? new PublicKey(data.subarray(13, 45)).toBase58() : null;
};
const readConfig = () => program.account.platformConfig.fetch(config, 'confirmed');
const ok = (result, label) => assert.ok(result.ok, `${label}: ${result.error}`);
const denied = (result, error, label) => {
    assert.equal(result.ok, false, `${label} unexpectedly succeeded`);
    assert.equal(result.error, error, label);
};
const attempt = async (builder, signer) => {
    try { await builder.signers([signer]).rpc(); return { ok: true }; }
    catch (e) { return { ok: false, error: e.error?.errorCode?.code ?? e.message }; }
};
const cliDenied = (run, pattern) => assert.throws(run, (e) => {
    assert.match(`${e.stdout}${e.stderr}`, pattern);
    return true;
});
const updateConfig = (signer, next = guardian.publicKey) => attempt(program.methods
    .updateConfig(next, feeWallet.publicKey, 5_000).accountsPartial({ admin: signer.publicKey, config }), signer);

async function surfnet(method, ...params) {
    const response = await fetch(rpc, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const body = await response.json();
    assert.ok(!body.error, `${method}: ${JSON.stringify(body.error)}`);
}

if (runtime === 'surfpool') {
    // The declared program ID has no keypair here, so place it directly, as the validator does at genesis.
    const binary = readFileSync(CURRENT_SO);
    for (let at = 0; at < binary.length; at += 100_000) {
        await surfnet('surfnet_writeProgram', programId, binary.subarray(at, at + 100_000).toString('hex'), at, deployer.publicKey.toBase58());
    }
    await surfnet('surfnet_setProgramAuthority', programId, deployer.publicKey.toBase58());
}
for (const key of [s.operator, deployer, vault, admin, nextAdmin, guardian, feeWallet, artist, buyer, stranger]) {
    await s.fund(key.publicKey, 20);
}

assert.notEqual(fileHash(CURRENT_SO), fileHash(NEXT_SO), 'CURRENT and NEXT must be different builds');
assert.equal(await chainHash('program', programId), fileHash(CURRENT_SO));
pass('deployed hash matches the current artifact');

const initialize = (signer) => attempt(program.methods
    .initializeConfig(admin.publicKey, guardian.publicKey, feeWallet.publicKey, 5_000)
    .accountsPartial({ upgradeAuthority: signer.publicKey, config, program: program.programId, programData }), signer);
denied(await initialize(admin), 'Unauthorized', 'admin initializes');
ok(await initialize(deployer), 'upgrade authority initializes');
pass('only the upgrade authority initializes the configuration');

ok(await s.register(artist), 'register');
ok(await s.setMarket(artist.publicKey, { signer: admin }), 'admin opens the market');
ok(await s.buy(buyer, artist.publicKey, 10), 'buy');
for (const [role, key] of Object.entries({ deployer, guardian, feeWallet, stranger })) {
    denied(await updateConfig(key), 'Unauthorized', `${role} changes configuration`);
    denied(await s.setMarket(artist.publicKey, { signer: key }), 'Unauthorized', `${role} changes a market`);
    denied(await s.proposeAdmin(key.publicKey, key), 'Unauthorized', `${role} proposes an admin`);
}
pass('upgrade, guardian and fee keys hold no admin power');

denied(await s.setBuysPaused(true, feeWallet), 'Unauthorized', 'fee wallet pauses');
ok(await s.setBuysPaused(true, guardian), 'guardian pauses');
denied(await s.buy(buyer, artist.publicKey, 1), 'BuysPaused', 'buy while paused');
ok(await s.sell(buyer, artist.publicKey, 1), 'sell while paused');
denied(await s.setBuysPaused(false, guardian), 'Unauthorized', 'guardian resumes');
ok(await s.setBuysPaused(false, admin), 'admin resumes');
pass('guardian only pauses buying, selling stays open, admin resumes');

const replacement = Keypair.generate();
await s.fund(replacement.publicKey, 1);
ok(await updateConfig(admin, replacement.publicKey), 'admin replaces the guardian');
denied(await s.setBuysPaused(true, guardian), 'Unauthorized', 'replaced guardian pauses');
ok(await updateConfig(admin), 'admin restores the guardian');
pass('admin replaces a guardian');

denied(await s.collectPlatformFees(artist.publicKey, stranger.publicKey), 'InvalidAddress', 'fees to another wallet');
const owed = (await s.state(artist.publicKey)).platformFees;
const before = await connection.getBalance(feeWallet.publicKey, 'confirmed');
ok(await s.collectPlatformFees(artist.publicKey, feeWallet.publicKey), 'collect fees');
assert.equal(await connection.getBalance(feeWallet.publicKey, 'confirmed') - before, owed);
pass('platform fees reach only the configured wallet, without its signature');

ok(await s.proposeAdmin(nextAdmin.publicKey, admin), 'propose');
ok(await s.proposeAdmin(PublicKey.default, admin), 'cancel');
denied(await s.acceptAdmin(nextAdmin), 'Unauthorized', 'accept a cancelled proposal');
ok(await s.proposeAdmin(nextAdmin.publicKey, admin), 'propose again');
denied(await s.acceptAdmin(stranger), 'Unauthorized', 'stranger accepts');
ok(await updateConfig(admin), 'current admin still works before acceptance');
ok(await s.acceptAdmin(nextAdmin), 'accept');
denied(await updateConfig(admin), 'Unauthorized', 'old admin changes configuration');
ok(await updateConfig(nextAdmin), 'new admin works');
pass('admin handover can be cancelled, needs acceptance and removes the old admin');

const state = JSON.stringify([await readConfig(), await s.state(artist.publicKey)]);
solana('deployer', 'set-upgrade-authority', programId, '--upgrade-authority', `${work}/deployer.json`,
    '--new-upgrade-authority', `${work}/vault.json`);
assert.equal(await upgradeAuthority(), vault.publicKey.toBase58());
cliDenied(() => solana('deployer', 'set-upgrade-authority', programId, '--upgrade-authority', `${work}/deployer.json`,
    '--new-upgrade-authority', `${work}/deployer.json`), /authority/i);
pass('upgrade authority moves and the old key cannot take it back');

const buffer = Keypair.generate();
writeFileSync(`${work}/buffer.json`, JSON.stringify([...buffer.secretKey]), { mode: 0o600 });
const bufferId = buffer.publicKey.toBase58();
solana('deployer', 'write-buffer', NEXT_SO, '--buffer', `${work}/buffer.json`, '--use-rpc');
assert.equal(await chainHash('buffer', bufferId), fileHash(NEXT_SO));
pass('buffer hash matches the next artifact before approval');
cliDenied(() => solana('deployer', 'upgrade', bufferId, programId, '--upgrade-authority', `${work}/deployer.json`), /authority/i);
assert.equal(await chainHash('program', programId), fileHash(CURRENT_SO));
pass('old upgrade authority cannot upgrade');

solana('deployer', 'set-buffer-authority', bufferId, '--buffer-authority', `${work}/deployer.json`,
    '--new-buffer-authority', vault.publicKey.toBase58());
solana('vault', 'upgrade', bufferId, programId, '--upgrade-authority', `${work}/vault.json`);
assert.equal(await chainHash('program', programId), fileHash(NEXT_SO));
assert.equal(await connection.getAccountInfo(buffer.publicKey, 'confirmed'), null);
assert.equal(await upgradeAuthority(), vault.publicKey.toBase58());
assert.equal(JSON.stringify([await readConfig(), await s.state(artist.publicKey)]), state);
pass('new authority upgrades; hash matches, state and roles are unchanged');

ok(await s.buy(buyer, artist.publicKey, 1), 'buy after upgrade');
ok(await s.sell(buyer, artist.publicKey, 10), 'sell everything after upgrade');
assert.equal((await s.state(artist.publicKey)).reserveExcess, 0);
pass('trading and full exit work after the upgrade');

console.log(JSON.stringify({ runtime, program: programId, current: fileHash(CURRENT_SO), next: fileHash(NEXT_SO),
    version: await connection.getVersion(), squadsExecuted: false, pass: true, checks }, null, 2));
process.exit(0);
