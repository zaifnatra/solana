// The optional consumer sees public keys and local account data only.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function feeMode(idl) {
    const modes = ['buy', 'sell'].map(side => {
        const ix = idl.instructions.find(i => i.name === side + '_token_bounded');
        const config = ix?.accounts.find(a => a.name === 'config');
        const wallet = ix?.accounts.find(a => a.name === 'platform_wallet');
        if (config && !config.writable && !wallet) return 'accrued';
        if (wallet?.writable && !config) return 'direct';
        throw new Error('Unrecognized bounded trade accounts');
    });
    assert.equal(modes[0], modes[1], 'Inconsistent fee accounts');
    return modes[0];
}

export function accrue(market, fee, share) {
    const startup = Number(BigInt(fee) * BigInt(share) / 10_000n);
    market.startupFees += startup;
    market.platformFees += Number(fee) - startup;
}

export async function withdraw(s, market) {
    const { artist, controller, startupFees, platformFees } = market;
    const balance = key => s.connection.getBalance(key);
    const platformBefore = await balance(s.feeWallet);
    const startupBefore = await balance(artist);
    const platform = await s.collectPlatformFees(artist);
    assert(platform.ok, platform.error);
    const startup = await s.claimStartupFees(artist, artist, controller);
    assert(startup.ok, startup.error);
    assert.equal(await balance(s.feeWallet), platformBefore + platformFees);
    assert.equal(await balance(artist), startupBefore + startupFees);
    market.platformFees = market.startupFees = 0;
}

export function checkInstruction(actual, expected) {
    const layout = ix => ({
        program: ix.programId.toBase58(),
        accounts: ix.keys.map(k => [k.pubkey.toBase58(), k.isWritable, k.isSigner]),
        data: Buffer.from(ix.data).toString('hex'),
    });
    assert.deepEqual(layout(actual), layout(expected), 'Client instruction differs from Anchor');
}

export function onePercent(total, side) {
    const slack = total / 100n;
    return side === 'buy' ? total + slack : total - slack;
}

export async function loadClient(web, s, share, PublicKey) {
    const api = await import(pathToFileURL(resolve(web, 'src/devnet/client.js')).href);
    const manifest = { program: s.program.programId, config: s.config };
    const describe = ({ artist, profile, mint }) => {
        const [, bump] = PublicKey.findProgramAddressSync([Buffer.from('artist'), artist.toBuffer()], manifest.program);
        return { authority: artist, profile, mint, bump };
    };
    return {
        async read(market, supply) {
            const view = await api.readMarket(s.connection, manifest, describe(market));
            assert.equal(view.supply, BigInt(supply));
            assert.equal(view.reserve, 500_000n * BigInt(supply) ** 2n);
            assert.equal(view.startupFees, BigInt(market.startupFees));
            assert.equal(view.startupShareBps, share);
            assert.equal(api.buyBlocked(view), null);
            market.clientSupply = view.supply;
        },
        instruction(market, wallet, side, q, expected, useTolerance) {
            const quote = api.curveQuote(market.clientSupply, 1n, side);
            assert.equal(quote.gross, BigInt(q.grossLamports));
            assert.equal(quote.fee, BigInt(q.feeLamports));
            assert.equal(quote.total, BigInt(q.totalLamports));
            if (useTolerance) {
                quote.limit = api.priceLimit(quote.total, side);
                assert.equal(quote.limit, onePercent(quote.total, side));
            }
            const ix = api.tradeInstruction(manifest, describe(market), wallet, side, quote, q.expiresAt);
            checkInstruction(ix, expected);
            return ix;
        },
    };
}
