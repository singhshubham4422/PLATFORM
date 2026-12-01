import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Profile } from '../data/types';
import { GENERIC_OTP_MESSAGE, type AuthService } from './types';

type AuthState = 'loading' | 'signed_out' | 'active';

interface AuthContextValue {
  state: AuthState;
  profile: Profile | null;
  message: string | null;
  error: string | null;
  sending: boolean;
  verifying: boolean;
  signIn(email: string): Promise<boolean>;
  verify(email: string, token: string): Promise<void>;
  signOut(): Promise<void>;
  clearMessages(): void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ service, children }: { service: AuthService; children: ReactNode }) {
  const [state, setState] = useState<AuthState>('loading');
  const [profile, setProfile] = useState<Profile | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [verifying, setVerifying] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: number | undefined;

    let settled = false;
    const restore = async (attempt = 0) => {
      try {
        if (!(await service.hasSession())) {
          settled = true;
          if (!cancelled) setState('signed_out');
          return;
        }
        const loaded = await service.loadProfile();
        if (cancelled) return;
        if (!loaded || loaded.status === 'DISABLED') {
          await service.signOut();
          settled = true;
          if (!cancelled) {
            setError('Account not active');
            setState('signed_out');
          }
          return;
        }
        settled = true;
        setProfile((prev) => (prev && prev.id === loaded.id && prev.status === loaded.status && prev.role === loaded.role ? prev : loaded));
        setState('active');
      } catch (err) {
        if (cancelled) return;
        const code = err instanceof Error && 'code' in err ? (err as { code?: string }).code : undefined;
        if (code === 'PROFILE_FORBIDDEN') {
          // 403 is a permission error, never a logout trigger.
          settled = true;
          setError('Permission denied while loading your profile.');
          return;
        }
        if (code === 'PROFILE_TRANSIENT' || err instanceof TypeError) {
          // Keep session on network/429/5xx; retry with exponential backoff + jitter.
          const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5)) + Math.floor(Math.random() * 500);
          retryTimer = window.setTimeout(() => void restore(attempt + 1), delay);
          return;
        }
        settled = true;
        setState('signed_out');
      }
    };

    void restore(0);
    const refreshOnResume = () => {
      if (!settled) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      void restore(0);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refreshOnResume();
    };
    window.addEventListener('online', refreshOnResume);
    window.addEventListener('focus', refreshOnResume);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      window.removeEventListener('online', refreshOnResume);
      window.removeEventListener('focus', refreshOnResume);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [service]);

  const signIn = useCallback(
    async (email: string): Promise<boolean> => {
      setSending(true);
      setError(null);
      setMessage(null);
      try {
        await service.signInWithOtp(email);
        setMessage(GENERIC_OTP_MESSAGE);
        return true;
      } catch (err) {
        const isConn =
          (err instanceof Error && 'code' in err && (err as { code?: string }).code === 'CONNECTION_ERROR') ||
          (err instanceof TypeError);
        if (isConn) {
          setError('Could not reach the sign-in service. Check your connection and try again.');
          return false;
        }
        // Deliberately generic: an unknown address and other non-network errors look the same.
        setMessage(GENERIC_OTP_MESSAGE);
        return true;
      } finally {
        setSending(false);
      }
    },
    [service],
  );

  const verify = useCallback(
    async (email: string, token: string) => {
      setVerifying(true);
      setError(null);
      try {
        await service.verifyOtp(email, token);
        const loaded = await service.loadProfile();
        if (!loaded || loaded.status === 'DISABLED') {
          await service.signOut();
          setError('Account not active');
          setState('signed_out');
          return;
        }
        setProfile(loaded);
        setMessage(null);
        setState('active');
      } catch {
        setError('That code is not valid');
      } finally {
        setVerifying(false);
      }
    },
    [service],
  );

  const signOut = useCallback(async () => {
    await service.signOut();
    setProfile(null);
    setMessage(null);
    setError(null);
    setState('signed_out');
  }, [service]);

  const clearMessages = useCallback(() => {
    setMessage(null);
    setError(null);
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ state, profile, message, error, sending, verifying, signIn, verify, signOut, clearMessages }),
    [state, profile, message, error, sending, verifying, signIn, verify, signOut, clearMessages],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside AuthProvider');
  return value;
}
