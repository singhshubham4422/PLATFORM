import type { SupabaseClient } from '@supabase/supabase-js';
import { classifyAuthError, classifyOtpSendError, withTimeout } from '@platform/auth-classifier';
import type { Profile } from '../data/types';
import { ApiError } from '../data/source';
import type { AuthService } from './types';
import { DASHBOARD_AUTH_STORAGE_KEY } from './storage-key';

function hasLocalStoredSession(): boolean {
  if (typeof window === 'undefined' || !window.localStorage) return false;
  try {
    // The dashboard client persists under DASHBOARD_AUTH_STORAGE_KEY; also accept the
    // default sb-*-auth-token key shape for any client created without that option.
    const keys: string[] = [DASHBOARD_AUTH_STORAGE_KEY];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k !== DASHBOARD_AUTH_STORAGE_KEY && k.startsWith('sb-') && k.endsWith('-auth-token')) {
        keys.push(k);
      }
    }
    for (const k of keys) {
      const raw = window.localStorage.getItem(k);
      if (raw) {
        const parsed = JSON.parse(raw) as { user?: { id?: string } } | null;
        if (parsed?.user?.id) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export class SupabaseAuthService implements AuthService {
  private readonly sb: SupabaseClient;

  constructor(sb: SupabaseClient) {
    this.sb = sb;
  }

  async signInWithOtp(email: string): Promise<void> {
    const { error } = await this.sb.auth.signInWithOtp({ email, options: { shouldCreateUser: false } });
    if (error) {
      const kind = classifyOtpSendError(error);
      if (kind === 'connection_error') {
        throw new ApiError(0, 'CONNECTION_ERROR', 'Could not reach the sign-in service. Check your connection and try again.');
      }
      if (kind === 'rate_limited_or_server') {
        throw new ApiError(error.status || 429, 'RATE_LIMITED', 'Please try again shortly.');
      }
      throw new ApiError(400, 'OTP_SEND_FAILED', error.message);
    }
  }

  async verifyOtp(email: string, token: string): Promise<void> {
    const { error } = await this.sb.auth.verifyOtp({ email, token, type: 'email' });
    if (error) throw new ApiError(400, 'OTP_INVALID', error.message);
  }

  async loadProfile(): Promise<Profile | null> {
    const userRace = await withTimeout(this.sb.auth.getUser(), 5000);
    if (userRace.timedOut) {
      throw new ApiError(504, 'PROFILE_TRANSIENT', 'Timed out checking session');
    }
    if ('error' in userRace) {
      throw new ApiError(503, 'PROFILE_TRANSIENT', String(userRace.error));
    }
    let user = userRace.value;

    if (user.error) {
      const kind = classifyAuthError(user.error);
      if (kind === 'invalid_session') {
        const refRace = await withTimeout(this.sb.auth.refreshSession(), 5000);
        if (refRace.timedOut) {
          throw new ApiError(504, 'PROFILE_TRANSIENT', 'Timed out refreshing session');
        }
        if ('error' in refRace) {
          throw new ApiError(503, 'PROFILE_TRANSIENT', String(refRace.error));
        }
        if (refRace.value.error) {
          const rKind = classifyAuthError(refRace.value.error);
          if (rKind === 'invalid_session') return null;
          throw new ApiError(
            (refRace.value.error as { status?: number }).status || 503,
            'PROFILE_TRANSIENT',
            refRace.value.error.message,
          );
        }
        const retryRace = await withTimeout(this.sb.auth.getUser(), 5000);
        if (retryRace.timedOut || 'error' in retryRace) {
          throw new ApiError(503, 'PROFILE_TRANSIENT', 'Could not verify refreshed session');
        }
        user = retryRace.value;
      }
    }

    if (user.error) {
      const kind = classifyAuthError(user.error);
      if (kind === 'invalid_session') return null;
      if (kind === 'forbidden') throw new ApiError(403, 'PROFILE_FORBIDDEN', user.error.message);
      throw new ApiError((user.error as { status?: number }).status || 503, 'PROFILE_TRANSIENT', user.error.message);
    }
    if (!user.data.user) return null;

    const uid = user.data.user.id;
    let profRace = await withTimeout(Promise.resolve(this.sb.from('profiles').select('*').eq('id', uid).maybeSingle()), 5000);
    if (profRace.timedOut || 'error' in profRace) {
      throw new ApiError(503, 'PROFILE_TRANSIENT', 'Timed out loading profile');
    }
    let { data, error } = profRace.value;

    if (error && classifyAuthError(error) === 'refresh_and_retry') {
      const refRace = await withTimeout(this.sb.auth.refreshSession(), 5000);
      if (!refRace.timedOut && !('error' in refRace) && !refRace.value.error) {
        profRace = await withTimeout(Promise.resolve(this.sb.from('profiles').select('*').eq('id', uid).maybeSingle()), 5000);
        if (!profRace.timedOut && !('error' in profRace)) {
          data = profRace.value.data;
          error = profRace.value.error;
        }
      }
    }

    if (error) {
      const kind = classifyAuthError(error);
      if (kind === 'forbidden') {
        throw new ApiError(403, 'PROFILE_FORBIDDEN', error.message);
      }
      if (kind === 'invalid_session') {
        return null;
      }
      throw new ApiError(503, 'PROFILE_TRANSIENT', error.message);
    }

    if (!data) {
      // Confirm once before concluding the profile is genuinely absent.
      const confirm = await withTimeout(Promise.resolve(this.sb.from('profiles').select('*').eq('id', uid).maybeSingle()), 5000);
      if (confirm.timedOut || 'error' in confirm || confirm.value.error) {
        throw new ApiError(503, 'PROFILE_TRANSIENT', 'Could not confirm profile status');
      }
      return (confirm.value.data as Profile | null) ?? null;
    }

    return data as Profile;
  }

  async signOut(): Promise<void> {
    await this.sb.auth.signOut({ scope: 'local' });
  }

  async hasSession(timeoutMs = 5000): Promise<boolean> {
    const raced = await withTimeout(this.sb.auth.getSession(), timeoutMs);
    if (raced.timedOut || 'error' in raced) {
      return hasLocalStoredSession();
    }
    const { data, error } = raced.value;
    if (data.session) return true;
    if (error) {
      const kind = classifyAuthError(error);
      if (kind === 'invalid_session') return false;
      return hasLocalStoredSession();
    }
    return hasLocalStoredSession();
  }

  onAuthStateChange(callback: (event: string) => void): () => void {
    const { data } = this.sb.auth.onAuthStateChange((event) => callback(event));
    return () => data.subscription.unsubscribe();
  }
}
