import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Profile } from '../data/types';
import { GENERIC_OTP_MESSAGE, type AuthService } from './types';

type AuthState = 'loading' | 'reconnecting' | 'forbidden' | 'signed_out' | 'active';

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
  retryRestore(): void;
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
  const [restoreSeq, setRestoreSeq] = useState(0);
  const lastFocusRefresh = useRef(0);

  const retryRestore = useCallback(() => setRestoreSeq((n) => n + 1), []);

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
        setError(null);
        setProfile((prev) => (prev && prev.id === loaded.id && prev.status === loaded.status && prev.role === loaded.role ? prev : loaded));
        setState('active');
      } catch (err) {
        if (cancelled) return;
        const code = err instanceof Error && 'code' in err ? (err as { code?: string }).code : undefined;
        if (code === 'PROFILE_FORBIDDEN') {
          settled = true;
          setError('Permission denied while loading your profile.');
          setState('forbidden');
          return;
        }
        // Keep session on network/429/5xx or unknown transient error; retry with exponential backoff + jitter.
        setState((prev) => (prev === 'active' ? 'active' : 'reconnecting'));
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5)) + Math.floor(Math.random() * 500);
        retryTimer = window.setTimeout(() => void restore(attempt + 1), delay);
      }
    };

    void restore(0);
    const unsubscribe = service.onAuthStateChange?.((event) => {
      if (event === 'SIGNED_OUT') {
        settled = true;
        setProfile(null);
        setState('signed_out');
      }
    });
    const refreshOnResume = (force = false) => {
      if (!settled && !force) return;
      const now = Date.now();
      if (!force && now - lastFocusRefresh.current < 30_000) return;
      lastFocusRefresh.current = now;
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      void restore(0);
    };
    const onOnline = () => refreshOnResume(true);
    const onFocus = () => refreshOnResume(false);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refreshOnResume(false);
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      unsubscribe?.();
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [service, restoreSeq]);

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
        const code = err instanceof Error && 'code' in err ? (err as { code?: string }).code : undefined;
        if (code === 'CONNECTION_ERROR' || err instanceof TypeError) {
          setError('Could not reach the sign-in service. Check your connection and try again.');
          return false;
        }
        if (code === 'RATE_LIMITED') {
          setError('Please try again shortly.');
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
      } catch {
        setError('That code is not valid');
        setVerifying(false);
        return;
      }
      try {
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
      } catch (err) {
        const code = err instanceof Error && 'code' in err ? (err as { code?: string }).code : undefined;
        if (code === 'PROFILE_FORBIDDEN') {
          setError('Permission denied while loading your profile.');
          setState('forbidden');
        } else {
          // Keep the session and enter reconnecting state so it restores automatically.
          setError('Signed in, but could not load your profile. Retrying…');
          setState('reconnecting');
          setRestoreSeq((n) => n + 1);
        }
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
    () => ({ state, profile, message, error, sending, verifying, signIn, verify, signOut, retryRestore, clearMessages }),
    [state, profile, message, error, sending, verifying, signIn, verify, signOut, retryRestore, clearMessages],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside AuthProvider');
  return value;
}
