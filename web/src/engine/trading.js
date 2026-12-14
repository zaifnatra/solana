/**
 * Paper account sessions, balances, quotes, orders and quantity validation.
 */
import { api } from './http.js';
import { requireTokenStorage } from './storage.js';

const amount = (value) => Number.isSafeInteger(value) && value >= 0;

const matchesTrade = (data, body) =>
  data.symbol === body.symbol &&
  data.side === body.side &&
  data.quantity === body.quantity &&
  ['gross_lamports', 'fee_lamports', 'total_lamports'].every((key) => amount(data[key]));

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

export const validQuantity = (value) =>
  /^\d+$/.test(String(value)) && Number(value) >= 1 && Number(value) <= 10000;
