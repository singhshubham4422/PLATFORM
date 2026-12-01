import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyAuthError, classifyOtpSendError } from './index.js';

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
    [{ status: 403, code: 'insufficient_scope', message: 'Forbidden' }, 'forbidden'],
    [{ status: 403, message: 'Forbidden' }, 'forbidden'],
    [{ status: 401, message: 'JWT expired' }, 'invalid_session'],
    [{ status: 400, code: 'refresh_token_not_found', message: 'Invalid Refresh Token' }, 'invalid_session'],
    [{ status: 400, code: 'refresh_token_already_used', message: 'Already used' }, 'invalid_session'],
    [{ status: 400, message: 'some 400' }, 'transient'],
    [{ status: 429, code: 'over_request_rate_limit', message: 'rate limit' }, 'transient'],
    [{ status: 502, message: 'Bad Gateway' }, 'transient'],
    [{ code: 'PGRST301', message: 'JWT expired' }, 'refresh_and_retry'],
    [{ code: '42501', message: 'permission denied for table profiles' }, 'forbidden'],
    [new Error('something completely unexpected'), 'transient'],
  ];

  for (const [err, expected] of cases) {
    assert.equal(classifyAuthError(err), expected, `failed for ${JSON.stringify(err)}`);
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
