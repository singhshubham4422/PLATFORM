// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

const mocks = vi.hoisted(() => ({
  inspectStoredSession: vi.fn(),
  loadProfileDetailed: vi.fn(),
  getSupabase: vi.fn(),
  flushActivity: vi.fn(async () => {}),
  queueActivity: vi.fn(),
  setActivityIdentity: vi.fn((_identity: unknown): void => {}),
  getOfflineSync: vi.fn(),
  setSyncExpectedUser: vi.fn(),
  getCursor: vi.fn(async (_stream: string): Promise<string | null> => null),
  setActiveUser: vi.fn(async (_userId: string | null): Promise<void> => {}),
  setCursor: vi.fn(async (_stream: string, _value: string): Promise<void> => {}),
  setBrowserStoreUser: vi.fn(),
  offlineConfig: vi.fn(),
}));

vi.mock('../lib/supabase-client', () => ({
  getSupabase: mocks.getSupabase,
  inspectStoredSession: mocks.inspectStoredSession,
  loadProfileDetailed: mocks.loadProfileDetailed,
}));
vi.mock('../lib/activity-queue', () => ({
  flushActivity: mocks.flushActivity,
  queueActivity: mocks.queueActivity,
  setActivityIdentity: mocks.setActivityIdentity,
}));
vi.mock('../lib/offline-runtime', () => ({
  getOfflineSync: mocks.getOfflineSync,
  setSyncExpectedUser: mocks.setSyncExpectedUser,
}));
vi.mock('../lib/offline-store', () => ({
  getCursor: mocks.getCursor,
  setActiveUser: mocks.setActiveUser,
  setCursor: mocks.setCursor,
}));
vi.mock('../lib/local-store', () => ({ setBrowserStoreUser: mocks.setBrowserStoreUser }));
vi.mock('../lib/offline-config', () => ({ offlineConfig: mocks.offlineConfig }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: vi.fn(() => false) }));
vi.mock('../components/SyncStatus', () => ({ SyncStatus: () => null }));
vi.mock('../platform/PlatformHome', () => ({ PlatformHome: () => null }));
vi.mock('../platform/AssessmentView', () => ({ AssessmentView: () => null }));

import { OfflineApp } from './OfflineApp';

const PROFILE = {
  id: 'u1',
  email: 'a@college.edu',
  fullName: 'Student A',
  role: 'STUDENT' as const,
  organizationId: 'o1',
  status: 'ACTIVE' as const,
};

let authCallback: ((event: string) => void) | null = null;

function fakeSb() {
  return {
    auth: {
      onAuthStateChange: (cb: (event: string) => void) => {
        authCallback = cb;
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      },
      signInWithOtp: vi.fn(async () => ({ error: null })),
      verifyOtp: vi.fn(async () => ({ error: null })),
      getUser: vi.fn(async () => ({ data: { user: { id: 'u1' } }, error: null })),
      getSession: vi.fn(async () => ({ data: { session: null }, error: null })),
      signOut: vi.fn(async () => ({ error: null })),
      startAutoRefresh: vi.fn(),
    },
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
    }),
  };
}

let syncEngine: {
  status: { pendingSubmissions: number; pendingBatches: number };
  syncNow: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  vi.clearAllMocks();
  authCallback = null;
  syncEngine = {
    status: { pendingSubmissions: 0, pendingBatches: 0 },
    syncNow: vi.fn(async () => ({})),
    cancel: vi.fn(),
    start: vi.fn(() => () => {}),
  };
  mocks.getSupabase.mockReturnValue(fakeSb());
  mocks.getOfflineSync.mockReturnValue(syncEngine);
  mocks.getCursor.mockResolvedValue(null);
  mocks.flushActivity.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe('OfflineApp startup', () => {
  it('shows the reconnect screen (not the login form) for a known session with no cached profile while offline', async () => {
    mocks.inspectStoredSession.mockResolvedValue({ kind: 'refresh_failed_transient', userId: 'u1', reason: 'offline' });
    mocks.loadProfileDetailed.mockResolvedValue({ status: 'transient_error', reason: 'offline' });

    render(<OfflineApp />);

    await screen.findByText(/Reconnect once to finish updating/i);
    expect(screen.queryByLabelText(/College e-mail address/i)).toBeNull();
    expect(mocks.setActiveUser).toHaveBeenCalledWith('u1');
  });

  it('opens straight into the workspace from a matching cached profile while offline', async () => {
    mocks.inspectStoredSession.mockResolvedValue({ kind: 'valid', userId: 'u1' });
    mocks.getCursor.mockResolvedValue(JSON.stringify(PROFILE));
    mocks.loadProfileDetailed.mockResolvedValue({ status: 'transient_error', reason: 'offline' });

    render(<OfflineApp />);

    await screen.findByRole('button', { name: /Sign out/i });
    expect(screen.queryByText(/Reconnect once to finish updating/i)).toBeNull();
    expect(screen.queryByLabelText(/College e-mail address/i)).toBeNull();
  });

  it('shows the login form when there is no stored session', async () => {
    mocks.inspectStoredSession.mockResolvedValue({ kind: 'no_session' });

    render(<OfflineApp />);

    await screen.findByLabelText(/College e-mail address/i);
    expect(screen.queryByText(/Reconnect once to finish updating/i)).toBeNull();
  });

  it('opens the recover-old-work screen from the login form and returns to sign in', async () => {
    mocks.inspectStoredSession.mockResolvedValue({ kind: 'no_session' });

    render(<OfflineApp />);

    fireEvent.click(await screen.findByRole('button', { name: /Recover old work from this computer/i }));
    await screen.findByRole('heading', { name: /Recover old work/i });
    expect(screen.queryByLabelText(/College e-mail address/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Back to sign in/i }));
    await screen.findByLabelText(/College e-mail address/i);
  });
});

describe('OfflineApp sign-out', () => {
  it('flushes buffered activity for its owner before clearing identity and active user', async () => {
    mocks.inspectStoredSession.mockResolvedValue({ kind: 'valid', userId: 'u1' });
    mocks.getCursor.mockResolvedValue(JSON.stringify(PROFILE));
    mocks.loadProfileDetailed.mockResolvedValue({ status: 'ok', profile: PROFILE });

    render(<OfflineApp />);
    await screen.findByRole('button', { name: /Sign out/i });

    const order: string[] = [];
    mocks.flushActivity.mockImplementation(async () => {
      order.push('flush');
    });
    mocks.setActivityIdentity.mockImplementation(() => {
      order.push('identity');
    });
    mocks.setActiveUser.mockImplementation(async (u: string | null) => {
      order.push(`active:${u}`);
    });

    authCallback!('SIGNED_OUT');

    await waitFor(() => expect(order).toContain('active:null'));
    expect(order).toContain('flush');
    expect(order.indexOf('flush')).toBeLessThan(order.indexOf('identity'));
    expect(order.indexOf('flush')).toBeLessThan(order.indexOf('active:null'));
    expect(syncEngine.cancel).toHaveBeenCalled();
  });

  it('ignores a restore that resolves after SIGNED_OUT (no cross-user state)', async () => {
    let resolveInspect!: (v: unknown) => void;
    mocks.inspectStoredSession.mockImplementation(
      () => new Promise((r) => { resolveInspect = r; }),
    );
    mocks.loadProfileDetailed.mockResolvedValue({ status: 'ok', profile: PROFILE });

    render(<OfflineApp />);
    await waitFor(() => expect(authCallback).not.toBeNull());
    // The user is signed out while the restore is still waiting on the session check.
    authCallback!('SIGNED_OUT');
    // The stale restore now resolves with the previous user; it must not open the workspace.
    resolveInspect({ kind: 'valid', userId: 'u1' });

    await screen.findByLabelText(/College e-mail address/i);
    expect(screen.queryByRole('button', { name: /Sign out/i })).toBeNull();
  });
});
