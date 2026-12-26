import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, verify, workload } from './market-burst.mjs';
import { accrue, checkInstruction, feeMode } from './market-client.mjs';

const filled = { err: null, ms: 10 };
const stale = { err: { InstructionError: [0, { Custom: 6001 }] }, ms: 100 };

test('reject empty, single-trader, excessive and malformed runs', () => {
    assert.deepEqual(workload([]), { rounds: 5, width: 4 });
    assert.deepEqual(workload(['20', '8']), { rounds: 20, width: 8 });
    for (const args of [['0'], ['21'], ['1', '1'], ['1', '9'], ['NaN'], ['2.5'], ['1','2','3']]) {
        assert.throws(() => workload(args));
    }
});

test('only the expected instruction and error count as stale quotes', () => {
    verify([stale, filled, stale], true, 6001);
    verify([filled, filled], false, 6001);
    assert.throws(() => verify([filled, stale], false, 6001));
    assert.throws(() => verify([filled, filled], true, 6001));
    assert.throws(() => verify([stale, stale], true, 6001));
    assert.throws(() => verify([filled, stale], true, 6002));
    assert.throws(() => verify([filled, { err: { InstructionError: [1, { Custom: 6001 }] } }], true, 6001));
    assert.throws(() => verify([filled, { err: 'AccountInUse' }], true, 6001));
});

test('nearest ranks use fills only and throughput uses total burst time', () => {
    const stats = summarize([
        { elapsedMs: 200, rows: [stale, { err: null, ms: 20 }] },
        { elapsedMs: 300, rows: [filled, stale] },
    ]);
    assert.deepEqual(stats, {
        attempted: 4, filled: 2, priceRejected: 2, burstSeconds: 0.5, fillsPerActiveSecond: 4,
        fillConfirmationMs: { p50: 10, p95: 20, p99: 20, max: 20 },
    });
});

test('buy and sell must use the same recognized fee account model', () => {
    const idl = (buy, sell = buy) => ({ instructions: [
        { name: 'buy_token_bounded', accounts: buy },
        { name: 'sell_token_bounded', accounts: sell },
    ] });
    const direct = [{ name: 'platform_wallet', writable: true }];
    const accrued = [{ name: 'config' }];
    assert.equal(feeMode(idl(direct)), 'direct');
    assert.equal(feeMode(idl(accrued)), 'accrued');
    assert.throws(() => feeMode(idl(direct, accrued)));
    assert.throws(() => feeMode(idl([...direct, ...accrued])));
    assert.throws(() => feeMode(idl([{ name: 'config', writable: true }])));
    assert.throws(() => feeMode(idl([])));
});

test('fractional shares round down separately per fill', () => {
    const market = { platformFees: 0, startupFees: 0 };
    accrue(market, '3', 5000);
    accrue(market, '3', 5000);
    assert.deepEqual(market, { platformFees: 4, startupFees: 2 });
});

test('reject changed client bytes, account order, permissions or program before signing', () => {
    const key = value => ({ toBase58: () => value });
    const keys = ['a', 'b'].map(pubkey => ({ pubkey: key(pubkey), isWritable: true, isSigner: false }));
    const ix = { programId: key('program'), data: Buffer.from([42]), keys };
    checkInstruction({ ...ix, data: Uint8Array.of(42) }, ix);
    for (const change of [
        { programId: key('other') }, { data: Buffer.from([41]) }, { keys: [...keys].reverse() },
        { keys: [{ ...keys[0], isSigner: true }, keys[1]] },
        { keys: [keys[0], { ...keys[1], isWritable: false }] },
    ]) assert.throws(() => checkInstruction({ ...ix, ...change }, ix));
});
