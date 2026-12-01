// Supabase client for offline-first mode. The session is kept in the OS keychain through the
// existing store_auth_session / load_auth_session / delete_auth_session commands, never in
// localStorage inside Tauri. Outside Tauri (tests, browser preview) an in-memory store is used.
import { createClient, type SupportedStorage, type SupabaseClient } from '@supabase/supabase-js';
import { invoke, isTauri } from '@tauri-apps/api/core';
import {
  classifyAuthError,
  decideAlreadyUsedOutcome,
  withTimeout,
  type ReloadedSession,
  type StoredSessionState,
} from '@platform/auth-classifier';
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

export interface KeychainStorage extends SupportedStorage {
  /**
   * Re-reads the committed entry from the backend, bypassing the in-memory cache.
   * Used to pick up a session a sibling tab/process rotated (refresh-token reuse)
   * and to prove the reload-storage path actually reloads. Rejects (leaving the
   * cache intact) on a backend read error so the caller can treat it as transient.
   */
  reload(): Promise<void>;
}

/** Returns the reload() capability of a storage adapter, if it has one. */
export function storageReload(storage: SupportedStorage | null | undefined): (() => Promise<void>) | null {
  const fn = (storage as Partial<KeychainStorage> | null | undefined)?.reload;
  return typeof fn === 'function' ? fn.bind(storage) : null;
}

/** supabase-js storage adapter: all keys live in one keychain entry as a small JSON object. */
export function createKeychainStorage(backend?: {
  load: () => Promise<string | null>;
  save: (value: string) => Promise<void>;
  clear: () => Promise<void>;
  onError?: (err: KeychainStorageError) => void;
}): KeychainStorage {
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
  // When the OS keychain is unavailable (e.g. a Linux desktop with no unlocked Secret
  // Service), keep the session in memory for this run instead of failing sign-in, and
  // never fall back to writing tokens in plaintext.
  let memOnly = false;
  let memValue: string | null = null;
  let notifiedUnavailable = false;
  const isUnavailable = (e: unknown) => /unavailable|not configured/i.test(e instanceof Error ? e.message : String(e));
  const noteUnavailable = () => {
    if (notifiedUnavailable) return;
    notifiedUnavailable = true;
    backend?.onError?.(
      new KeychainStorageError('Secure credential storage is unavailable; your session is kept in memory for this session only.'),
    );
  };
  const loadString = async (): Promise<string | null> => {
    if (memOnly) return memValue;
    try {
      return await withRetries(() => io.load());
    } catch (e) {
      if (isUnavailable(e)) {
        memOnly = true;
        memValue = null;
        noteUnavailable();
        return memValue;
      }
      throw e;
    }
  };
  const saveString = async (v: string): Promise<void> => {
    if (memOnly) {
      memValue = v;
      return;
    }
    try {
      await withRetries(() => io.save(v));
    } catch (e) {
      if (isUnavailable(e)) {
        memOnly = true;
        memValue = v;
        noteUnavailable();
        return;
      }
      throw e;
    }
  };
  const clearString = async (): Promise<void> => {
    if (memOnly) {
      memValue = null;
      return;
    }
    try {
      await withRetries(() => io.clear());
    } catch (e) {
      if (isUnavailable(e)) {
        memOnly = true;
        memValue = null;
        noteUnavailable();
        return;
      }
      throw e;
    }
  };
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = ioQueue.then(fn, fn);
    ioQueue = next.catch(() => undefined);
    return next;
  };
  const read = async (): Promise<Bag> => {
    if (cache) return cache;
    let raw: string | null;
    try {
      raw = await loadString();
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
      if (Object.keys(bag).length === 0) await clearString();
      else await saveString(JSON.stringify(bag));
    } catch (e) {
      const err = new KeychainStorageError('Could not save session to secure credential storage.', e);
      backend?.onError?.(err);
      throw err;
    }
    cache = bag;
  };
  const reload = async (): Promise<void> => {
    const prev = cache;
    cache = null;
    try {
      await read();
    } catch (e) {
      cache = prev;
      throw e;
    }
  };
  return {
    getItem: (key) => serialize(async () => (await read())[key] ?? null),
    setItem: (key, value) => serialize(async () => write({ ...(await read()), [key]: value })),
    removeItem: (key) =>
      serialize(async () => {
        const { [key]: _removed, ...rest } = await read();
        await write(rest);
      }),
    reload: () => serialize(reload),
  };
}

let client: SupabaseClient | null = null;
let authStorage: SupportedStorage | null = null;

export const AUTH_STORAGE_KEY = 'platform-student-auth';

/** Lazily created; never constructed when offline-first mode is off. */
export function getSupabase(): SupabaseClient {
  if (client) return client;
  const cfg = offlineConfig();
  authStorage = createKeychainStorage();
  client = createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
    auth: {
      storage: authStorage,
      storageKey: AUTH_STORAGE_KEY,
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
    },
  });
  return client;
}

/** For tests only. */
export function setSupabaseForTests(c: SupabaseClient | null, storage?: SupportedStorage | null): void {
  client = c;
  authStorage = storage ?? null;
}

/**
 * Reads the raw stored session from storage without triggering a network refresh,
 * then checks getSession() with a timeout. Distinguishes no_session / valid /
 * refresh_failed_transient / revoked so expired-token offline launches never flash login.
 */
export async function inspectStoredSession(
  sb: SupabaseClient = getSupabase(),
  storage: SupportedStorage | null = authStorage,
  timeoutMs = 5000,
): Promise<StoredSessionState> {
  let rawUserId: string | null = null;
  let rawRefreshToken: string | null = null;
  if (storage) {
    try {
      const raw = await storage.getItem(AUTH_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as
          | { refresh_token?: string; user?: { id?: string } }
          | null;
        if (typeof parsed?.user?.id === 'string' && parsed.user.id.length > 0) {
          rawUserId = parsed.user.id;
        }
        if (typeof parsed?.refresh_token === 'string') rawRefreshToken = parsed.refresh_token;
      }
    } catch (e) {
      // Keychain read/parse error: do not treat as signed out.
      return {
        kind: 'refresh_failed_transient',
        userId: '',
        reason: e instanceof Error ? e.message : String(e),
      };
    }
  }

  // Refresh-token reuse: reload the shared store before deciding. A sibling tab/process
  // may have rotated and saved a new session, in which case retry once to pick it up.
  const resolveAlreadyUsed = async (reason: string): Promise<StoredSessionState> => {
    let snap: ReloadedSession | null = null;
    let snapUserId: string | null = null;
    const reload = storageReload(storage);
    if (reload) {
      try {
        await reload();
      } catch (e) {
        // A keychain read error is transient, never proof the session is dead.
        return {
          kind: 'refresh_failed_transient',
          userId: rawUserId ?? '',
          reason: e instanceof Error ? e.message : String(e),
        };
      }
    }
    if (storage) {
      try {
        const raw = await storage.getItem(AUTH_STORAGE_KEY);
        if (raw) {
          const s = JSON.parse(raw) as
            | { refresh_token?: string; expires_at?: number; user?: { id?: string } }
            | null;
          snap = {
            refreshToken: typeof s?.refresh_token === 'string' ? s.refresh_token : null,
            expiresAt: typeof s?.expires_at === 'number' ? s.expires_at : null,
          };
          if (typeof s?.user?.id === 'string' && s.user.id.length > 0) snapUserId = s.user.id;
        }
      } catch {
        snap = null;
      }
    }
    const outcome = decideAlreadyUsedOutcome(rawRefreshToken, snap, Date.now());
    if (outcome === 'revoked') return { kind: 'revoked', reason };
    if (outcome === 'recovered') {
      const retry = await withTimeout(sb.auth.getSession(), timeoutMs);
      if (!retry.timedOut && !('error' in retry) && retry.value.data.session?.user?.id) {
        return { kind: 'valid', userId: retry.value.data.session.user.id };
      }
    }
    const userId = snapUserId ?? rawUserId ?? '';
    if (!userId) return { kind: 'no_session' };
    return { kind: 'refresh_failed_transient', userId, reason };
  };

  const raced = await withTimeout(sb.auth.getSession(), timeoutMs);
  if (raced.timedOut) {
    if (rawUserId) {
      return { kind: 'refresh_failed_transient', userId: rawUserId, reason: 'Session check timed out' };
    }
    return { kind: 'no_session' };
  }
  if ('error' in raced) {
    const kind = classifyAuthError(raced.error);
    const reason = raced.error instanceof Error ? raced.error.message : String(raced.error);
    if (kind === 'reload_storage') return resolveAlreadyUsed(reason);
    if (kind === 'invalid_session') {
      return { kind: 'revoked', reason };
    }
    if (rawUserId) {
      return { kind: 'refresh_failed_transient', userId: rawUserId, reason: String(raced.error) };
    }
    return { kind: 'no_session' };
  }

  const { data, error } = raced.value;
  if (data.session?.user?.id) {
    return { kind: 'valid', userId: data.session.user.id };
  }
  if (error) {
    const kind = classifyAuthError(error);
    if (kind === 'reload_storage') return resolveAlreadyUsed(error.message || 'Refresh token already used');
    if (kind === 'invalid_session') {
      return { kind: 'revoked', reason: error.message || 'Session revoked' };
    }
    if (rawUserId) {
      return { kind: 'refresh_failed_transient', userId: rawUserId, reason: error.message || 'Refresh failed' };
    }
    return { kind: 'no_session' };
  }
  if (rawUserId) {
    return { kind: 'refresh_failed_transient', userId: rawUserId, reason: 'Session unavailable' };
  }
  return { kind: 'no_session' };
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
  | { status: 'forbidden'; reason: string }
  | { status: 'transient_error'; reason: string };

async function fetchProfileRow(sb: SupabaseClient, userId: string) {
  return sb
    .from('profiles')
    .select('id,email,full_name,role,organization_id,status')
    .eq('id', userId)
    .maybeSingle();
}

export async function loadProfileDetailed(
  sb: SupabaseClient = getSupabase(),
  timeoutMs = 5000,
): Promise<ProfileLoadResult> {
  const userRace = await withTimeout(sb.auth.getUser(), timeoutMs);
  if (userRace.timedOut) {
    return { status: 'transient_error', reason: 'Timed out checking session' };
  }
  if ('error' in userRace) {
    const kind = classifyAuthError(userRace.error);
    return kind === 'invalid_session'
      ? { status: 'invalid_session', reason: String(userRace.error) }
      : { status: 'transient_error', reason: String(userRace.error) };
  }
  let { data: auth, error: authErr } = userRace.value;

  if (authErr) {
    const kind = classifyAuthError(authErr);
    if (kind === 'invalid_session') {
      const refreshRace = await withTimeout(sb.auth.refreshSession(), timeoutMs);
      if (refreshRace.timedOut) {
        return { status: 'transient_error', reason: 'Timed out refreshing session' };
      }
      if ('error' in refreshRace) {
        return { status: 'transient_error', reason: String(refreshRace.error) };
      }
      const { error: refreshErr } = refreshRace.value;
      if (refreshErr) {
        const rKind = classifyAuthError(refreshErr);
        return rKind === 'invalid_session'
          ? { status: 'invalid_session', reason: refreshErr.message || 'Session expired' }
          : { status: 'transient_error', reason: refreshErr.message || 'Refresh failed' };
      }
      const retried = await withTimeout(sb.auth.getUser(), timeoutMs);
      if (retried.timedOut) {
        return { status: 'transient_error', reason: 'Timed out checking session' };
      }
      if ('error' in retried) {
        return { status: 'transient_error', reason: String(retried.error) };
      }
      auth = retried.value.data;
      authErr = retried.value.error;
    }
  }

  if (authErr) {
    const kind = classifyAuthError(authErr);
    if (kind === 'invalid_session') {
      return { status: 'invalid_session', reason: authErr.message || 'Invalid session' };
    }
    if (kind === 'forbidden') {
      return { status: 'forbidden', reason: authErr.message || 'Permission denied' };
    }
    return { status: 'transient_error', reason: authErr.message || 'Authentication check failed' };
  }

  if (!auth.user) {
    return { status: 'invalid_session', reason: 'No active user session' };
  }

  let profRace = await withTimeout(Promise.resolve(fetchProfileRow(sb, auth.user.id)), timeoutMs);
  if (profRace.timedOut) {
    return { status: 'transient_error', reason: 'Timed out loading profile' };
  }
  if ('error' in profRace) {
    return { status: 'transient_error', reason: String(profRace.error) };
  }
  let { data, error } = profRace.value;

  if (error && classifyAuthError(error) === 'refresh_and_retry') {
    const refreshRace = await withTimeout(sb.auth.refreshSession(), timeoutMs);
    if (refreshRace.timedOut) {
      return { status: 'transient_error', reason: 'Timed out refreshing session' };
    }
    if (!('error' in refreshRace) && !refreshRace.value.error) {
      profRace = await withTimeout(Promise.resolve(fetchProfileRow(sb, auth.user.id)), timeoutMs);
      if (profRace.timedOut) {
        return { status: 'transient_error', reason: 'Timed out loading profile' };
      }
      if (!('error' in profRace)) {
        data = profRace.value.data;
        error = profRace.value.error;
      }
    }
  }

  if (error) {
    const kind = classifyAuthError(error);
    if (kind === 'forbidden') {
      return { status: 'forbidden', reason: error.message };
    }
    if (kind === 'invalid_session') {
      return { status: 'invalid_session', reason: error.message };
    }
    return { status: 'transient_error', reason: error.message };
  }

  if (!data) {
    // Confirm once before concluding the profile is genuinely absent.
    const confirmRace = await withTimeout(Promise.resolve(fetchProfileRow(sb, auth.user.id)), timeoutMs);
    if (confirmRace.timedOut || 'error' in confirmRace || confirmRace.value.error) {
      return { status: 'transient_error', reason: 'Could not verify profile' };
    }
    if (!confirmRace.value.data) {
      return { status: 'invalid_session', reason: 'Profile not found' };
    }
    data = confirmRace.value.data;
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
