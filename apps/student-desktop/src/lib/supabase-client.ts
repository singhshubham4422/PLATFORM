// Supabase client for offline-first mode. The session is kept in the OS keychain through the
// existing store_auth_session / load_auth_session / delete_auth_session commands, never in
// localStorage inside Tauri. Outside Tauri (tests, browser preview) an in-memory store is used.
import { createClient, type SupportedStorage, type SupabaseClient } from '@supabase/supabase-js';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { offlineConfig } from './offline-config';

type Bag = Record<string, string>;

export class KeychainStorageError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'KeychainStorageError';
  }
}

async function withRetries<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < retries) await new Promise((r) => setTimeout(r, 25 * (i + 1)));
    }
  }
  throw lastErr;
}

/** supabase-js storage adapter: all keys live in one keychain entry as a small JSON object. */
export function createKeychainStorage(backend?: {
  load: () => Promise<string | null>;
  save: (value: string) => Promise<void>;
  clear: () => Promise<void>;
  onError?: (err: KeychainStorageError) => void;
}): SupportedStorage {
  const io =
    backend ??
    (isTauri()
      ? {
          load: () => invoke<string | null>('load_auth_session'),
          save: (value: string) => invoke<void>('store_auth_session', { session: value }),
          clear: () => invoke<void>('delete_auth_session'),
        }
      : (() => {
          let mem: string | null = null;
          return {
            load: async () => mem,
            save: async (v: string) => void (mem = v),
            clear: async () => void (mem = null),
          };
        })());
  let cache: Bag | null = null;
  let ioQueue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = ioQueue.then(fn, fn);
    ioQueue = next.catch(() => undefined);
    return next;
  };
  const read = async (): Promise<Bag> => {
    if (cache) return cache;
    let raw: string | null;
    try {
      raw = await withRetries(() => io.load());
    } catch (e) {
      const err = new KeychainStorageError('Could not read secure credential storage.', e);
      backend?.onError?.(err);
      throw err;
    }
    if (!raw) {
      cache = {};
      return cache;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      const err = new KeychainStorageError('Stored credential entry is unreadable or corrupt.', e);
      backend?.onError?.(err);
      throw err;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const err = new KeychainStorageError('Stored credential entry has invalid structure.');
      backend?.onError?.(err);
      throw err;
    }
    cache = parsed as Bag;
    return cache;
  };
  const write = async (bag: Bag) => {
    try {
      if (Object.keys(bag).length === 0) await withRetries(() => io.clear());
      else await withRetries(() => io.save(JSON.stringify(bag)));
    } catch (e) {
      const err = new KeychainStorageError('Could not save session to secure credential storage.', e);
      backend?.onError?.(err);
      throw err;
    }
    cache = bag;
  };
  return {
    getItem: (key) => serialize(async () => (await read())[key] ?? null),
    setItem: (key, value) => serialize(async () => write({ ...(await read()), [key]: value })),
    removeItem: (key) =>
      serialize(async () => {
        const { [key]: _removed, ...rest } = await read();
        await write(rest);
      }),
  };
}

let client: SupabaseClient | null = null;

/** Lazily created; never constructed when offline-first mode is off. */
export function getSupabase(): SupabaseClient {
  if (client) return client;
  const cfg = offlineConfig();
  client = createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
    auth: {
      storage: createKeychainStorage(),
      storageKey: 'platform-student-auth',
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
    },
  });
  return client;
}

/** For tests only. */
export function setSupabaseForTests(c: SupabaseClient | null): void {
  client = c;
}

export interface StudentProfile {
  id: string;
  email: string;
  fullName: string;
  role: 'STUDENT' | 'TEACHER' | 'COLLEGE_ADMIN' | 'PLATFORM_OWNER';
  organizationId: string | null;
  status: 'ACTIVE' | 'DISABLED';
}

export type ProfileLoadResult =
  | { status: 'ok'; profile: StudentProfile }
  | { status: 'invalid_session'; reason: string }
  | { status: 'transient_error'; reason: string };

export async function loadProfileDetailed(sb: SupabaseClient = getSupabase()): Promise<ProfileLoadResult> {
  let { data: auth, error: authErr } = await sb.auth.getUser();
  if (authErr) {
    const status = (authErr as { status?: number }).status ?? 0;
    const msg = authErr.message || 'Authentication check failed';
    // 401 from an API: try one refresh and one retry before concluding the session is invalid.
    if (status === 401) {
      const { error: refreshErr } = await sb.auth.refreshSession();
      if (refreshErr) {
        const rStatus = (refreshErr as { status?: number }).status ?? 0;
        const rMsg = refreshErr.message || msg;
        if (rStatus === 0 || rStatus === 429 || rStatus >= 500 || /network|fetch|timeout|failed to fetch/i.test(rMsg)) {
          return { status: 'transient_error', reason: rMsg };
        }
        return { status: 'invalid_session', reason: rMsg };
      }
      const retried = await sb.auth.getUser();
      auth = retried.data;
      authErr = retried.error;
    }
  }
  if (authErr) {
    const status = (authErr as { status?: number }).status ?? 0;
    const msg = authErr.message || 'Authentication check failed';
    // 403 is a permission error, never a logout trigger.
    if (status === 403) {
      return { status: 'transient_error', reason: msg };
    }
    if (status === 401 || /invalid|revoked|not found/i.test(msg)) {
      if (!/network|fetch|timeout|failed to fetch/i.test(msg) && status !== 0 && status !== 429 && status < 500) {
        return { status: 'invalid_session', reason: msg };
      }
    }
    return { status: 'transient_error', reason: msg };
  }
  if (!auth.user) {
    return { status: 'invalid_session', reason: 'No active user session' };
  }
  const { data, error } = await sb
    .from('profiles')
    .select('id,email,full_name,role,organization_id,status')
    .eq('id', auth.user.id)
    .maybeSingle();
  if (error) {
    return { status: 'transient_error', reason: error.message };
  }
  if (!data) {
    return { status: 'invalid_session', reason: 'Profile not found' };
  }
  return {
    status: 'ok',
    profile: {
      id: data.id,
      email: data.email,
      fullName: data.full_name,
      role: data.role,
      organizationId: data.organization_id,
      status: data.status,
    },
  };
}

export async function loadProfile(sb: SupabaseClient = getSupabase()): Promise<StudentProfile | null> {
  const res = await loadProfileDetailed(sb);
  return res.status === 'ok' ? res.profile : null;
}
