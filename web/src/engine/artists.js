/**
 * Artist directory, editing, registration and release endpoints.
 */
import { api } from './http.js';

export const getArtists = (token, { limit, cursor } = {}) => {
  const params = new URLSearchParams();
  if (limit !== undefined && limit !== null) params.set('limit', String(limit));
  if (cursor) params.set('cursor', cursor);
  const query = params.toString();
  return api(query ? `artists?${query}` : 'artists', {
    token,
    validate: (data) =>
      Array.isArray(data.artists) &&
      (data.next_cursor === undefined ||
        data.next_cursor === null ||
        typeof data.next_cursor === 'string'),
  });
};

export const getArtist = (symbol, token) => api(`artists/${encodeURIComponent(symbol)}`, { token });

export const updateArtist = (token, symbol, body) =>
  api(`artists/${encodeURIComponent(symbol)}`, { token, method: 'PUT', body });

export const registerArtist = (token, body) => api('artists', { token, method: 'POST', body });

export const publishRelease = (token, symbol, body) =>
  api(`artists/${encodeURIComponent(symbol)}/releases`, { token, method: 'POST', body });
