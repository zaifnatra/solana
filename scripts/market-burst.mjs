// Localnet only. Run via bash scripts/market-burst.sh [rounds] [width].
// Measures pre-signed dispatch through confirmed status. Excludes quoting,
// signing, warm-up and reconciliation.
import { accrue, feeMode, loadClient, onePercent, withdraw } from './market-client.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export function workload([rounds = '5', width = '4', ...extra]) {
    assert(!extra.length && /^[1-9]\d*$/.test(rounds) && Number(rounds) <= 20 &&
        /^[1-9]\d*$/.test(width) && Number(width) >= 2 && Number(width) <= 8,
    'Usage: bash scripts/market-burst.sh [rounds 1-20] [width 2-8]');
    return { rounds: Number(rounds), width: Number(width) };
}

export function verify(rows, shared, limitCode) {
    assert(Number.isInteger(limitCode));
    for (const { err } of rows) {
        if (err !== null) assert.deepEqual(err, { InstructionError: [0, { Custom: limitCode }] });
    }
    assert.equal(rows.filter(r => r.err === null).length, shared ? 1 : rows.length);
}

// The worst fee-inclusive price an order of one token can meet when `width` orders
// on the same side race from `supply`: every other order lands first.
export function worstTotal(side, supply, width) {
    const lo = BigInt(side === 'buy' ? supply + width - 1 : supply - width);
    const gross = 500_000n * (2n * lo + 1n);
    const fee = gross * 500n / 10_000n;
    return side === 'buy' ? gross + fee : gross - fee;
}

// Fills on one market must form one unbroken chain of supplies from the quoted one.
export function verifyChain(fills, supply) {
    const step = fills[0]?.isBuy ? 1 : -1;
    const order = fills.map(f => f.supplyBefore).sort((a, b) => step * (a - b));
    assert.deepEqual(order, fills.map((_, i) => supply + step * i), 'Fills skipped or repeated a price');
    for (const f of fills) assert.equal(f.supplyAfter, f.supplyBefore + step);
}

export function summarize(bursts) {
    const rows = bursts.flatMap(b => b.rows);
    const seconds = bursts.reduce((sum, b) => sum + b.elapsedMs, 0) / 1000;
    const times = rows.filter(r => r.err === null).map(r => r.ms).sort((a, b) => a - b);
    const units = rows.filter(r => r.err === null).map(r => r.cu);
    const rank = p => times[Math.ceil(times.length * p) - 1];
    return {
        attempted: rows.length, filled: times.length, priceRejected: rows.length - times.length,
        burstSeconds: seconds, fillsPerActiveSecond: times.length / seconds,
        fillComputeUnits: { min: Math.min(...units), max: Math.max(...units) },
        fillConfirmationMs: { p50: rank(.5), p95: rank(.95), p99: rank(.99), max: times.at(-1) },
    };
}

async function main({ rounds, width }) {
    const require = createRequire(new URL('../staging/package.json', import.meta.url));
    const { Keypair, PublicKey } = require('@solana/web3.js');
    const { BN, EventParser, utils } = require('@coral-xyz/anchor');
    const { createStaging, prepare, launch, STARTUP_SHARE_BPS } = await import('../staging/src/engine.js');
    const idl = JSON.parse(readFileSync(new URL('../engine/target/idl/sol_proj.json', import.meta.url)));
    const binary = readFileSync(new URL('../engine/target/deploy/sol_proj.so', import.meta.url));
    const programSha256 = createHash('sha256').update(binary).digest('hex');
    const s = createStaging({ idl, rpcUrl: 'http://127.0.0.1:8899' });
    const { connection, program, platform } = s;
    const mode = feeMode(idl);
    const accrued = mode === 'accrued';
    assert.equal(Boolean(s.config), accrued, 'Staging and IDL disagree');
    const web = process.env.MTL_WEB_DIR;
    if (web) assert(accrued, 'External client requires accrued fees');
    const client = web && await loadClient(web, s, STARTUP_SHARE_BPS, PublicKey);
    const limitCode = idl.errors.find(e => e.name === 'PriceLimitExceeded').code;
    await prepare(s);
    if (accrued) await s.fund(s.feeWallet, 1);
    const traders = Array.from({ length: width }, () => Keypair.generate());
    await Promise.all(traders.map(t => s.fund(t.publicKey, 100)));

    // Settled amounts and compute use come from the ledger, not from the quote.
    const parser = new EventParser(program.programId, program.coder);
    async function settled(signature) {
        let tx;
        for (let i = 0; i < 50 && !tx; i++) {
            tx = await connection.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
            if (!tx) await new Promise(resolve => setTimeout(resolve, 100));
        }
        assert(tx, 'Confirmed transaction is unavailable');
        const events = [...parser.parseLogs(tx.meta.logMessages)].filter(e => e.name === 'tradeExecuted');
        assert.equal(events.length, 1, 'Expected one trade event');
        const e = events[0].data;
        return {
            cu: tx.meta.computeUnitsConsumed, isBuy: e.isBuy,
            totalLamports: BigInt(e.totalLamports.toString()), feeLamports: BigInt(e.feeLamports.toString()),
            supplyBefore: e.supplyBefore.toNumber(), supplyAfter: e.supplyAfter.toNumber(),
        };
    }

    // `tolerant` orders accept the worst price of their burst, so all of them must fill.
    async function benchmark(shared, tolerant = false, initialHolding = null) {
        // Two equal orders at supply 98 or 100 straddle the 1% threshold.
        const probe = initialHolding !== null;
        const participants = probe ? traders.slice(0, 2) : traders;
        const expectOne = probe ? initialHolding === 49 : shared && !tolerant;
        const markets = await Promise.all(Array.from({ length: shared ? 1 : width }, async () => {
            const artist = Keypair.generate();
            await s.fund(artist.publicKey, 1);
            const registration = accrued ? await launch(s, artist) : await s.register(artist);
            assert(registration.ok, registration.error);
            return {
                artist: artist.publicKey, controller: artist, ...s.pdas(artist.publicKey),
                startupFees: 0, platformFees: 0,
            };
        }));
        // Setup and liquidation are not measured. Only separate markets may overlap,
        // because each order in a shared market changes the next exact quote.
        async function each(items, run) {
            if (!shared) return Promise.all(items.map(run));
            for (const item of items) await run(item);
        }
        // Even a trader who loses every buy can sell in every round.
        const orders = participants.map((trader, i) => {
            const market = markets[shared ? 0 : i];
            const ata = utils.token.associatedAddress({ mint: market.mint, owner: trader.publicKey });
            return { trader, market, ata, held: initialHolding ?? (rounds + 1) };
        });
        let fees = accrued ? 0 : await connection.getBalance(platform);
        function recordFee(market, quote) {
            if (accrued) accrue(market, quote.feeLamports, STARTUP_SHARE_BPS);
            else fees += Number(quote.feeLamports);
        }
        await each(orders, async o => {
            const quote = await s.quote('buy', o.market.artist, o.held);
            const warm = await s.buy(o.trader, o.market.artist, o.held, { quote });
            recordFee(o.market, quote);
            assert(warm.ok, warm.error);
            o.balance = await connection.getBalance(o.trader.publicKey);
        });
        async function reconcile() {
            for (const market of markets) {
                const supply = orders.filter(o => o.market === market).reduce((n, o) => n + o.held, 0);
                const state = await s.state(market.artist);
                assert.equal(state.supply, supply);
                assert.equal(state.reserveExcess, 500_000 * supply ** 2);
                if (accrued) {
                    assert.equal(state.platformFees, market.platformFees);
                    assert.equal(state.startupFees, market.startupFees);
                    if (client) await client.read(market, supply);
                } else {
                    assert.equal(state.platformLamports, fees);
                }
                assert.equal((await connection.getTokenSupply(market.mint)).value.amount, String(supply));
            }
            for (const o of orders) {
                assert.equal((await connection.getTokenAccountBalance(o.ata)).value.amount, String(o.held));
                assert.equal(await connection.getBalance(o.trader.publicKey), o.balance);
            }
        }
        await reconcile();
        const samples = { buy: [], sell: [] };
        for (let round = 0; round < (probe ? 1 : rounds); round++) {
            for (const side of ['buy', 'sell']) {
                const quotes = await Promise.all(markets.map(m => s.quote(side, m.artist, 1)));
                const supply = shared ? orders.reduce((n, o) => n + o.held, 0) : null;
                const limits = quotes.map(q => {
                    const total = BigInt(q.totalLamports);
                    if (probe) return onePercent(total, side);
                    return tolerant ? worstTotal(side, supply, width) : total;
                });
                const block = await connection.getLatestBlockhash();
                const wires = await Promise.all(orders.map(async ({ trader, market, ata }, i) => {
                    const q = quotes[shared ? 0 : i];
                    const limit = limits[shared ? 0 : i];
                    const args = [new BN(1), new BN(limit.toString()), new BN(q.expiresAt)];
                    const buy = side === 'buy';
                    const method = buy ? program.methods.buyTokenBounded(...args) : program.methods.sellTokenBounded(...args);
                    const tx = await method.accountsPartial({
                        [buy ? 'buyer' : 'seller']: trader.publicKey, artistProfile: market.profile,
                        tokenMint: market.mint, userTokenAccount: ata,
                        ...(accrued ? { config: s.config } : { platformWallet: platform }),
                    }).transaction();
                    // Only Anchor uses the synthetic worst-of-burst bound.
                    if (client && !tolerant) {
                        assert.equal(tx.instructions.length, 1);
                        tx.instructions[0] = client.instruction(market, trader.publicKey, side, q, tx.instructions[0], probe);
                    }
                    tx.feePayer = trader.publicKey;
                    tx.recentBlockhash = block.blockhash;
                    tx.sign(trader);
                    const { value: fee } = await connection.getFeeForMessage(tx.compileMessage());
                    assert(Number.isSafeInteger(fee), 'Missing network fee');
                    return { wire: tx.serialize(), fee };
                }));
                const start = performance.now();
                const rows = await Promise.all(wires.map(async ({ wire }) => {
                    const signature = await connection.sendRawTransaction(wire, { skipPreflight: true });
                    const { value } = await connection.confirmTransaction({ ...block, signature }, 'confirmed');
                    return { signature, err: value.err, ms: performance.now() - start };
                }));
                samples[side].push({ rows, elapsedMs: performance.now() - start });
                verify(rows, expectOne, limitCode);
                const fills = await Promise.all(rows.map(r => r.err === null ? settled(r.signature) : null));
                fills.forEach((fill, i) => {
                    if (!fill) return;
                    rows[i].cu = fill.cu;
                    const { isBuy, totalLamports } = fill;
                    assert.equal(isBuy, side === 'buy');
                    if (!tolerant && !probe) return assert.equal(totalLamports, BigInt(quotes[shared ? 0 : i].totalLamports));
                    const worst = limits[shared ? 0 : i];
                    assert.equal(totalLamports, worstTotal(side, fill.supplyBefore, 1));
                    assert(isBuy ? totalLamports <= worst : totalLamports >= worst, 'Filled past the signed limit');
                });
                if (shared) verifyChain(fills.filter(Boolean), supply);
                rows.forEach(({ err }, i) => {
                    orders[i].balance -= wires[i].fee;
                    if (err !== null) return;
                    orders[i].balance += (side === 'buy' ? -1 : 1) * Number(fills[i].totalLamports);
                    orders[i].held += side === 'buy' ? 1 : -1;
                    recordFee(orders[i].market, fills[i]);
                });
                await reconcile();
            }
        }
        await each(orders, async o => {
            const quote = await s.quote('sell', o.market.artist, o.held);
            const close = await s.sell(o.trader, o.market.artist, o.held, { quote });
            assert(close.ok, close.error);
            // The staging operator pays the network fee for liquidation.
            o.balance += Number(quote.totalLamports);
            recordFee(o.market, quote);
            o.held = 0;
        });
        await reconcile();
        if (accrued) {
            for (const market of markets) await withdraw(s, market);
            await reconcile();
        }
        return { buy: summarize(samples.buy), sell: summarize(samples.sell) };
    }
    const clientTolerance = client ? {
        bps: 100,
        outside: await benchmark(true, false, 49),
        inside: await benchmark(true, false, 50),
    } : undefined;
    const sameMarket = await benchmark(true);
    const sameMarketTolerant = await benchmark(true, true);
    const distinctMarkets = await benchmark(false);
    console.log(JSON.stringify({
        localnet: true, programSha256, mode, client: client ? 'external' : 'anchor',
        rounds, width, clientTolerance, sameMarket, sameMarketTolerant, distinctMarkets,
    }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    await main(workload(process.argv.slice(2)));
}
