// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import {
  AUTH_STORAGE_KEY,
  createKeychainStorage,
  inspectStoredSession,
  loadProfileDetailed,
} from './supabase-client';

function makeJwt(sub: string, expSec: number): string {
  const b64 = (obj: unknown) =>
    btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, exp: expSec, role: 'authenticated' })}.sig`;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('real auth-js client offline launch & error classification', () => {
  it('treats expired token + failed network refresh as refresh_failed_transient, not no_session', async () => {
    const baseMs = Date.UTC(2026, 11, 1, 10, 0, 0);
    const expSec = Math.floor(baseMs / 1000) + 3600; // 1 hour
    let saved: string | null = JSON.stringify({
      [AUTH_STORAGE_KEY]: JSON.stringify({
        access_token: makeJwt('user-1', expSec),
        refresh_token: 'rt-1',
        expires_in: 3600,
        expires_at: expSec,
        token_type: 'bearer',
        user: { id: 'user-1', email: 's@college.edu' },
      }),
    });

    const storage = createKeychainStorage({
      load: async () => saved,
      save: async (v) => void (saved = v),
      clear: async () => void (saved = null),
    });

    // Advance clock past the 1h access token expiry while offline.
    vi.spyOn(Date, 'now').mockReturnValue(baseMs + 2 * 3600 * 1000);

    const fakeFetch: typeof fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });

    const sb = createClient('https://example.supabase.co', 'anon-key', {
      global: { fetch: fakeFetch },
      auth: {
        storage,
        storageKey: AUTH_STORAGE_KEY,
        persistSession: true,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });

    // Even though auth-js getSession() returns session:null when expired+offline,
    // inspectStoredSession preserves the stored session as refresh_failed_transient.
    const state = await inspectStoredSession(sb, storage, 250);
    expect(state).toMatchObject({ kind: 'refresh_failed_transient', userId: 'user-1' });
    expect(saved).not.toBeNull();
  });

  it('treats expired token + refresh_token_not_found as revoked', async () => {    vi.useFakeTimers({ shouldAdvanceTime: true });
    const baseMs = Date.UTC(2026, 11, 1, 10, 0, 0);
    vi.setSystemTime(baseMs);
    const expSec = Math.floor(baseMs / 1000) + 3600;

    let saved: string | null = JSON.stringify({
      [AUTH_STORAGE_KEY]: JSON.stringify({
        access_token: makeJwt('user-1', expSec),
        refresh_token: 'rt-revoked',
        expires_in: 3600,
        expires_at: expSec,
        token_type: 'bearer',
        user: { id: 'user-1', email: 's@college.edu' },
      }),
    });
    const storage = createKeychainStorage({
      load: async () => saved,
      save: async (v) => void (saved = v),
      clear: async () => void (saved = null),
    });

    vi.setSystemTime(baseMs + 2 * 3600 * 1000);

    const fakeFetch: typeof fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const sb = createClient('https://example.supabase.co', 'anon-key', {
      global: { fetch: fakeFetch },
      auth: {
        storage,
        storageKey: AUTH_STORAGE_KEY,
        persistSession: true,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });

    const state = await inspectStoredSession(sb, storage, 5000);
    expect(state.kind).toBe('revoked');
  });

  it('does not leave an already-used refresh token in signed-in limbo: no recoverable session means revoked', async () => {
    const baseMs = Date.UTC(2026, 11, 1, 10, 0, 0);
    const expSec = Math.floor(baseMs / 1000) + 3600;

    let saved: string | null = JSON.stringify({
      [AUTH_STORAGE_KEY]: JSON.stringify({
        access_token: makeJwt('user-1', expSec),
        refresh_token: 'rt-used',
        expires_in: 3600,
        expires_at: expSec,
        token_type: 'bearer',
        user: { id: 'user-1', email: 's@college.edu' },
      }),
    });
    const storage = createKeychainStorage({
      load: async () => saved,
      save: async (v) => void (saved = v),
      clear: async () => void (saved = null),
    });

    // Expired access token forces a refresh; the server rejects the rotated refresh token.
    vi.spyOn(Date, 'now').mockReturnValue(baseMs + 2 * 3600 * 1000);
    const fakeFetch: typeof fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error_code: 'refresh_token_already_used', msg: 'Invalid Refresh Token: Already Used' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const sb = createClient('https://example.supabase.co', 'anon-key', {
      global: { fetch: fakeFetch },
      auth: {
        storage,
        storageKey: AUTH_STORAGE_KEY,
        persistSession: true,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });

    // reload_storage must resolve to a definitive outcome: with no sibling-written session
    // left in the store, an already-used token whose access token lapsed is genuinely dead.
    // (A recovered rotation is proven at the classifier layer; auth-js's commit guard owns
    // the live cross-process pickup before this surface.) Never park the user in limbo.
    const state = await inspectStoredSession(sb, storage, 5000);
    expect(state.kind).toBe('revoked');
  });

  it('treats a keychain read error during already-used reload as transient, never revoked', async () => {
    const baseMs = Date.UTC(2026, 11, 1, 10, 0, 0);
    const expSec = Math.floor(baseMs / 1000) + 3600;
    const stored = JSON.stringify({
      [AUTH_STORAGE_KEY]: JSON.stringify({
        access_token: makeJwt('user-1', expSec),
        refresh_token: 'rt-used',
        expires_in: 3600,
        expires_at: expSec,
        token_type: 'bearer',
        user: { id: 'user-1', email: 's@college.edu' },
      }),
    });
    let loads = 0;
    const storage = createKeychainStorage({
      load: async () => {
        loads += 1;
        if (loads === 1) return stored; // initial read succeeds and caches
        throw new Error('keychain locked'); // the uncached reload then fails
      },
      save: async () => undefined,
      clear: async () => undefined,
    });

    // Transport stub: getSession rejects with an already-used refresh token. This exercises
    // our classification + uncached-reload path without auth-js's own session teardown.
    const sb = {
      auth: {
        getSession: async () => {
          throw { name: 'AuthApiError', code: 'refresh_token_already_used', status: 400, message: 'Invalid Refresh Token: Already Used' };
        },
      },
    } as unknown as Parameters<typeof inspectStoredSession>[0];

    const state = await inspectStoredSession(sb, storage, 5000);
    expect(state).toMatchObject({ kind: 'refresh_failed_transient', userId: 'user-1' });
    // The only copy of the session must not be erased by a transient backend error.
    expect(await storage.getItem(AUTH_STORAGE_KEY)).not.toBeNull();
  });

  it('keeps a still-valid session signed in when a proactive refresh is rejected as already-used', async () => {
    const baseMs = Date.UTC(2026, 11, 1, 10, 0, 0);
    // 10s left on the access token: auth-js preserves the session on a proactive-refresh
    // failure, so a stray already-used token must not sign the student out.
    const expSec = Math.floor(baseMs / 1000) + 10;
    const storage = createKeychainStorage({
      load: async () =>
        JSON.stringify({
          [AUTH_STORAGE_KEY]: JSON.stringify({
            access_token: makeJwt('user-1', expSec),
            refresh_token: 'rt-used',
            expires_in: 3600,
            expires_at: expSec,
            token_type: 'bearer',
            user: { id: 'user-1', email: 's@college.edu' },
          }),
        }),
      save: async () => undefined,
      clear: async () => undefined,
    });
    vi.spyOn(Date, 'now').mockReturnValue(baseMs);
    const fakeFetch: typeof fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error_code: 'refresh_token_already_used', msg: 'Invalid Refresh Token: Already Used' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const sb = createClient('https://example.supabase.co', 'anon-key', {
      global: { fetch: fakeFetch },
      auth: { storage, storageKey: AUTH_STORAGE_KEY, persistSession: true, autoRefreshToken: false, detectSessionInUrl: false },
    });

    const state = await inspectStoredSession(sb, storage, 5000);
    expect(state).toMatchObject({ kind: 'valid', userId: 'user-1' });
  });

  it('classifies 403 user_not_found as invalid_session and PGRST301 as refresh-and-retry', async () => {
    const baseMs = Date.UTC(2026, 11, 1, 10, 0, 0);
    const expSec = Math.floor(baseMs / 1000) + 3600;
    const makeClient = (fetchImpl: typeof fetch) => {
      let saved: string | null = JSON.stringify({
        [AUTH_STORAGE_KEY]: JSON.stringify({
          access_token: makeJwt('user-1', expSec),
          refresh_token: 'rt-1',
          expires_in: 3600,
          expires_at: expSec,
          token_type: 'bearer',
          user: { id: 'user-1', email: 's@college.edu' },
        }),
      });
      const storage = createKeychainStorage({
        load: async () => saved,
        save: async (v) => void (saved = v),
        clear: async () => void (saved = null),
      });
      return createClient('https://example.supabase.co', 'anon-key', {
        global: { fetch: fetchImpl },
        auth: { storage, storageKey: AUTH_STORAGE_KEY, persistSession: true, autoRefreshToken: false, detectSessionInUrl: false },
      });
    };

    // 403 with user_not_found -> invalid_session
    const sbRevoked = makeClient(vi.fn(async () =>
      new Response(JSON.stringify({ error_code: 'user_not_found', msg: 'User not found' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      }),
    ));
    expect((await loadProfileDetailed(sbRevoked, 5000)).status).toBe('invalid_session');

    // PGRST301 on /profiles -> refreshSession + retry succeeds
    let profileCalls = 0;
    const sbRefresh = makeClient(vi.fn(async (input) => {
      const url = String(input);
      if (url.includes('/auth/v1/user')) {
        return new Response(JSON.stringify({ id: 'user-1', email: 's@college.edu' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/auth/v1/token')) {
        return new Response(
          JSON.stringify({
            access_token: makeJwt('user-1', expSec + 3600),
            refresh_token: 'rt-2',
            expires_in: 3600,
            token_type: 'bearer',
            user: { id: 'user-1', email: 's@college.edu' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      profileCalls += 1;
      if (profileCalls === 1) {
        return new Response(JSON.stringify({ code: 'PGRST301', message: 'JWT expired' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ id: 'user-1', email: 's@college.edu', full_name: 'Student', role: 'STUDENT', organization_id: null, status: 'ACTIVE' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }));
    const res = await loadProfileDetailed(sbRefresh, 5000);
    expect(res.status).toBe('ok');
    expect(profileCalls).toBe(2);
  });
});
