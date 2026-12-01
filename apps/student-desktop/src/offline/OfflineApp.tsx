import React, { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { BookOpen, ClipboardCheck, Code2, LogOut } from 'lucide-react';
import { SupabaseLogin } from '../components/SupabaseLogin';
import { SyncStatus } from '../components/SyncStatus';
import { AssessmentView } from '../platform/AssessmentView';
import { PlatformHome } from '../platform/PlatformHome';
import { getSupabase, loadProfileDetailed, type StudentProfile } from '../lib/supabase-client';
import { flushActivity, queueActivity, setActivityIdentity } from '../lib/activity-queue';
import { getOfflineSync, setSyncExpectedUser } from '../lib/offline-runtime';
import { offlineConfig } from '../lib/offline-config';
import { getCursor, setActiveUser, setCursor } from '../lib/offline-store';
import { setBrowserStoreUser } from '../lib/local-store';

const PROFILE_CURSOR = 'profile:v1';

type Section = 'platform' | 'assessments' | 'playground';

// Monaco is large: load the playground only when it is opened.
const Playground = lazy(() =>
  import('../platform/Playground').then((m) => ({ default: m.Playground })),
);

const APP_VERSION = '0.5.0';

/** Offline-first shell (VITE_OFFLINE_FIRST=1): Supabase sign-in, Platform, and the sync engine. */
export const OfflineApp: React.FC = () => {
  const [profile, setProfile] = useState<StudentProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [configError, setConfigError] = useState('');
  const [section, setSection] = useState<Section>('platform');
  const sessionStart = useRef(0);

  useEffect(() => {
    try {
      offlineConfig();
    } catch (e) {
      setConfigError(e instanceof Error ? e.message : String(e));
      setLoading(false);
      return;
    }
    void (async () => {
      try {
        const sb = getSupabase();
        const { data: sessionData } = await sb.auth.getSession();
        const sessionUser = sessionData.session?.user;
        if (!sessionUser) {
          await setActiveUser(null);
          setBrowserStoreUser(null);
          setSyncExpectedUser(null);
          return;
        }
        await setActiveUser(sessionUser.id);
        setBrowserStoreUser(sessionUser.id);
        setSyncExpectedUser(sessionUser.id);
        const cached = JSON.parse(
          (await getCursor(PROFILE_CURSOR).catch(() => null)) ?? 'null',
        ) as StudentProfile | null;
        // Restore cached profile immediately if it matches the stored session so offline or slow
        // startup never flashes the login screen or blocks access to downloaded courses.
        if (cached?.id === sessionUser.id && cached.status === 'ACTIVE' && cached.role === 'STUDENT') {
          setProfile(cached);
        }

        if (!navigator.onLine) {
          return;
        }

        const res = await loadProfileDetailed(sb);
        if (res.status === 'ok') {
          if (res.profile.status === 'ACTIVE' && res.profile.role === 'STUDENT') {
            setProfile(res.profile);
            await setCursor(PROFILE_CURSOR, JSON.stringify(res.profile)).catch(() => undefined);
          } else {
            await setCursor(PROFILE_CURSOR, 'null').catch(() => undefined);
            await sb.auth.signOut({ scope: 'local' }).catch(() => undefined);
            setProfile(null);
          }
        } else if (res.status === 'invalid_session') {
          // Server definitively rejected the session/account: sign out locally while keeping offline work.
          await setCursor(PROFILE_CURSOR, 'null').catch(() => undefined);
          await sb.auth.signOut({ scope: 'local' }).catch(() => undefined);
          setProfile(null);
        }
        // On transient_error (network, 429, 5xx), keep the cached signed-in profile.
      } catch {
        // Keep any restored cached profile on unexpected transient errors.
      } finally {
        setLoading(false);
      }
    })();
  }, []);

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
    const refreshIfOnline = () => {
      if (!navigator.onLine) return;
      void getSupabase().auth.startAutoRefresh();
      void getSupabase().auth.getSession().catch(() => undefined);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refreshIfOnline();
    };
    window.addEventListener('beforeunload', end);
    window.addEventListener('online', refreshIfOnline);
    window.addEventListener('focus', refreshIfOnline);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('beforeunload', end);
      window.removeEventListener('online', refreshIfOnline);
      window.removeEventListener('focus', refreshIfOnline);
      document.removeEventListener('visibilitychange', onVisibility);
      stop();
    };
  }, [profile]);

  async function logout() {
    const sync = getOfflineSync();
    if (sync.status.pendingSubmissions + sync.status.pendingBatches > 0) {
      const confirmed = window.confirm(
        'You have unsynced work on this device. Signing out now will try to sync first, but if offline your unsynced work stays on this device. Sign out anyway?',
      );
      if (!confirmed) return;
    }
    queueActivity('session_ended', {}, { durationMs: Date.now() - sessionStart.current });
    await flushActivity().catch(() => undefined);
    await sync.syncNow().catch(() => undefined);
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
  if (!profile) {
    return (
      <SupabaseLogin
        onSuccess={async (p) => {
          await setActiveUser(p.id);
          setBrowserStoreUser(p.id);
          setSyncExpectedUser(p.id);
          // Keep a local copy of the profile so the app opens offline next time.
          void setCursor(PROFILE_CURSOR, JSON.stringify(p)).catch(() => undefined);
          setProfile(p);
        }}
      />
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
