/**
 * Paper orders whose result is unknown ("A lost response is not a failed trade").
 *
 * Each tab keeps at most one unresolved order in sessionStorage. It survives a
 * reload of that tab, but closing the tab loses it. The record is not keyed by
 * the bearer token, so a token change in this tab or another tab never hides it.
 * The record holds the credential and, when the API provides it, the account id
 * the order was placed under, so recovery replays the exact original body for the
 * same account and never for a different one.
 */
const PENDING_KEY = 'mtl.paper.pending.v2';
const legacyKey = (token) => `mtl.paper.pending.${token.slice(0, 16)}`;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function storage() {
  try {
    return globalThis.sessionStorage || null;
  } catch {
    return null;
  }
}

function parse(raw) {
  try {
    return JSON.parse(raw || 'null');
  } catch {
    return null;
  }
}

/** The pending record `{ order, token, account_id }` for this tab, or null. */
export function readPendingRecord(currentToken = '') {
  const store = storage();
  if (!store) return null;
  try {
    const record = parse(store.getItem(PENDING_KEY));
    if (object(record) && object(record.order) && typeof record.token === 'string') return record;
    // Version 1 kept the order under a key made from the token. Move it once.
    if (!currentToken) return null;
    const legacy = parse(store.getItem(legacyKey(currentToken)));
    if (!object(legacy)) return null;
    const moved = { order: legacy, token: currentToken, account_id: null };
    store.setItem(PENDING_KEY, JSON.stringify(moved));
    store.removeItem(legacyKey(currentToken));
    return moved;
  } catch {
    return null;
  }
}

/** The pending order body for this tab, or null. */
export const readPending = (currentToken = '') => readPendingRecord(currentToken)?.order || null;

/**
 * Store the order before it is sent, under the credential and account it is sent
 * with, or pass a null order to clear it once its result is known.
 */
export function savePending(token, order, accountId = null) {
  const store = storage();
  if (!order) {
    store?.removeItem(PENDING_KEY);
    return;
  }
  const record = JSON.stringify({ order, token, account_id: accountId ?? null });
  try {
    store.setItem(PENDING_KEY, record);
    if (store.getItem(PENDING_KEY) !== record) throw new Error('Storage did not retain the order');
  } catch {
    const failure = new Error(
      'Browser storage is unavailable, so the order was not sent. Enable site storage and try again.',
    );
    failure.notSent = true;
    throw failure;
  }
}

/**
 * Send the pending order and return its receipt.
 *
 * The exact original body goes first with the credential it was stored under.
 * If that credential now belongs to an account that moved to sign-in
 * (`401` with `code: "token_moved"`), the same body is replayed with the current
 * credential, but only when the current account is the same account. The
 * service scopes idempotency keys to the account, so a replay returns the
 * original receipt if the order already committed.
 *
 * Errors with `keepPending: true` mean the result is still unknown and the
 * record must stay.
 */
export async function sendPending(record, { token, accountId, place }) {
  if (!record) {
    const failure = new Error(
      'The order could not be read back from browser storage, so it was not sent.',
    );
    failure.notSent = true;
    throw failure;
  }
  const original = record.token || token;
  try {
    return await place(original, record.order);
  } catch (failure) {
    if (failure.status !== 401 || failure.code !== 'token_moved') throw failure;
    const movedTo = failure.accountId ?? record.account_id;
    if (token && token !== original && movedTo && accountId && movedTo === accountId)
      return place(token, record.order);
    const kept = new Error(
      'This account now uses sign-in. Sign in to the same account to check this order.',
    );
    kept.keepPending = true;
    throw kept;
  }
}
