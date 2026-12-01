import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import app from '../../index.js';
import { pool } from '../../db/connection.js';
import { generateRefreshToken, hashRefreshToken } from '../../lib/auth.js';

const USER_IDS: string[] = [];

async function newUser(): Promise<string> {
  const id = `usr-rt-${crypto.randomUUID()}`;
  USER_IDS.push(id);
  await pool.query(
    `INSERT INTO users (id, first_name, last_name, email, role, status)
     VALUES ($1, 'Refresh', 'Tester', $2, 'STUDENT', 'ACTIVE')`,
    [id, `${id}@example.test`],
  );
  return id;
}

async function insertSession(userId: string): Promise<{ raw: string; id: string }> {
  const raw = generateRefreshToken();
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO refresh_sessions (id, user_id, token_hash, expires_at, client_type, last_used_at)
     VALUES ($1, $2, $3, $4, 'WEB', NOW())`,
    [id, userId, hashRefreshToken(raw), new Date(Date.now() + 86_400_000)],
  );
  return { raw, id };
}

function refresh(body: { refreshToken: string }) {
  return app.inject({ method: 'POST', url: '/api/auth/refresh', payload: body });
}

async function activeCount(userId: string): Promise<number> {
  const res = await pool.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM refresh_sessions WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId],
  );
  return res.rows[0].n;
}

beforeAll(async () => {
  await app.ready();
});

afterEach(async () => {
  if (USER_IDS.length === 0) return;
  await pool.query(`DELETE FROM refresh_sessions WHERE user_id = ANY($1::text[])`, [USER_IDS]);
  await pool.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [USER_IDS]);
  USER_IDS.length = 0;
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('refresh rotation and replay', () => {
  it('rotates an active token and records the rotation target', async () => {
    const userId = await newUser();
    const { raw, id } = await insertSession(userId);

    const res = await refresh({ refreshToken: raw });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload) as { refreshToken: string };
    expect(body.refreshToken).not.toBe(raw);

    const old = await pool.query<{ revoked_at: Date | null; replaced_by_id: string | null }>(
      `SELECT revoked_at, replaced_by_id FROM refresh_sessions WHERE id = $1`,
      [id],
    );
    expect(old.rows[0].revoked_at).not.toBeNull();
    expect(old.rows[0].replaced_by_id).not.toBeNull();
  });

  it('two concurrent refreshes with the same token do not revoke the family', async () => {
    const userId = await newUser();
    const { raw } = await insertSession(userId);

    const [a, b] = await Promise.all([refresh({ refreshToken: raw }), refresh({ refreshToken: raw })]);
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);

    // Neither tab signed the other out: both returned tokens are live, plus no revoke-all.
    const tokenA = (JSON.parse(a.payload) as { refreshToken: string }).refreshToken;
    expect((await refresh({ refreshToken: tokenA })).statusCode).toBe(200);
    expect(await activeCount(userId)).toBeGreaterThanOrEqual(2);
  });

  it('a genuine replay revokes the whole family and the revocation commits before the 401', async () => {
    const userId = await newUser();
    const first = await insertSession(userId);

    const okRes = await refresh({ refreshToken: first.raw });
    expect(okRes.statusCode).toBe(200);
    const rotated = (JSON.parse(okRes.payload) as { refreshToken: string }).refreshToken;

    // Age the now-revoked token beyond the grace window so reuse is a genuine replay.
    await pool.query(`UPDATE refresh_sessions SET revoked_at = NOW() - INTERVAL '60 seconds' WHERE id = $1`, [
      first.id,
    ]);

    const replay = await refresh({ refreshToken: first.raw });
    expect(replay.statusCode).toBe(401);

    // The family revocation must be committed (not rolled back with the thrown error).
    expect(await activeCount(userId)).toBe(0);
    // The token the legitimate client holds is now revoked too.
    expect((await refresh({ refreshToken: rotated })).statusCode).toBe(401);
  });
});
