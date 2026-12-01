import React, { useEffect, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';

export interface RecoverySummary {
  quarantined: { sourceTable: string; count: number }[];
  batchesTotal: number;
  batchesValid: number;
  batchesMismatch: number;
  batchesMissing: number;
  batchBytes: number;
}

const LABELS: Record<string, string> = {
  code_drafts: 'Drafts',
  outbox: 'Queued sync operations',
  local_notes: 'Notes',
  course_cache: 'Course downloads',
  sync_cursors: 'Sync positions',
  attempts: 'Practice attempts',
  activity_batches: 'Activity batches',
  activity_events: 'Activity events',
};

function labelFor(table: string): string {
  return LABELS[table] ?? table;
}

/**
 * Counts-only view of work set aside by the v5 migration. Recovered rows never belong to the
 * signed-in account; the only way out is an export to a file the user chooses.
 */
export const RecoveryScreen: React.FC<{ onBack: () => void }> = ({ onBack }) => {
  const [summary, setSummary] = useState<RecoverySummary | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    if (!isTauri()) {
      setError('Recovering old work is only available in the desktop app.');
      return;
    }
    let cancelled = false;
    invoke<RecoverySummary>('recovery_summary')
      .then((value) => {
        if (!cancelled) setSummary(value);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const total =
    (summary?.quarantined.reduce((sum, s) => sum + s.count, 0) ?? 0) + (summary?.batchesTotal ?? 0);

  async function exportToFile() {
    setExporting(true);
    setNote('');
    try {
      const result = await invoke<{ path: string }>('recovery_export');
      setNote(`Saved to ${result.path}`);
    } catch (e) {
      const message = String(e);
      setNote(
        message.includes('EXPORT_CANCELLED')
          ? 'Export cancelled.'
          : `Export failed: ${message}`,
      );
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="loading-screen" style={{ maxWidth: 560, margin: '0 auto' }}>
      <span className="brand-mark">P</span>
      <h2>Recover old work</h2>
      <p className="muted-text">
        Work saved by an earlier version of this app was set aside because it could not be
        safely matched to an account. It is not added to your current account. You can export
        it to a file you choose.
      </p>
      {error && <p role="alert">{error}</p>}
      {!error && !summary && <p role="status">Checking this computer…</p>}
      {summary && total === 0 && <p role="status">No old work was found on this computer.</p>}
      {summary && total > 0 && (
        <>
          <ul style={{ textAlign: 'left' }}>
            {summary.quarantined
              .filter((s) => s.count > 0)
              .map((s) => (
                <li key={s.sourceTable}>
                  {labelFor(s.sourceTable)}: {s.count}
                </li>
              ))}
            {summary.batchesTotal > 0 && (
              <li>
                Activity batches: {summary.batchesTotal} ({summary.batchesValid} verified
                {summary.batchesMismatch + summary.batchesMissing > 0
                  ? `, ${summary.batchesMismatch + summary.batchesMissing} failed check`
                  : ''}
                )
              </li>
            )}
          </ul>
          <button className="btn btn-primary" disabled={exporting} onClick={() => void exportToFile()}>
            {exporting ? 'Exporting…' : 'Export to file…'}
          </button>
          {note && <p role="status">{note}</p>}
        </>
      )}
      <div style={{ marginTop: 16 }}>
        <button className="btn" onClick={onBack}>
          Back to sign in
        </button>
      </div>
    </div>
  );
};
