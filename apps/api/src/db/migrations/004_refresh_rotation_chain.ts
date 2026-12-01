/**
 * Migration 004 — refresh-token rotation chain (additive, idempotent).
 *
 * Records the session a refresh token was rotated into so a concurrent refresh from a
 * second tab can be told apart from a genuine replay of an old token:
 *  - `replaced_by_id` is set when rotation revokes a token. It stays NULL for tokens
 *    revoked by logout or family revocation.
 * The refresh route treats reuse of a just-rotated token within a short grace window as a
 * benign concurrent refresh (issue a new session, do not revoke the family) and treats any
 * other reuse as a replay (revoke the whole family, commit, then 401).
 */
import type pg from 'pg';

export async function applyRefreshRotationChainMigration(pool: pg.Pool): Promise<void> {
  await pool.query(`ALTER TABLE refresh_sessions ADD COLUMN IF NOT EXISTS replaced_by_id TEXT;`);
}
