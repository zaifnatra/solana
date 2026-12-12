import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { api, placeOrder, getQuote, createPaperAccount, readToken, saveToken, clearToken } from '../src/engine/index.js';
import { memoryStorage } from './devnet-fixtures.mjs';

const order = { symbol: 'KINJI', side: 'buy', quantity: 2 };
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: undefined });
after(() => { if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage); else delete globalThis.localStorage; });
const receipt = { ...order, id: 'receipt-id', gross_lamports: 2000000, fee_lamports: 100000, total_lamports: 2100000, created_at: 100 };
test('successful malformed responses stay uncertain, including missing receipt fields', async t => {
  for (const body of ['<html>proxy</html>', '{"id":', '{}', 'null', '[]', JSON.stringify({ ...receipt, side: 'sell' }), JSON.stringify({ ...receipt, total_lamports: '2100000' })]) {
    t.mock.method(globalThis, 'fetch', async () => new Response(body, { status: 200 }));
    await assert.rejects(placeOrder('token', order), error => !error.status && /invalid response/.test(error.message));
  }
});
test('valid receipts and quotes pass, and plain-text HTTP errors retain their status', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json(receipt));
  assert.deepEqual(await placeOrder('token', order), receipt);
  await assert.rejects(getQuote('token', order), /invalid response/);
  t.mock.method(globalThis, 'fetch', async () => new Response('Unauthorized', { status: 401 }));
  await assert.rejects(api('account'), error => error.status === 401);
});
test('storage denial allows anonymous reads but blocks signup before any request', async t => {
  for (const method of ['getItem', 'setItem', 'removeItem']) {
    const storage = memoryStorage();
    storage[method] = () => { throw new Error('Denied'); };
    globalThis.localStorage = storage;
    const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Must not request'); });
    assert.doesNotThrow(readToken);
    assert.doesNotThrow(clearToken);
    assert.throws(createPaperAccount, /storage is unavailable/);
    assert.equal(fetch.mock.callCount(), 0);
    t.mock.restoreAll();
  }
});
test('signup rejects missing credentials and token persistence verifies writes', async t => {
  globalThis.localStorage = memoryStorage();
  t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  await assert.rejects(createPaperAccount(), /invalid response/);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ token: 'a'.repeat(64), cash_lamports: 100000000000 }));
  const result = await createPaperAccount();
  saveToken(result.token);
  assert.equal(readToken(), result.token);
  globalThis.localStorage = { setItem() {}, getItem() { return null; } };
  assert.throws(() => saveToken(result.token), /Could not save/);
});
