import { lazy, Suspense } from 'react';
import type { KpiClassDaily, KpiStudentDaily, OrgOverviewPoint } from '../data/types';
import { formatNumber } from '../lib/format';

const ActiveMinutesChartLazy = lazy(() =>
  import('./charts-impl').then((m) => ({ default: m.ActiveMinutesChartImpl })),
);
const ClassDailyChartLazy = lazy(() =>
  import('./charts-impl').then((m) => ({ default: m.ClassDailyChartImpl })),
);
const OrgOverviewChartLazy = lazy(() =>
  import('./charts-impl').then((m) => ({ default: m.OrgOverviewChartImpl })),
);

export function ActiveMinutesChart({ daily }: { daily: KpiStudentDaily[] }) {
  return (
    <Suspense fallback={<div className="chart-box" />}>
      <ActiveMinutesChartLazy daily={daily} />
    </Suspense>
  );
}

export function ClassDailyChart({ daily }: { daily: KpiClassDaily[] }) {
  return (
    <Suspense fallback={<div className="chart-box" />}>
      <ClassDailyChartLazy daily={daily} />
    </Suspense>
  );
}

export function OrgOverviewChart({ points }: { points: OrgOverviewPoint[] }) {
  return (
    <Suspense fallback={<div className="chart-box" />}>
      <OrgOverviewChartLazy points={points} />
    </Suspense>
  );
}

export function MasteryBar({ value, label: text }: { value: number | null; label: string }) {
  const pct = value === null ? null : Math.max(0, Math.min(100, value));
  return (
    <div className="stack" style={{ gap: 4 }}>
      <div className="row-between small">
        <span style={{ fontWeight: 600 }}>{text}</span>
        <span className="muted" style={{ fontVariantNumeric: 'tabular-nums' }}>
          {pct === null ? 'No data' : `${formatNumber(pct)}%`}
        </span>
      </div>
      <div
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct ?? undefined}
        aria-label={`${text} mastery`}
        style={{ height: 8, borderRadius: 999, background: 'var(--secondary)', overflow: 'hidden' }}
      >
        {pct !== null ? (
          <div
            style={{
              height: '100%',
              width: `${pct}%`,
              borderRadius: 999,
              background: pct >= 75 ? 'var(--chart-1)' : pct >= 50 ? 'var(--chart-3)' : 'var(--destructive)',
            }}
          />
        ) : null}
      </div>
    </div>
  );
}
