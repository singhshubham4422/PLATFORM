// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { SupabaseAuthService } from './supabase-auth';
import { createRuntime } from '../runtime';

function makeJwt(sub: string, expSec: number): string {
  const b64 = (obj: unknown) =>
    btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, exp: expSec, role: 'authenticated' })}.sig`;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('SupabaseAuthService with real auth-js client', () => {
  it('keeps hasSession=true when access token expired (>1h) and refresh fails offline', async () => {
    const baseMs = Date.UTC(2026, 11, 1, 10, 0, 0);
    const expSec = Math.floor(baseMs / 1000) + 3600;

    localStorage.setItem(
      'sb-example-auth-token',
      JSON.stringify({
        access_token: makeJwt('u1', expSec),
        refresh_token: 'rt-1',
        expires_in: 3600,
        expires_at: expSec,
        token_type: 'bearer',
        user: { id: 'u1', email: 't@college.edu' },
      }),
    );

    vi.spyOn(Date, 'now').mockReturnValue(baseMs + 2 * 3600 * 1000);

    const sb = createClient('https://example.supabase.co', 'anon-key', {
      global: {
        fetch: vi.fn(async () => {
          throw new TypeError('Failed to fetch');
        }),
      },
      auth: { persistSession: true, autoRefreshToken: false, detectSessionInUrl: false },
    });

    const svc = new SupabaseAuthService(sb);
    expect(await svc.hasSession(250)).toBe(true);
  });

  it('throws RATE_LIMITED on 429 during signInWithOtp', async () => {
    const sb = createClient('https://example.supabase.co', 'anon-key', {
      global: {
        fetch: vi.fn(async () =>
          new Response(JSON.stringify({ error_code: 'over_email_send_rate_limit', msg: 'rate limit' }), {
            status: 429,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      },
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const svc = new SupabaseAuthService(sb);
    await expect(svc.signInWithOtp('t@college.edu')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('keeps hasSession=true offline when the session lives under the real dashboard storage key', async () => {
    const baseMs = Date.UTC(2026, 11, 1, 10, 0, 0);
    const expSec = Math.floor(baseMs / 1000) + 3600;
    // runtime.ts creates the client with storageKey 'platform-dashboard-auth', so this is
    // the exact key the app persists the session under.
    localStorage.setItem(
      'platform-dashboard-auth',
      JSON.stringify({
        access_token: makeJwt('u1', expSec),
        refresh_token: 'rt-1',
        expires_in: 3600,
        expires_at: expSec,
        token_type: 'bearer',
        user: { id: 'u1', email: 't@college.edu' },
      }),
    );
    vi.spyOn(Date, 'now').mockReturnValue(baseMs + 2 * 3600 * 1000);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );

    const rt = await createRuntime({
      VITE_SUPABASE_URL: 'https://example.supabase.co',
      VITE_SUPABASE_ANON_KEY: 'anon-key',
    });
    if (!rt.ok) throw new Error(`runtime not ok: ${rt.reason}`);

    expect(await rt.auth.hasSession(250)).toBe(true);
  });
});
