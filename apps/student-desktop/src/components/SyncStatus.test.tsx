// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { SyncStatus } from './SyncStatus';
import type { OfflineSync, SyncStatus as Status } from '../lib/offline-sync';

function engineWith(status: Partial<Status>) {
  const full: Status = {
    state: 'idle',
    lastSuccessAt: null,
    lastError: null,
    pendingSubmissions: 0,
    pendingBatches: 0,
    parked: [],
    updatesAvailable: [],
    ...status,
  };
  const engine = {
    status: full,
    subscribe: (fn: (s: Status) => void) => {
      fn(full);
      return () => {};
    },
    syncNow: vi.fn(async () => full),
    retryParked: vi.fn(async () => {}),
    requeueParkedRetryable: vi.fn(async () => 1),
  };
  return engine;
}

afterEach(() => cleanup());

describe('SyncStatus', () => {
  it('offers a per-item retry and an old-bug requeue for parked submissions', () => {
    const engine = engineWith({ parked: [{ attemptId: 'abcdef12-0000-4000-8000-000000000000', error: 'OWNER_MISMATCH' }] });
    render(<SyncStatus engine={engine as unknown as OfflineSync} />);

    fireEvent.click(screen.getByText(/1 submission\(s\) refused by the server/i));
    expect(screen.getByText(/abcdef12 — OWNER_MISMATCH/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(engine.retryParked).toHaveBeenCalledWith('abcdef12-0000-4000-8000-000000000000');

    fireEvent.click(screen.getByRole('button', { name: /Requeue submissions refused by an older version/i }));
    expect(engine.requeueParkedRetryable).toHaveBeenCalled();
  });

  it('shows no parked list when nothing was refused', () => {
    render(<SyncStatus engine={engineWith({}) as unknown as OfflineSync} />);
    expect(screen.queryByText(/refused by the server/i)).toBeNull();
  });
});
