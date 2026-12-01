const REVOKED_CODES = new Set([
  'session_not_found',
  'session_expired',
  'refresh_token_not_found',
  'refresh_token_already_used',
  'user_not_found',
  'user_banned',
  'bad_jwt',
  'no_authorization',
  'invalid_credentials',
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
  if (REVOKED_CODES.has(code)) return 'invalid_session';
  if (TRANSIENT_CODES.has(code)) return 'transient';

  if (status === 0 || status === 408 || status === 429 || status >= 500) return 'transient';
  if (status === 401) return 'invalid_session';
  if (status === 403) return 'forbidden';
  if (status === 400) return 'transient';

  return 'transient';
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
