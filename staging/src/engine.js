// Staging client for the on-chain engine. Runs in the browser (UI) and in Node (scenario CLI).
// It reads everything from the IDL that `anchor build` writes to engine/target/idl/.
import { Buffer } from 'buffer';
import * as anchor from '@coral-xyz/anchor';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';

// Node 22 CJS interop misses some named exports (BN). Fall back to the default export.
const { BN, Program, AnchorProvider, utils } = anchor.BN ? anchor : anchor.default;

// Public, throwaway key for the local validator only: run.sh makes it the program's
// upgrade authority so that the staging setup can create the platform configuration.
export const localAdmin = () => Keypair.fromSeed(new Uint8Array(32).fill(42));
const UPGRADEABLE_LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
export const STARTUP_SHARE_BPS = 5_000;
export const MAX_SUPPLY = 100_000;

export const keypairWallet = (kp) => ({
    publicKey: kp.publicKey,
    async signTransaction(tx) {
        'version' in tx ? tx.sign([kp]) : tx.partialSign(kp);
        return tx;
    },
    async signAllTransactions(txs) {
        return Promise.all(txs.map((tx) => this.signTransaction(tx)));
    },
});

/**
 * The operator keypair pays all transaction fees. Buyers and artists sign only
 * for their own accounts, so reserve and fee deltas are clean curve numbers.
 */
export function createStaging({ idl, rpcUrl, operator = Keypair.generate() }) {
    const connection = new Connection(rpcUrl, 'confirmed');
    const provider = new AnchorProvider(connection, keypairWallet(operator), { commitment: 'confirmed' });
    const program = new Program(idl, provider);
    const admin = localAdmin();
    const guardian = Keypair.generate();
    const feeWallet = Keypair.generate().publicKey;
    const config = PublicKey.findProgramAddressSync([Buffer.from('config')], program.programId)[0];
    const programData = PublicKey.findProgramAddressSync([program.programId.toBuffer()], UPGRADEABLE_LOADER)[0];

    const pdas = (artist) => ({
        profile: PublicKey.findProgramAddressSync([Buffer.from('artist'), artist.toBuffer()], program.programId)[0],
        mint: PublicKey.findProgramAddressSync([Buffer.from('mint'), artist.toBuffer()], program.programId)[0],
    });

    async function fund(pubkey, sol) {
        const sig = await connection.requestAirdrop(pubkey, sol * LAMPORTS_PER_SOL);
        await connection.confirmTransaction({ signature: sig, ...(await connection.getLatestBlockhash()) });
    }

    // Reads compute units and lamport deltas from the confirmed transaction.
    async function measure(action, amount, artist, run) {
        const { profile } = pdas(artist);
        let sig;
        try {
            sig = await run();
            let tx;
            for (let attempt = 0; attempt < 20 && !tx; attempt++) {
                tx = await connection.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
                if (!tx) await new Promise((resolve) => setTimeout(resolve, 100));
            }
            if (!tx) throw new Error('Confirmed transaction details unavailable; inspect the signature before retrying');
            if (tx.meta.err) throw new Error(`Transaction failed: ${JSON.stringify(tx.meta.err)}`);
            const keys = tx.transaction.message.staticAccountKeys ?? tx.transaction.message.accountKeys;
            const delta = (pk) => {
                const i = keys.findIndex((k) => k.equals(pk));
                return i < 0 ? 0 : tx.meta.postBalances[i] - tx.meta.preBalances[i];
            };
            return { ok: true, action, amount, sig, cu: tx.meta.computeUnitsConsumed, profileDelta: delta(profile) };
        } catch (e) {
            return { ok: false, action, amount, ...(sig ? { sig } : {}), error: e.error?.errorCode?.code ?? e.message };
        }
    }

    const register = (artistKp) =>
        measure('register', 0, artistKp.publicKey, () => {
            const { profile, mint } = pdas(artistKp.publicKey);
            return program.methods.registerArtist()
                .accountsPartial({ authority: artistKp.publicKey, artistProfile: profile, tokenMint: mint })
                .signers([artistKp]).rpc();
        });

    // Every privileged call takes its signer explicitly, so tests can pass a wrong one.
    const call = (action, artist, builder, signer) =>
        measure(action, 0, artist, () => builder.signers(signer ? [signer] : []).rpc());
    const marketOf = (artist) => pdas(artist).profile;

    const setMarket = (artist, { enabled = true, maxSupply = MAX_SUPPLY, signer = admin } = {}) =>
        call('setMarket', artist, program.methods.setMarket(enabled, new BN(maxSupply))
            .accountsPartial({ admin: signer.publicKey, config, artistProfile: marketOf(artist) }), signer);
    const setBuysPaused = (paused, signer = admin) =>
        call('setBuysPaused', admin.publicKey, program.methods.setBuysPaused(paused)
            .accountsPartial({ authority: signer.publicKey, config }), signer);
    const updateConfig = ({ share = STARTUP_SHARE_BPS, wallet = feeWallet, signer = admin } = {}) =>
        call('updateConfig', admin.publicKey, program.methods.updateConfig(guardian.publicKey, wallet, share)
            .accountsPartial({ admin: signer.publicKey, config }), signer);
    const proposeAdmin = (next, signer = admin) =>
        call('proposeAdmin', admin.publicKey, program.methods.proposeAdmin(next)
            .accountsPartial({ admin: signer.publicKey, config }), signer);
    const acceptAdmin = (signer) =>
        call('acceptAdmin', admin.publicKey, program.methods.acceptAdmin()
            .accountsPartial({ pendingAdmin: signer.publicKey, config }), signer);
    const initializeConfig = (signer = admin) =>
        call('initializeConfig', admin.publicKey, program.methods
            .initializeConfig(signer.publicKey, guardian.publicKey, feeWallet, STARTUP_SHARE_BPS)
            .accountsPartial({ upgradeAuthority: signer.publicKey, config, program: program.programId, programData }), signer);
    const setController = (artist, controller, signer) =>
        call('setController', artist, program.methods.setController(controller)
            .accountsPartial({ authority: signer.publicKey, config, artistProfile: marketOf(artist) }), signer);
    const setPayoutWallet = (artist, wallet, signer) =>
        call('setPayoutWallet', artist, program.methods.setPayoutWallet(wallet)
            .accountsPartial({ controller: signer.publicKey, artistProfile: marketOf(artist) }), signer);
    const claimStartupFees = (artist, wallet, signer) =>
        call('claimStartupFees', artist, program.methods.claimStartupFees()
            .accountsPartial({ controller: signer.publicKey, artistProfile: marketOf(artist), payoutWallet: wallet }), signer);
    const collectPlatformFees = (artist, wallet = feeWallet) =>
        call('collectPlatformFees', artist, program.methods.collectPlatformFees()
            .accountsPartial({ config, artistProfile: marketOf(artist), feeWallet: wallet }));

    async function chainTime() {
        const clock = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY);
        if (!clock || clock.data.length < 40) throw new Error('Chain clock is unavailable');
        return Number(clock.data.readBigInt64LE(32));
    }

    async function quote(action, artist, amount) {
        if (action !== 'buy' && action !== 'sell') throw new Error('Unknown trade side');
        const { profile } = pdas(artist);
        const [account, timestamp] = await Promise.all([
            program.account.artistProfile.fetch(profile), chainTime(),
        ]);
        const supply = BigInt(account.tokenSupply.toString());
        const quantity = BigInt(amount);
        const next = action === 'buy' ? supply + quantity : supply - quantity;
        if (next < 0n) throw new Error('Insufficient curve supply');
        const gross = 1_000_000n * (action === 'buy' ? next * next - supply * supply : supply * supply - next * next) / 2n;
        const fee = gross * 500n / 10_000n;
        return {
            grossLamports: gross.toString(), feeLamports: fee.toString(),
            totalLamports: (action === 'buy' ? gross + fee : gross - fee).toString(),
            expiresAt: timestamp + 30,
        };
    }

    // Optional quote/account overrides are used by local-validator adversarial tests.
    // The program, not this preview, enforces price limits, expiry, and ownership.
    const trade = (action) => (userKp, artist, amount, options = {}) =>
        measure(action, amount, artist, async () => {
            const { profile, mint } = pdas(artist);
            const accounts = {
                artistProfile: profile,
                tokenMint: mint,
                userTokenAccount: utils.token.associatedAddress({ mint, owner: userKp.publicKey }),
                config,
                ...options.accounts,
            };
            const limit = options.quote ?? await quote(action, artist, amount);
            const args = [new BN(String(amount)), new BN(limit.totalLamports), new BN(limit.expiresAt)];
            const method = action === 'buy'
                ? program.methods.buyTokenBounded(...args).accountsPartial({ buyer: userKp.publicKey, ...accounts })
                : program.methods.sellTokenBounded(...args).accountsPartial({ seller: userKp.publicKey, ...accounts });
            return method.signers([userKp]).rpc({ skipPreflight: options.skipPreflight ?? false });
        });

    async function holdings(artist, owner) {
        const ata = utils.token.associatedAddress({ mint: pdas(artist).mint, owner });
        const bal = await connection.getTokenAccountBalance(ata).catch(() => null);
        return bal ? Number(bal.value.amount) : 0;
    }

    // reserveExcess = lamports above rent and unpaid fees. It must equal what selling
    // every outstanding token would refund, and be 0 when supply is 0.
    async function state(artist) {
        const { profile } = pdas(artist);
        const info = await connection.getAccountInfo(profile);
        if (!info) return null;
        const account = program.coder.accounts.decode('artistProfile', info.data);
        const rentMin = await connection.getMinimumBalanceForRentExemption(info.data.length);
        const platformFees = account.platformFees.toNumber();
        const startupFees = account.startupFees.toNumber();
        const supply = account.tokenSupply.toNumber();
        return {
            supply, platformFees, startupFees,
            reserveExcess: info.lamports - rentMin - platformFees - startupFees,
            reserveOwed: Number(500_000n * BigInt(supply) ** 2n),
            controller: account.controller, payoutWallet: account.payoutWallet,
        };
    }

    async function programDeployed() {
        const info = await connection.getAccountInfo(program.programId).catch(() => null);
        return Boolean(info?.executable);
    }

    return {
        connection, program, operator, admin, guardian, feeWallet, config, programData, pdas, fund, register,
        programDeployed, initializeConfig, updateConfig, proposeAdmin, acceptAdmin, setBuysPaused, setMarket,
        setController, setPayoutWallet, claimStartupFees, collectPlatformFees,
        buy: trade('buy'), sell: trade('sell'), quote, chainTime, holdings, state,
    };
}

/**
 * Funds the operator and the local admin, and creates the platform configuration.
 * A later session on the same validator points the fee wallet at its own.
 */
export async function prepare(s) {
    await s.fund(s.operator.publicKey, 10);
    await s.fund(s.admin.publicKey, 10);
    const exists = await s.connection.getAccountInfo(s.config);
    const result = await (exists ? s.updateConfig() : s.initializeConfig());
    if (!result.ok) throw new Error(`Platform configuration failed: ${result.error}`);
}

/** Registers a startup and opens its market. */
export async function launch(s, artist, options) {
    const registered = await s.register(artist);
    if (!registered.ok) return registered;
    const opened = await s.setMarket(artist.publicKey, options);
    return opened.ok ? registered : opened;
}

// Small seeded PRNG, so two runs with the same seed make the same trades.
function rng(seed) {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const stats = (rows) => {
    const cu = rows.filter((r) => r.ok).map((r) => r.cu);
    return { count: rows.length, failed: rows.filter((r) => !r.ok).length, cuAvg: cu.length ? Math.round(cu.reduce((a, b) => a + b, 0) / cu.length) : 0, cuMax: Math.max(0, ...cu) };
};

/**
 * Registers a new artist, makes `trades` random buys and sells, then every
 * buyer sells everything and both fee shares are withdrawn. Pass = no failed trade, the
 * reserve exact after every trade, supply 0, and the market back to its rent minimum.
 */
export async function runScenario(s, { trades = 50, buyers = 3, maxAmount = 20, seed = 1, onStep = () => {} } = {}) {
    const rand = rng(seed);
    const artist = Keypair.generate();
    const users = Array.from({ length: buyers }, () => Keypair.generate());
    await prepare(s);
    for (const kp of [artist, ...users]) await s.fund(kp.publicKey, 1000);

    const log = [];
    const step = (row) => { log.push(row); onStep(row, log); };
    step(await launch(s, artist));
    let reserveAlwaysExact = true;
    const checkReserve = async () => {
        const now = await s.state(artist.publicKey);
        if (now.reserveExcess !== now.reserveOwed) reserveAlwaysExact = false;
    };
    const held = users.map(() => 0);

    for (let i = 0; i < trades; i++) {
        const u = Math.floor(rand() * users.length);
        const sell = held[u] > 0 && rand() < 0.4;
        const amount = 1 + Math.floor(rand() * (sell ? held[u] : maxAmount));
        const row = await s[sell ? 'sell' : 'buy'](users[u], artist.publicKey, amount);
        if (row.ok) held[u] += sell ? -amount : amount;
        step(row);
        await checkReserve();
    }
    for (const [u, kp] of users.entries()) {
        while (held[u] > 0) {
            const amount = Math.min(held[u], 10_000);
            const row = await s.sell(kp, artist.publicKey, amount);
            step(row);
            await checkReserve();
            if (!row.ok) break;
            held[u] -= amount;
        }
    }

    const earned = await s.state(artist.publicKey);
    step(await s.collectPlatformFees(artist.publicKey));
    step(await s.claimStartupFees(artist.publicKey, artist.publicKey, artist));
    const end = await s.state(artist.publicKey);
    const checks = {
        noFailedTrades: log.every((r) => r.ok),
        reserveAlwaysExact,
        supplyIsZero: end?.supply === 0,
        reserveDrained: end?.reserveExcess === 0,
        feesPaidOut: earned.platformFees > 0 && earned.startupFees > 0 && end.platformFees === 0 && end.startupFees === 0,
    };
    return {
        seed, trades, buyers, maxAmount,
        pass: Object.values(checks).every(Boolean),
        checks,
        register: stats(log.filter((r) => r.action === 'register')),
        buy: stats(log.filter((r) => r.action === 'buy')),
        sell: stats(log.filter((r) => r.action === 'sell')),
        platformFees: earned.platformFees,
        startupFees: earned.startupFees,
        errors: log.filter((r) => !r.ok).map((r) => `${r.action} ${r.amount}: ${r.error}`),
    };
}
