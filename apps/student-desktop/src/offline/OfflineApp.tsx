import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { BookOpen, ClipboardCheck, Code2, LogOut } from 'lucide-react';
import { SupabaseLogin } from '../components/SupabaseLogin';
import { SyncStatus } from '../components/SyncStatus';
import { AssessmentView } from '../platform/AssessmentView';
import { PlatformHome } from '../platform/PlatformHome';
import { getSupabase, inspectStoredSession, loadProfileDetailed, type StudentProfile } from '../lib/supabase-client';
import { flushActivity, queueActivity, setActivityIdentity } from '../lib/activity-queue';
import { getOfflineSync, setSyncExpectedUser } from '../lib/offline-runtime';
import { offlineConfig } from '../lib/offline-config';
import { getCursor, setActiveUser, setCursor } from '../lib/offline-store';
import { setBrowserStoreUser } from '../lib/local-store';
import { RecoveryScreen } from './RecoveryScreen';

const PROFILE_CURSOR = 'profile:v1';
// Sign-out must not hang on a slow network: bound the final sync so the session always drops.
const LOGOUT_SYNC_TIMEOUT_MS = 5000;
// How often the "reconnect to finish updating" screen retries automatically.
const RECONNECT_RETRY_MS = 5000;

type Section = 'platform' | 'assessments' | 'playground';

// Monaco is large: load the playground only when it is opened.
const Playground = lazy(() =>
  import('../platform/Playground').then((m) => ({ default: m.Playground })),
);

declare const __APP_VERSION__: string | undefined;
const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.5.0';

/** Offline-first shell (VITE_OFFLINE_FIRST=1): Supabase sign-in, Platform, and the sync engine. */
export const OfflineApp: React.FC = () => {
  const [profile, setProfile] = useState<StudentProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState('');
  const [configError, setConfigError] = useState('');
  const [reconnecting, setReconnecting] = useState(false);
  const [section, setSection] = useState<Section>('platform');
  const [showRecovery, setShowRecovery] = useState(false);
  const sessionStart = useRef(0);
  const lastFocusRefresh = useRef(0);
  // Guards against a late async result overwriting newer state or another user's state.
  const restoreGen = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const clearRetry = useCallback(() => {
    if (retryTimer.current) clearInterval(retryTimer.current);
    retryTimer.current = null;
  }, []);

  // One restore routine, shared by first launch, the Retry button, regaining focus/online and
  // the automatic reconnect retry. A generation guard makes a stale result a no-op.
  const restore = useCallback(async (isRetry = false) => {
    const gen = ++restoreGen.current;
    const stale = () => gen !== restoreGen.current;
    if (!isRetry) setLoading(true);
    try {
      const sb = getSupabase();
      const stored = await inspectStoredSession(sb);
      if (stale()) return;
      if (stored.kind === 'no_session') {
        await setActiveUser(null);
        setBrowserStoreUser(null);
        setSyncExpectedUser(null);
        setReconnecting(false);
        return;
      }
      if (stored.kind === 'revoked') {
        await setActiveUser(null);
        setBrowserStoreUser(null);
        setSyncExpectedUser(null);
        await sb.auth.signOut({ scope: 'local' }).catch(() => undefined);
        setReconnecting(false);
        return;
      }

      const uid = stored.userId;
      let hadProfile = false;
      if (uid) {
        await setActiveUser(uid);
        setBrowserStoreUser(uid);
        setSyncExpectedUser(uid);
        if (stale()) return;
        const cached = JSON.parse(
          (await getCursor(PROFILE_CURSOR).catch(() => null)) ?? 'null',
        ) as StudentProfile | null;
        if (stale()) return;
        // Restore the cached profile immediately if it matches the stored session so offline or
        // slow startup never flashes the login screen or blocks access to downloaded courses.
        if (cached?.id === uid && cached.status === 'ACTIVE' && cached.role === 'STUDENT') {
          setProfile(cached);
          setLoading(false);
          setReconnecting(false);
          hadProfile = true;
        }
      }

      const res = await loadProfileDetailed(sb);
      if (stale()) return;
      if (res.status === 'ok') {
        if (res.profile.status === 'ACTIVE' && res.profile.role === 'STUDENT') {
          await setActiveUser(res.profile.id);
          setBrowserStoreUser(res.profile.id);
          setSyncExpectedUser(res.profile.id);
          setProfile(res.profile);
          setAuthError('');
          setReconnecting(false);
          hadProfile = true;
          await setCursor(PROFILE_CURSOR, JSON.stringify(res.profile)).catch(() => undefined);
        } else {
          await setCursor(PROFILE_CURSOR, 'null').catch(() => undefined);
          await sb.auth.signOut({ scope: 'local' }).catch(() => undefined);
          setProfile(null);
          setReconnecting(false);
        }
      } else if (res.status === 'invalid_session') {
        // Server definitively rejected the session/account: sign out locally while keeping offline work.
        await setCursor(PROFILE_CURSOR, 'null').catch(() => undefined);
        await sb.auth.signOut({ scope: 'local' }).catch(() => undefined);
        setProfile(null);
        setReconnecting(false);
      } else if (res.status === 'forbidden') {
        setAuthError(res.reason || 'Permission denied while loading your profile.');
      } else if (uid && !hadProfile) {
        // Upgrade/offline case: the session is valid for uid but the cached profile was quarantined
        // by the v5 migration and the network is unavailable. Show the "reconnect to finish
        // updating" screen and retry — never fall back to the login form.
        setReconnecting(true);
        setAuthError('');
      } else if (!hadProfile) {
        setAuthError(res.reason || 'Could not reach the sign-in service.');
      }
    } catch (e) {
      if (!stale()) setAuthError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!stale()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    try {
      offlineConfig();
    } catch (e) {
      setConfigError(e instanceof Error ? e.message : String(e));
      setLoading(false);
      return;
    }
    const sb = getSupabase();
    const signedOut = async () => {
      // Bump the generation first so any in-flight restore can never repopulate state after
      // sign-out (which could show another user's data on this shared PC).
      restoreGen.current++;
      // Persist buffered activity for its owner BEFORE dropping the identity/session, so no
      // events are lost and nothing is written under a different user.
      await flushActivity().catch(() => undefined);
      setActivityIdentity(null);
      getOfflineSync().cancel();
      setSyncExpectedUser(null);
      await setActiveUser(null).catch(() => undefined);
      setBrowserStoreUser(null);
      setProfile(null);
      setAuthError('');
      setReconnecting(false);
      setLoading(false);
      clearRetry();
    };
    const { data: authSub } = sb.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') void signedOut();
    });

    void restore();

    return () => {
      authSub.subscription.unsubscribe();
      clearRetry();
    };
  }, [restore, clearRetry]);

  // While the reconnect screen is shown (session known, profile not loaded), retry automatically
  // and again whenever connectivity returns, so "reconnect once" usually completes on its own.
  useEffect(() => {
    if (!reconnecting) {
      clearRetry();
      return;
    }
    retryTimer.current = setInterval(() => void restore(true), RECONNECT_RETRY_MS);
    const onOnline = () => void restore(true);
    window.addEventListener('online', onOnline);
    return () => {
      clearRetry();
      window.removeEventListener('online', onOnline);
    };
  }, [reconnecting, restore, clearRetry]);

  useEffect(() => {
    if (!profile) return;
    setActivityIdentity({ userId: profile.id, organizationId: profile.organizationId });
    sessionStart.current = Date.now();
    queueActivity('session_started', {}, { appVersion: APP_VERSION });
    const stop = getOfflineSync().start();
    const end = () => {
      queueActivity('session_ended', {}, { durationMs: Date.now() - sessionStart.current });
      void flushActivity();
    };
    const refreshIfOnline = (force = false) => {
      const now = Date.now();
      if (!force && now - lastFocusRefresh.current < 30_000) return;
      lastFocusRefresh.current = now;
      void getSupabase().auth.startAutoRefresh();
      void getSupabase().auth.getSession().catch(() => undefined);
    };
    const onOnline = () => refreshIfOnline(true);
    const onFocus = () => refreshIfOnline(false);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refreshIfOnline(false);
    };
    window.addEventListener('beforeunload', end);
    window.addEventListener('online', onOnline);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('beforeunload', end);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      stop();
    };
  }, [profile]);

  async function logout() {
    // Invalidate any in-flight restore so a late result cannot reopen the workspace after sign-out.
    restoreGen.current++;
    const sync = getOfflineSync();
    if (sync.status.pendingSubmissions + sync.status.pendingBatches > 0) {
      const confirmed = window.confirm(
        'You have unsynced work on this device. Signing out now will try to sync first, but if offline your unsynced work stays on this device. Sign out anyway?',
      );
      if (!confirmed) return;
    }
    queueActivity('session_ended', {}, { durationMs: Date.now() - sessionStart.current });
    await flushActivity().catch(() => undefined);
    // Bound the final sync so a slow network cannot block sign-out.
    await Promise.race([
      sync.syncNow().catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, LOGOUT_SYNC_TIMEOUT_MS)),
    ]);
    setActivityIdentity(null);
    sync.cancel();
    setSyncExpectedUser(null);
    await setCursor(PROFILE_CURSOR, 'null').catch(() => undefined);
    await setActiveUser(null).catch(() => undefined);
    setBrowserStoreUser(null);
    await getSupabase()
      .auth.signOut({ scope: 'local' })
      .catch(() => undefined);
    setProfile(null);
    setReconnecting(false);
  }

  if (configError) {
    return (
      <div className="loading-screen">
        <span className="brand-mark">P</span>
        <p role="alert">This build is not configured for online sync. {configError}</p>
      </div>
    );
  }
  if (loading) {
    return (
      <div className="loading-screen">
        <span className="brand-mark">P</span>
        <p>Opening Student Workspace…</p>
      </div>
    );
  }
  if (reconnecting && !profile) {
    // Signed in (a valid session exists for a known user) but the profile could not be loaded yet —
    // typically an upgraded install starting offline. Never show the login form here.
    return (
      <div className="loading-screen">
        <span className="brand-mark">P</span>
        <p role="status">Signed in. Reconnect once to finish updating your workspace.</p>
        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <button className="btn btn-primary" onClick={() => void restore(true)}>
            Retry
          </button>
          <button className="btn" onClick={() => void logout()}>
            Sign out
          </button>
        </div>
      </div>
    );
  }
  if (!profile && authError) {
    return (
      <div className="loading-screen">
        <span className="brand-mark">P</span>
        <p role="alert">{authError}</p>
        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <button className="btn btn-primary" onClick={() => void restore(true)}>
            Retry
          </button>
          <button className="btn" onClick={() => void logout()}>
            Sign out
          </button>
        </div>
      </div>
    );
  }
  if (!profile) {
    if (showRecovery) {
      return <RecoveryScreen onBack={() => setShowRecovery(false)} />;
    }
    return (
      <div>
        <SupabaseLogin
          onSuccess={async (p) => {
            // A completed sign-in is a new user epoch: discard any stale restore result.
            restoreGen.current++;
            await setActiveUser(p.id);
            setBrowserStoreUser(p.id);
            setSyncExpectedUser(p.id);
            // Keep a local copy of the profile so the app opens offline next time.
            void setCursor(PROFILE_CURSOR, JSON.stringify(p)).catch(() => undefined);
            setProfile(p);
          }}
        />
        <div style={{ textAlign: 'center', padding: '0 16px 24px' }}>
          <button className="btn" onClick={() => setShowRecovery(true)}>
            Recover old work from this computer
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="hr-app hr-app-sidebar">
      <aside
        className="hr-sidebar"
        aria-label="Main navigation"
        style={{ display: 'flex', flexDirection: 'column' }}
      >
        <div style={{ padding: 16 }}>
          <span className="brand-mark">P</span>
          <p style={{ margin: '8px 0 0', fontWeight: 600 }}>{profile.fullName}</p>
          <p className="muted-text" style={{ margin: 0, fontSize: 12 }}>
            {profile.email}
          </p>
        </div>
        <nav style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '0 8px' }}>
          <button
            className={`btn ${section === 'platform' ? 'btn-primary' : ''}`}
            aria-current={section === 'platform' ? 'page' : undefined}
            onClick={() => setSection('platform')}
          >
            <BookOpen size={15} /> Platform
          </button>
          <button
            className={`btn ${section === 'assessments' ? 'btn-primary' : ''}`}
            aria-current={section === 'assessments' ? 'page' : undefined}
            onClick={() => setSection('assessments')}
          >
            <ClipboardCheck size={15} /> Assessments
          </button>
          <button
            className={`btn ${section === 'playground' ? 'btn-primary' : ''}`}
            aria-current={section === 'playground' ? 'page' : undefined}
            onClick={() => setSection('playground')}
          >
            <Code2 size={15} /> Playground
          </button>
        </nav>
        <div style={{ marginTop: 'auto' }}>
          <SyncStatus engine={getOfflineSync()} />
          <button className="btn" style={{ margin: 12 }} onClick={() => void logout()}>
            <LogOut size={15} /> Sign out
          </button>
        </div>
      </aside>
      <main className="hr-main">
        {section === 'platform' && <PlatformHome />}
        {section === 'assessments' && <AssessmentView />}
        {section === 'playground' && (
          <Suspense fallback={<p style={{ padding: 20 }}>Opening the playground…</p>}>
            <Playground />
          </Suspense>
        )}
      </main>
    </div>
  );
};
