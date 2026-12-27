// Run with bash scripts/market-burst.sh --launch on a fresh local validator.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStaging, prepare, STARTUP_SHARE_BPS } from '../staging/src/engine.js';
import { checkInstruction, accrue } from './market-client.mjs';

const require = createRequire(new URL('../staging/package.json', import.meta.url));
const { Keypair, PublicKey, Transaction } = require('@solana/web3.js');
const web = process.env.MTL_WEB_DIR;
const client = web && await import(pathToFileURL(resolve(web, 'src/devnet/client.js')).href);
const idl = JSON.parse(readFileSync(new URL('../engine/target/idl/sol_proj.json', import.meta.url)));
const s = createStaging({ idl, rpcUrl: 'http://127.0.0.1:8899' });
const { connection, program, config } = s;
const [founder, trader, controller, recipient] = Array.from({ length: 4 }, () => Keypair.generate());
const authority = founder.publicKey;
const payout = recipient.publicKey;
const { profile, mint } = s.pdas(authority);
const [, bump] = PublicKey.findProgramAddressSync([Buffer.from('artist'), authority.toBuffer()], program.programId);
const market = { authority, profile, mint, bump };
const manifest = { program: program.programId, config };
const fees = { startupFees: 0, platformFees: 0 };
const balance = key => connection.getBalance(key);

async function succeed(promise) {
    const result = await promise;
    assert(result.ok, result.error);
}

async function check(supply, blocked) {
    const state = await s.state(authority);
    assert.equal(state.supply, supply);
    assert.equal(state.reserveExcess, 500_000 * supply ** 2);
    assert.equal(state.startupFees, fees.startupFees);
    assert.equal(state.platformFees, fees.platformFees);
    assert.equal((await connection.getTokenSupply(mint)).value.amount, String(supply));
    if (client) {
        const view = await client.readMarket(connection, manifest, market);
        assert.equal(view.supply, BigInt(supply));
        assert.equal(view.startupFees, BigInt(fees.startupFees));
        assert.equal(Boolean(client.buyBlocked(view)), blocked);
        assert(view.controller.equals(state.controller));
        assert(view.payoutWallet.equals(state.payoutWallet));
    }
}

async function trade(side, amount) {
    const quote = await s.quote(side, authority, amount);
    await succeed(s[side](trader, authority, amount, { quote }));
    accrue(fees, quote.feeLamports, STARTUP_SHARE_BPS);
}

// The operator covers network fees so recipient deltas are exact.
async function feeTransaction(action) {
    const accounts = { controller: controller.publicKey, artistProfile: profile };
    const expected = action === 'claim-fees'
        ? await program.methods.claimStartupFees().accountsPartial({ ...accounts, payoutWallet: payout }).instruction()
        : await program.methods.setPayoutWallet(payout).accountsPartial(accounts).instruction();
    const ix = client ? client.feeInstruction(manifest, market, controller.publicKey, action, payout) : expected;
    checkInstruction(ix, expected);
    return new Transaction().add(ix);
}
const submit = tx => program.provider.sendAndConfirm(tx, [controller]);
async function claim(tx) {
    const before = await balance(payout);
    await submit(tx);
    const paid = await balance(payout) - before;
    assert.equal(paid, fees.startupFees);
    fees.startupFees = 0;
    return paid;
}

await prepare(s);
for (const key of [authority, trader.publicKey, controller.publicKey, payout, s.feeWallet]) await s.fund(key, 1);
await succeed(s.register(founder));
await check(0, true);
assert.equal((await s.buy(trader, authority, 1)).error, 'MarketNotOpen');
await succeed(s.setMarket(authority, { maxSupply: 10 }));
await check(0, false);
await trade('buy', 10);
assert.equal((await s.buy(trader, authority, 1)).error, 'SupplyLimitExceeded');
await check(10, true);
await succeed(s.setController(authority, controller.publicKey, founder));
assert.equal((await s.setPayoutWallet(authority, payout, founder)).error, 'Unauthorized');
await submit(await feeTransaction('set-payout'));
assert((await s.state(authority)).payoutWallet.equals(payout));

const preview = fees.startupFees;
const pending = await feeTransaction('claim-fees');
await trade('sell', 1);
await check(9, false);
const first = await claim(pending);
assert(first > preview);
assert.equal((await s.claimStartupFees(authority, payout, controller)).error, 'NothingToClaim');
await check(9, false);

await succeed(s.setMarket(authority, { enabled: false, maxSupply: 10 }));
assert.equal((await s.buy(trader, authority, 1)).error, 'MarketNotOpen');
await trade('sell', 9);
await check(0, true);
assert.equal((await connection.getTokenAccountBalance(
    require('@coral-xyz/anchor').utils.token.associatedAddress({ mint, owner: trader.publicKey }),
)).value.amount, '0');
const final = await claim(await feeTransaction('claim-fees'));
const platformBefore = await balance(s.feeWallet);
await succeed(s.collectPlatformFees(authority));
const platform = await balance(s.feeWallet) - platformBefore;
assert.equal(platform, fees.platformFees);
fees.platformFees = 0;
await check(0, true);
console.log(JSON.stringify({ pass: true, localnet: true, client: client ? 'external' : 'anchor',
    lamports: { preview, first, final, platform }, supply: 0, reserve: 0 }));
