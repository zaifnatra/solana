/**
 * Artist directory, editing, registration and release endpoints.
 */
import { api } from './http.js';

export const getArtists = (token) =>
  api('artists', { token, validate: (data) => Array.isArray(data.artists) });

export const getArtist = (symbol, token) => api(`artists/${encodeURIComponent(symbol)}`, { token });

export const updateArtist = (token, symbol, body) =>
  api(`artists/${encodeURIComponent(symbol)}`, { token, method: 'PUT', body });

export const registerArtist = (token, body) => api('artists', { token, method: 'POST', body });

export const publishRelease = (token, symbol, body) =>
  api(`artists/${encodeURIComponent(symbol)}/releases`, { token, method: 'POST', body });
