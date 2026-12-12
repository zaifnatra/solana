// Pending paper orders survive token changes (issue #20, docs/PROFILES_PLAN.md "Pending orders at sign-in").
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { placeOrder, readPending, readPendingRecord, savePending, sendPending } from '../src/engine/index.js';
import { memoryStorage } from './devnet-fixtures.mjs';

const tokenA = 'a'.repeat(64);
const tokenB = 'b'.repeat(64);
const order = {
  symbol: 'KINJI',
  side: 'buy',
  quantity: 2,
  limit_lamports: 2100000,
  expires_at: 4102444800,
  idempotency_key: '6f1f8a52-58c4-4c1b-9a43-1c4c1f2f7a10',
};
const receipt = { ...order, id: 'receipt-id', gross_lamports: 2000000, fee_lamports: 100000, total_lamports: 2100000, created_at: 100 };
const moved = (accountId) => Response.json({ error: 'This account now uses sign-in', code: 'token_moved', account_id: accountId }, { status: 401 });

const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
after(() => { if (original) Object.defineProperty(globalThis, 'sessionStorage', original); else delete globalThis.sessionStorage; });
beforeEach(() => { Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, writable: true, value: memoryStorage() }); });

function recordFetch(t, respond) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, auth: init.headers.Authorization, body: init.body });
    return respond(calls.length, init);
  });
  return calls;
}

test('a pending order stays visible after the token changes', () => {
  savePending(tokenA, order, 'acct-1');
  assert.deepEqual(readPending(tokenB), order, 'not hidden behind the new token');
  assert.deepEqual(readPending(''), order, 'not hidden when signed out');
  assert.deepEqual(readPendingRecord(tokenB), { order, token: tokenA, account_id: 'acct-1' });
  savePending(tokenB, null);
  assert.equal(readPending(tokenA), null, 'cleared once the result is known');
});

test('token A moved to B for the same account: recovery replays the exact original body with B', async (t) => {
  savePending(tokenA, order, 'acct-1');
  const sent = JSON.stringify(order);
  const calls = recordFetch(t, (n) => (n === 1 ? moved('acct-1') : Response.json(receipt)));
  const result = await sendPending(readPendingRecord(tokenB), { token: tokenB, accountId: 'acct-1', place: placeOrder });
  assert.deepEqual(result, receipt);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.auth), [`Bearer ${tokenA}`, `Bearer ${tokenB}`]);
  assert.ok(calls.every((c) => c.body === sent), 'both requests carry the exact original body and idempotency key');
});

test('the account id stored with the order is used when the 401 omits it', async (t) => {
  savePending(tokenA, order, 'acct-1');
  const calls = recordFetch(t, (n) => (n === 1 ? Response.json({ error: 'moved', code: 'token_moved' }, { status: 401 }) : Response.json(receipt)));
  assert.deepEqual(await sendPending(readPendingRecord(tokenB), { token: tokenB, accountId: 'acct-1', place: placeOrder }), receipt);
  assert.equal(calls[1].auth, `Bearer ${tokenB}`);
});

test('a token switch to a different account replays with the original token, never the new one', async (t) => {
  savePending(tokenA, order, null);
  const calls = recordFetch(t, () => Response.json(receipt));
  assert.deepEqual(await sendPending(readPendingRecord(tokenB), { token: tokenB, accountId: 'acct-2', place: placeOrder }), receipt);
  assert.deepEqual(calls.map((c) => c.auth), [`Bearer ${tokenA}`]);
});

test('a token moved to another account, or to an unknown one, keeps the order and never sends it with B', async (t) => {
  for (const [movedTo, current] of [['acct-1', 'acct-2'], ['acct-1', null], [undefined, 'acct-2']]) {
    savePending(tokenA, order, null);
    const calls = recordFetch(t, () => moved(movedTo));
    await assert.rejects(
      sendPending(readPendingRecord(tokenB), { token: tokenB, accountId: current, place: placeOrder }),
      (error) => error.keepPending === true && !error.status && /Sign in to the same account/.test(error.message),
    );
    assert.deepEqual(calls.map((c) => c.auth), [`Bearer ${tokenA}`]);
    assert.deepEqual(readPending(tokenB), order, 'the order stays stored');
    t.mock.restoreAll();
  }
});

test('other failures keep their status so the dialog handles them as before', async (t) => {
  savePending(tokenA, order, 'acct-1');
  recordFetch(t, () => new Response('Unauthorized', { status: 401 }));
  await assert.rejects(sendPending(readPendingRecord(tokenA), { token: tokenA, accountId: 'acct-1', place: placeOrder }), (error) => error.status === 401 && !error.keepPending);
  t.mock.restoreAll();
  recordFetch(t, () => { throw new TypeError('network down'); });
  await assert.rejects(sendPending(readPendingRecord(tokenA), { token: tokenA, accountId: 'acct-1', place: placeOrder }), (error) => !error.status && !error.keepPending);
  assert.deepEqual(readPending(tokenA), order, 'an unknown result leaves the order stored');
});

test('a version 1 record keyed by the token moves to the token-independent key', () => {
  sessionStorage.setItem(`mtl.paper.pending.${tokenA.slice(0, 16)}`, JSON.stringify(order));
  assert.equal(readPending(tokenB), null, 'another token cannot claim it');
  assert.deepEqual(readPendingRecord(tokenA), { order, token: tokenA, account_id: null });
  assert.equal(sessionStorage.getItem(`mtl.paper.pending.${tokenA.slice(0, 16)}`), null);
  assert.deepEqual(readPending(tokenB), order, 'after the move it survives a token change');
});

test('when storage cannot hold the order it is not sent', () => {
  const storage = memoryStorage();
  storage.setItem = () => { throw new Error('QuotaExceededError'); };
  globalThis.sessionStorage = storage;
  assert.throws(() => savePending(tokenA, order), (error) => error.notSent === true);
});
