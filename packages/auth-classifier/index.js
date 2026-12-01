const REVOKED_CODES = new Set([
  'session_not_found',
  'session_expired',
  'refresh_token_not_found',
  'user_not_found',
  'user_banned',
  'bad_jwt',
]);

const TRANSIENT_CODES = new Set([
  'over_request_rate_limit',
  'over_email_send_rate_limit',
  'over_sms_send_rate_limit',
  'request_timeout',
  'hook_timeout',
  'hook_timeout_after_retry',
  'unexpected_failure',
]);

const REFRESH_RETRY_CODES = new Set(['PGRST301', 'PGRST302']);

/**
 * Classifies an error from GoTrue (/user, /token) or PostgREST (/rest/v1/*)
 * using structured error properties (name, code, status), never message regexes.
 */
export function classifyAuthError(err) {
  if (!err || typeof err !== 'object') return 'transient';
  const name = typeof err.name === 'string' ? err.name : '';
  const code = typeof err.code === 'string' ? err.code : '';
  const status = typeof err.status === 'number' ? err.status : 0;

  if (name === 'AuthSessionMissingError') return 'invalid_session';
  if (name === 'KeychainStorageError') return 'transient';
  if (name === 'AbortError' || err instanceof TypeError) return 'transient';
  if (name === 'AuthRetryableFetchError' && (status === 0 || status === 429 || status >= 500)) {
    return 'transient';
  }

  if (REFRESH_RETRY_CODES.has(code)) return 'refresh_and_retry';
  if (code === '42501') return 'forbidden';
  // A rotated refresh token being reused usually means a sibling tab/process already
  // rotated and saved the session, or the response/commit was lost mid-rotation.
  // Reload storage and retry once before deciding; never revoke here.
  if (code === 'refresh_token_already_used') return 'reload_storage';
  // These describe the request, not the stored session: a missing header on one call,
  // or bad sign-in credentials. They must not tear down a valid session.
  if (code === 'no_authorization' || code === 'invalid_credentials') return 'transient';
  if (REVOKED_CODES.has(code)) return 'invalid_session';
  if (TRANSIENT_CODES.has(code)) return 'transient';

  if (status === 0 || status === 408 || status === 429 || status >= 500) return 'transient';
  // A bare 401 without a revoked code is ambiguous (intermediary, stripped header or
  // clock skew). Keep the session; a genuinely dead token still carries a revoked code.
  if (status === 403) return 'forbidden';
  if (status === 400 || status === 401) return 'transient';

  return 'transient';
}

/**
 * Decides what to do after GoTrue reports the refresh token as already used.
 * `prevRefreshToken` is the token this client attempted; `reloaded` is a snapshot
 * re-read from the shared store afterwards (`{ refreshToken, expiresAt }` seconds,
 * or null when the session is gone).
 * - 'recovered': a different token is now stored (a sibling rotated it) — retry once.
 * - 'keep': nothing rotated but the access token is still valid — do not sign out.
 * - 'revoked': the used token is still stored and the access token lapsed — dead.
 */
export function decideAlreadyUsedOutcome(prevRefreshToken, reloaded, nowMs = Date.now()) {
  if (reloaded && typeof reloaded.refreshToken === 'string' && reloaded.refreshToken && reloaded.refreshToken !== prevRefreshToken) {
    return 'recovered';
  }
  if (!reloaded) return 'revoked';
  const expiresAt = reloaded.expiresAt;
  if (typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt * 1000 > nowMs) {
    return 'keep';
  }
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
    // Stored session with unknown expiry: never silently revoke on a transient signal.
    return 'keep';
  }
  return 'revoked';
}

/**
 * Classifies an OTP send error without leaking whether an account exists.
 */
export function classifyOtpSendError(err) {
  if (!err || typeof err !== 'object') return 'ok_or_masked';
  const name = typeof err.name === 'string' ? err.name : '';
  const code = typeof err.code === 'string' ? err.code : '';
  const status = typeof err.status === 'number' ? err.status : 0;

  if (err instanceof TypeError || name === 'AbortError' || (name === 'AuthRetryableFetchError' && status === 0)) {
    return 'connection_error';
  }
  if (status === 429 || status >= 500 || code === 'over_request_rate_limit' || code === 'over_email_send_rate_limit') {
    return 'rate_limited_or_server';
  }
  return 'ok_or_masked';
}

/**
 * Races a promise against a timeout, returning a tagged result so startup never hangs on slow networks.
 */
export function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms);
  });
  return Promise.race([
    promise.then(
      (value) => ({ timedOut: false, value }),
      (error) => ({ timedOut: false, error }),
    ),
    timeout,
  ]).finally(() => clearTimeout(timer));
}
