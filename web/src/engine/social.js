/**
 * Profile, follows and feed endpoints.
 */
import { api } from './http.js';

export const getProfile = (token) => api('profile', { token });

export const updateProfile = (token, body) => api('profile', { token, method: 'PUT', body });

export const setFollowing = (token, symbol, following) =>
  api(`artists/${encodeURIComponent(symbol)}/follow`, {
    token,
    method: 'PUT',
    body: { following },
  });

export const getFeed = (token) => api('feed', { token });
