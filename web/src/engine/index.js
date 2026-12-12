/**
 * Paper HTTP API and browser persistence boundary; this module never calls Anchor.
 * Keep it separate from ../devnet: a paper bearer token cannot authorize a wallet.
 */
const TOKEN_KEY = 'mtl.paper.token.v1';
export const readToken = () => {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
};
export const saveToken = (token) => {
  localStorage.setItem(TOKEN_KEY, token);
  if (localStorage.getItem(TOKEN_KEY) !== token)
    throw new Error('Could not save your paper account access.');
};
export const clearToken = () => {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* Anonymous browsing still works. */
  }
};
export function requireTokenStorage() {
  const probe = `${TOKEN_KEY}.probe`;
  try {
    localStorage.setItem(probe, '1');
    if (localStorage.getItem(probe) !== '1') throw new Error('Storage did not retain the value');
    localStorage.removeItem(probe);
  } catch {
    throw new Error(
      'Browser storage is unavailable. Enable site storage before starting a paper account. You can still browse artists.',
    );
  }
}
export const tokenStorageKey = TOKEN_KEY;
const pendingKey = (token) => `mtl.paper.pending.${token.slice(0, 16)}`;
export function readPending(token) {
  if (!token) return null;
  try {
    return JSON.parse(sessionStorage.getItem(pendingKey(token)) || 'null');
  } catch {
    return null;
  }
}
export function savePending(token, order) {
  // Each tab keeps its own unresolved intent; another tab cannot overwrite it.
  // sessionStorage survives tab reloads, but closing the tab loses this recovery record.
  if (order) sessionStorage.setItem(pendingKey(token), JSON.stringify(order));
  else sessionStorage.removeItem(pendingKey(token));
}
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const amount = (value) => Number.isSafeInteger(value) && value >= 0;
export async function api(path, { token = '', method = 'GET', body, validate = () => true } = {}) {
  const response = await fetch(`/api/v1/${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(12000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(
      (object(data) && typeof data.error === 'string' && data.error) ||
        `The service returned ${response.status}. Please try again.`,
    );
    error.status = response.status;
    throw error;
  }
  // Do not attach the HTTP success status: callers must retain uncertain mutations.
  if (!object(data) || !validate(data))
    throw new Error('The service returned an invalid response. The result could not be confirmed.');
  return data;
}
export const getArtists = (token) =>
  api('artists', { token, validate: (data) => Array.isArray(data.artists) });
export const getArtist = (symbol, token) => api(`artists/${encodeURIComponent(symbol)}`, { token });
export const updateArtist = (token, symbol, body) =>
  api(`artists/${encodeURIComponent(symbol)}`, { token, method: 'PUT', body });
export const createPaperAccount = () => {
  requireTokenStorage();
  return api('sessions', {
    method: 'POST',
    body: {},
    validate: (data) =>
      typeof data.token === 'string' &&
      /^[a-f0-9]{64}$/.test(data.token) &&
      amount(data.cash_lamports),
  });
};
export const getAccount = (token) => api('account', { token });
export const getOrders = (token) => api('orders', { token });
export const getProfile = (token) => api('profile', { token });
export const updateProfile = (token, body) => api('profile', { token, method: 'PUT', body });
export const registerArtist = (token, body) => api('artists', { token, method: 'POST', body });
export const setFollowing = (token, symbol, following) =>
  api(`artists/${encodeURIComponent(symbol)}/follow`, {
    token,
    method: 'PUT',
    body: { following },
  });
export const getFeed = (token) => api('feed', { token });
export const publishRelease = (token, symbol, body) =>
  api(`artists/${encodeURIComponent(symbol)}/releases`, { token, method: 'POST', body });
const matchesTrade = (data, body) =>
  data.symbol === body.symbol &&
  data.side === body.side &&
  data.quantity === body.quantity &&
  ['gross_lamports', 'fee_lamports', 'total_lamports'].every((key) => amount(data[key]));
export const getQuote = (token, body) =>
  api('quotes', {
    token,
    method: 'POST',
    body,
    validate: (data) => matchesTrade(data, body) && amount(data.expires_at),
  });
export const placeOrder = (token, body) =>
  api('orders', {
    token,
    method: 'POST',
    body,
    validate: (data) =>
      matchesTrade(data, body) &&
      typeof data.id === 'string' &&
      data.id.length > 0 &&
      amount(data.created_at),
  });
export const formatSol = (value) =>
  ((value || 0) / 1e9).toLocaleString(undefined, {
    minimumFractionDigits: 4,
    maximumFractionDigits: 6,
  });
export const validQuantity = (value) =>
  /^\d+$/.test(String(value)) && Number(value) >= 1 && Number(value) <= 10000;
export const safeExternalUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
};
