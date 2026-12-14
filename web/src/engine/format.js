/**
 * Display formatting and external URL sanitization helpers.
 */
export const formatSol = (value) =>
  ((value || 0) / 1e9).toLocaleString(undefined, {
    minimumFractionDigits: 4,
    maximumFractionDigits: 6,
  });

export const safeExternalUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
};
