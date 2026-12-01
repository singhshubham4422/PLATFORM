/**
 * Single source of truth for where the dashboard Supabase client persists its session.
 * The client (runtime.ts) writes here, and the offline fallback (supabase-auth.ts) reads
 * here, so a temporary refresh failure never reports the user as signed out.
 */
export const DASHBOARD_AUTH_STORAGE_KEY = 'platform-dashboard-auth';
