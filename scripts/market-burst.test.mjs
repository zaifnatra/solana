import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, verify, workload } from './market-burst.mjs';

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
