import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyAuthError, classifyOtpSendError, decideAlreadyUsedOutcome } from './index.js';

test('classifyAuthError table', () => {
  const cases = [
    [{ name: 'AuthSessionMissingError', status: 400, message: 'Auth session missing!' }, 'invalid_session'],
    [{ name: 'AuthRetryableFetchError', status: 0, message: 'Failed to fetch' }, 'transient'],
    [{ name: 'KeychainStorageError', message: 'locked' }, 'transient'],
    [new TypeError('Failed to fetch'), 'transient'],
    [{ status: 403, code: 'user_not_found', message: 'User from sub claim in JWT does not exist' }, 'invalid_session'],
    [{ status: 403, code: 'session_not_found', message: 'Session not found' }, 'invalid_session'],
    [{ status: 403, code: 'session_expired', message: 'Session expired' }, 'invalid_session'],
    [{ status: 403, code: 'user_banned', message: 'User is banned' }, 'invalid_session'],
    [{ status: 403, code: 'bad_jwt', message: 'invalid token' }, 'invalid_session'],
    [{ status: 401, code: 'bad_jwt', message: 'invalid token' }, 'invalid_session'],
    [{ status: 403, code: 'insufficient_scope', message: 'Forbidden' }, 'forbidden'],
    [{ status: 403, message: 'Forbidden' }, 'forbidden'],
    // A bare 401 (no revoked code) is not proof the session is dead: an intermediary,
    // a stripped Authorization header or clock skew can produce it. Keep the session.
    [{ status: 401, message: 'JWT expired' }, 'transient'],
    [{ status: 401, code: 'no_authorization', message: 'Missing authorization header' }, 'transient'],
    [{ status: 400, code: 'invalid_credentials', message: 'Invalid login credentials' }, 'transient'],
    [{ status: 400, code: 'refresh_token_not_found', message: 'Invalid Refresh Token' }, 'invalid_session'],
    // Reuse of a rotated refresh token: reload storage first, another tab/process may
    // hold the rotated session. Must not be treated as terminal here.
    [{ status: 400, code: 'refresh_token_already_used', message: 'Already used' }, 'reload_storage'],
    [{ status: 400, message: 'some 400' }, 'transient'],
    [{ status: 429, code: 'over_request_rate_limit', message: 'rate limit' }, 'transient'],
    [{ status: 502, message: 'Bad Gateway' }, 'transient'],
    [{ code: 'PGRST301', message: 'JWT expired' }, 'refresh_and_retry'],
    [{ status: 401, code: 'PGRST301', message: 'JWT expired' }, 'refresh_and_retry'],
    [{ code: '42501', message: 'permission denied for table profiles' }, 'forbidden'],
    [new Error('something completely unexpected'), 'transient'],
  ];

  for (const [err, expected] of cases) {
    assert.equal(classifyAuthError(err), expected, `failed for ${JSON.stringify(err)}`);
  }
});

test('decideAlreadyUsedOutcome table (two tabs / crash / lost response / skew)', () => {
  const now = Date.UTC(2026, 11, 1, 10, 0, 0);
  const past = Math.floor(now / 1000) - 60;
  const future = Math.floor(now / 1000) + 3600;
  const cases = [
    // Two tabs: the sibling rotated and saved a new token — recover, retry once.
    ['rt-1', { refreshToken: 'rt-2', expiresAt: future }, 'recovered'],
    // Crash after server rotation but before save: storage still holds the used token
    // and the access token already lapsed -> genuinely dead.
    ['rt-1', { refreshToken: 'rt-1', expiresAt: past }, 'revoked'],
    // Crash before save while the access token is still valid: keep, do not sign out.
    ['rt-1', { refreshToken: 'rt-1', expiresAt: future }, 'keep'],
    // Lost response (server rotated, we never received it) and access token expired.
    ['rt-1', { refreshToken: 'rt-1', expiresAt: past }, 'revoked'],
    // Session already gone from storage -> dead.
    ['rt-1', null, 'revoked'],
    // Clock skew left the client thinking it expired, but a sibling rotated it anyway.
    ['rt-1', { refreshToken: 'rt-9', expiresAt: past }, 'recovered'],
    // Unknown/absent expiry but a session still stored -> keep, never silently revoke.
    ['rt-1', { refreshToken: null, expiresAt: undefined }, 'keep'],
  ];

  for (const [prev, reloaded, expected] of cases) {
    assert.equal(
      decideAlreadyUsedOutcome(prev, reloaded, now),
      expected,
      `failed for prev=${prev} reloaded=${JSON.stringify(reloaded)}`,
    );
  }
});

test('classifyOtpSendError table', () => {
  const cases = [
    [new TypeError('network'), 'connection_error'],
    [{ name: 'AuthRetryableFetchError', status: 0 }, 'connection_error'],
    [{ status: 429, code: 'over_email_send_rate_limit' }, 'rate_limited_or_server'],
    [{ status: 500, message: 'Internal Server Error' }, 'rate_limited_or_server'],
    [{ status: 503, message: 'Service Unavailable' }, 'rate_limited_or_server'],
    [{ status: 400, code: 'otp_disabled' }, 'ok_or_masked'],
    [{ status: 422, code: 'user_not_found' }, 'ok_or_masked'],
  ];
  for (const [err, expected] of cases) {
    assert.equal(classifyOtpSendError(err), expected, `failed for ${JSON.stringify(err)}`);
  }
});
