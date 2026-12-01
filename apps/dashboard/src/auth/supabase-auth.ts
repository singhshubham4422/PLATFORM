import type { SupabaseClient } from '@supabase/supabase-js';
import type { Profile } from '../data/types';
import { ApiError } from '../data/source';
import type { AuthService } from './types';

export class SupabaseAuthService implements AuthService {
  private readonly sb: SupabaseClient;

  constructor(sb: SupabaseClient) {
    this.sb = sb;
  }

  async signInWithOtp(email: string): Promise<void> {
    const { error } = await this.sb.auth.signInWithOtp({ email, options: { shouldCreateUser: false } });
    if (error) {
      if (error.name === 'AuthRetryableFetchError' && !error.status) {
        throw new ApiError(0, 'CONNECTION_ERROR', 'Could not reach the sign-in service. Check your connection and try again.');
      }
      throw new ApiError(400, 'OTP_SEND_FAILED', error.message);
    }
  }

  async verifyOtp(email: string, token: string): Promise<void> {
    const { error } = await this.sb.auth.verifyOtp({ email, token, type: 'email' });
    if (error) throw new ApiError(400, 'OTP_INVALID', error.message);
  }

  async loadProfile(): Promise<Profile | null> {
    let user = await this.sb.auth.getUser();
    if (user.error) {
      const status = (user.error as { status?: number }).status ?? 0;
      if (status === 401) {
        const refreshed = await this.sb.auth.refreshSession();
        if (refreshed.error) {
          const rStatus = (refreshed.error as { status?: number }).status ?? 0;
          if (rStatus === 0 || rStatus === 429 || rStatus >= 500) {
            throw new ApiError(rStatus || 503, 'PROFILE_TRANSIENT', refreshed.error.message);
          }
          return null;
        }
        user = await this.sb.auth.getUser();
      }
    }
    if (user.error) {
      const status = (user.error as { status?: number }).status ?? 0;
      if (status === 401) return null;
      if (status === 403) throw new ApiError(403, 'PROFILE_FORBIDDEN', user.error.message);
      throw new ApiError(status || 503, 'PROFILE_TRANSIENT', user.error.message);
    }
    if (!user.data.user) return null;
    const { data, error } = await this.sb.from('profiles').select('*').eq('id', user.data.user.id).maybeSingle();
    if (error) {
      const code = (error as { code?: string }).code;
      if (code === 'PGRST301' || code === '42501') {
        throw new ApiError(403, 'PROFILE_FORBIDDEN', error.message);
      }
      throw new ApiError(503, 'PROFILE_TRANSIENT', error.message);
    }
    return (data as Profile | null) ?? null;
  }

  async signOut(): Promise<void> {
    await this.sb.auth.signOut({ scope: 'local' });
  }

  async hasSession(): Promise<boolean> {
    const { data } = await this.sb.auth.getSession();
    return Boolean(data.session);
  }
}
