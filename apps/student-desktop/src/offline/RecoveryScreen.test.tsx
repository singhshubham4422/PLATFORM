// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(() => true),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
  isTauri: mocks.isTauri,
}));

import { RecoveryScreen } from './RecoveryScreen';

function summary(overrides: Record<string, unknown> = {}) {
  return {
    quarantined: [
      { sourceTable: 'code_drafts', count: 1 },
      { sourceTable: 'attempts', count: 2 },
      { sourceTable: 'course_cache', count: 0 },
    ],
    batchesTotal: 2,
    batchesValid: 1,
    batchesMismatch: 1,
    batchesMissing: 0,
    batchBytes: 512,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isTauri.mockReturnValue(true);
});

afterEach(() => cleanup());

describe('RecoveryScreen', () => {
  it('shows counts only, with no per-row content', async () => {
    mocks.invoke.mockResolvedValue(summary());
    render(<RecoveryScreen onBack={() => {}} />);

    await screen.findByText('Drafts: 1');
    expect(screen.getByText('Practice attempts: 2')).toBeTruthy();
    expect(screen.getByText(/Activity batches: 2 \(1 verified, 1 failed check\)/)).toBeTruthy();
    // Zero-count sources are hidden; no draft/attempt body is ever shown.
    expect(screen.queryByText(/Course downloads/)).toBeNull();
    expect(screen.getByRole('button', { name: /Export to file/i })).toBeTruthy();
  });

  it('exports to a user-chosen file and reports the saved path', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'recovery_summary') return summary();
      if (cmd === 'recovery_export') return { path: 'C:\\Users\\me\\recovered-work.json' };
      throw new Error(`unexpected ${cmd}`);
    });
    render(<RecoveryScreen onBack={() => {}} />);

    fireEvent.click(await screen.findByRole('button', { name: /Export to file/i }));
    await screen.findByText('Saved to C:\\Users\\me\\recovered-work.json');
    expect(mocks.invoke).toHaveBeenCalledWith('recovery_export');
  });

  it('treats a cancelled save dialog as a cancellation, not an error', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'recovery_summary') return summary();
      throw new Error('EXPORT_CANCELLED: no file chosen');
    });
    render(<RecoveryScreen onBack={() => {}} />);

    fireEvent.click(await screen.findByRole('button', { name: /Export to file/i }));
    await screen.findByText('Export cancelled.');
  });

  it('reports when the computer has no old work and hides export', async () => {
    mocks.invoke.mockResolvedValue(summary({ quarantined: [], batchesTotal: 0 }));
    render(<RecoveryScreen onBack={() => {}} />);

    await screen.findByText(/No old work was found on this computer/i);
    expect(screen.queryByRole('button', { name: /Export to file/i })).toBeNull();
  });

  it('says recovery needs the desktop app outside Tauri', async () => {
    mocks.isTauri.mockReturnValue(false);
    render(<RecoveryScreen onBack={() => {}} />);

    await screen.findByText(/only available in the desktop app/i);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
});
