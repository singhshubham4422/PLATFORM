import { Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { KpiClassDaily, KpiStudentDaily, OrgOverviewPoint } from '../data/types';
import { dayLabel } from '../lib/format';

const TOOLTIP_STYLE = {
  backgroundColor: 'var(--card)',
  border: '1px solid var(--border)',
  borderRadius: 10,
  fontSize: 12,
  color: 'var(--foreground)',
} as const;

const axis = {
  tick: { fill: 'var(--muted-foreground)', fontSize: 11 },
  tickLine: false,
  axisLine: false,
} as const;

export function ActiveMinutesChartImpl({ daily }: { daily: KpiStudentDaily[] }) {
  const data = daily.map((row) => ({ day: dayLabel(row.day), minutes: Number(row.active_minutes) }));
  return (
    <div className="chart-box">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -18 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
          <XAxis dataKey="day" {...axis} minTickGap={18} />
          <YAxis {...axis} allowDecimals={false} />
          <Tooltip contentStyle={TOOLTIP_STYLE} formatter={(value) => [`${String(value)} min`, 'Active minutes']} />
          <Bar dataKey="minutes" fill="var(--chart-1)" radius={[5, 5, 0, 0]} maxBarSize={36} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

export function ClassDailyChartImpl({ daily }: { daily: KpiClassDaily[] }) {
  const data = daily.map((row) => ({
    day: dayLabel(row.day),
    students: row.active_students,
    minutes: Number(row.avg_active_minutes),
  }));
  return (
    <div className="chart-box">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -18 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
          <XAxis dataKey="day" {...axis} minTickGap={18} />
          <YAxis {...axis} allowDecimals={false} />
          <Tooltip contentStyle={TOOLTIP_STYLE} />
          <Line type="monotone" dataKey="students" name="Active students" stroke="var(--chart-2)" strokeWidth={2} dot={false} />
          <Line type="monotone" dataKey="minutes" name="Avg active minutes" stroke="var(--chart-1)" strokeWidth={2} dot={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

export function OrgOverviewChartImpl({ points }: { points: OrgOverviewPoint[] }) {
  const data = points.map((row) => ({
    day: dayLabel(row.day),
    students: row.activeStudents,
    minutes: row.avgActiveMinutes,
  }));
  return (
    <div className="chart-box">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -18 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
          <XAxis dataKey="day" {...axis} minTickGap={18} />
          <YAxis {...axis} allowDecimals={false} />
          <Tooltip contentStyle={TOOLTIP_STYLE} />
          <Bar dataKey="students" name="Active students" fill="var(--chart-2)" radius={[5, 5, 0, 0]} maxBarSize={36} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
