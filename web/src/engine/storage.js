/**
 * Paper bearer token persistence in localStorage, with guarded reads and clear.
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
