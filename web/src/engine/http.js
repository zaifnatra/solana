/**
 * Shared JSON request helper and error/response checks for the paper HTTP API.
 */
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function apiError(status, data) {
  const error = new Error(
    (object(data) && typeof data.error === 'string' && data.error) ||
      `The service returned ${status}. Please try again.`,
  );
  error.status = status;
  if (object(data) && typeof data.code === 'string') error.code = data.code;
  if (object(data) && typeof data.account_id === 'string') error.accountId = data.account_id;
  return error;
}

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
  if (!response.ok) throw apiError(response.status, data);
  // Do not attach the HTTP success status: callers must retain uncertain mutations.
  if (!object(data) || !validate(data))
    throw new Error('The service returned an invalid response. The result could not be confirmed.');
  return data;
}
