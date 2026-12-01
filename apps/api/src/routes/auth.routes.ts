import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { eq, and, isNull } from 'drizzle-orm';
import { db } from '../db/connection.js';
import { users, refreshSessions } from '../db/schema/index.js';
import {
  verifyPassword,
  createAccessToken,
  generateRefreshToken,
  hashRefreshToken,
  type UserRole,
} from '../lib/auth.js';
import { Errors } from '../lib/errors.js';
import { authenticate } from '../middleware/auth.js';
import { runWithRlsContext } from '../db/rls-context.js';
import { withScopedTx } from '../lib/scoped-sql.js';
import { refreshLifetimeDays } from '../lib/session.js';

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

// A replayed refresh token is only treated as a benign concurrent refresh when it was rotated
// into a replacement very recently (e.g. two tabs refreshing together). Anything older, or any
// token revoked by logout, is a replay and revokes the whole session family.
const REFRESH_REUSE_GRACE_MS = 10_000;

export async function authRoutes(app: FastifyInstance) {
  // POST /api/auth/login (legacy; disabled outside automated test suite)
  app.post('/api/auth/login', async (request, reply) => {
    const nodeEnv: string | undefined = process.env.NODE_ENV;
    if (nodeEnv !== 'test') {
      return reply.status(410).send({
        error: 'PASSWORD_LOGIN_DISABLED',
        message: 'Password login is disabled. Sign in with an email one-time code.',
      });
    }
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      throw Errors.badRequest('Invalid login payload', parsed.error.issues);
    }

    const { email, password } = parsed.data;

    // Find user and issue refresh session under AUTH system RLS context
    const authResult = await runWithRlsContext({ systemContext: 'AUTH' }, async () => {
      const user = await db.query.users.findFirst({
        where: eq(users.email, email.toLowerCase()),
        with: { credentials: true, organization: true },
      });

      if (!user || !user.credentials) {
        throw Errors.unauthorized('Invalid email address or password');
      }

      if (user.status !== 'ACTIVE') {
        throw Errors.unauthorized('Your account is currently inactive or suspended');
      }

      if (user.organization && user.organization.status !== 'ACTIVE') {
        throw Errors.unauthorized('Your organization is currently suspended or inactive');
      }

      const passwordValid = await verifyPassword(user.credentials.passwordHash, password);
      if (!passwordValid) {
        throw Errors.unauthorized('Invalid email address or password');
      }

      const tokenPayload = {
        userId: user.id,
        email: user.email,
        role: user.role as UserRole,
        organizationId: user.organizationId,
        name: `${user.firstName} ${user.lastName}`,
      };

      const accessToken = await createAccessToken(tokenPayload);
      const rawRefreshToken = generateRefreshToken();
      const tokenHash = hashRefreshToken(rawRefreshToken);

      const expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + 7);

      await db.insert(refreshSessions).values({
        id: uuidv4(),
        userId: user.id,
        tokenHash,
        userAgent: request.headers['user-agent'] || null,
        ipAddress: request.ip || null,
        expiresAt,
      });

      return { user, accessToken, rawRefreshToken };
    });

    const { user, accessToken, rawRefreshToken } = authResult;

    // Set cookie
    reply.setCookie('access_token', accessToken, {
      path: '/',
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 15 * 60,
    });

    reply.setCookie('refresh_token', rawRefreshToken, {
      path: '/',
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60,
    });

    return reply.send({
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        name: `${user.firstName} ${user.lastName}`,
        role: user.role,
        organizationId: user.organizationId,
        avatarUrl: user.avatarUrl,
      },
      accessToken,
      refreshToken: rawRefreshToken,
    });
  });

  // POST /api/auth/refresh
  app.post('/api/auth/refresh', async (request, reply) => {
    const rawToken = (request.body as any)?.refreshToken || request.cookies?.refresh_token;

    if (!rawToken) {
      throw Errors.unauthorized('No refresh token provided');
    }

    const tokenHash = hashRefreshToken(rawToken);

    type RefreshOutcome =
      | { kind: 'ok'; newAccessToken: string; newRawRefreshToken: string; refreshMaxAge: number }
      | { kind: 'invalid' }
      | { kind: 'replay' };

    const outcome = await withScopedTx(
      { systemContext: 'AUTH' },
      async (tx): Promise<RefreshOutcome> => {
        const sRes = await tx.query<{
          id: string;
          user_id: string;
          revoked_at: Date | null;
          expires_at: Date;
          client_type: string | null;
          device_name: string | null;
          replaced_by_id: string | null;
        }>(
          `SELECT id, user_id, revoked_at, expires_at, client_type, device_name, replaced_by_id
           FROM refresh_sessions WHERE token_hash = $1 FOR UPDATE`,
          [tokenHash],
        );
        const session = sRes.rows[0];

        if (!session || new Date(session.expires_at) < new Date()) {
          return { kind: 'invalid' };
        }

        if (session.revoked_at) {
          const ageMs = Date.now() - new Date(session.revoked_at).getTime();
          const benignConcurrentRefresh =
            session.replaced_by_id !== null && ageMs <= REFRESH_REUSE_GRACE_MS;
          if (!benignConcurrentRefresh) {
            // Genuine replay of an old token: revoke the whole family. We return (instead of
            // throwing inside the transaction) so the revocation COMMITs before the 401, rather
            // than being rolled back with the thrown error.
            await tx.query(
              `UPDATE refresh_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`,
              [session.user_id],
            );
            return { kind: 'replay' };
          }
          // Within the grace window of a rotation: a second tab refreshed with the token this
          // session replaced. Issue a fresh session without revoking the family, so the two tabs
          // do not sign each other out.
        }

        const uRes = await tx.query<{
          id: string;
          email: string;
          first_name: string;
          last_name: string;
          role: string;
          status: string;
          organization_id: string | null;
          org_status: string | null;
        }>(
          `SELECT u.id, u.email, u.first_name, u.last_name, u.role, u.status, u.organization_id, o.status AS org_status
           FROM users u
           LEFT JOIN organizations o ON o.id = u.organization_id
           WHERE u.id = $1`,
          [session.user_id],
        );
        const user = uRes.rows[0];

        if (!user || user.status !== 'ACTIVE') {
          return { kind: 'invalid' };
        }
        if (user.org_status && user.org_status !== 'ACTIVE') {
          return { kind: 'invalid' };
        }

        const tokenPayload = {
          userId: user.id,
          email: user.email,
          role: user.role as UserRole,
          organizationId: user.organization_id,
          name: `${user.first_name} ${user.last_name}`,
        };

        const newAccessToken = await createAccessToken(tokenPayload);
        const newRawRefreshToken = generateRefreshToken();
        const newTokenHash = hashRefreshToken(newRawRefreshToken);

        // Rotation keeps the device identity and lifetime of the original session.
        const clientType = session.client_type === 'DESKTOP' ? 'DESKTOP' : 'WEB';
        const lifetimeDays = refreshLifetimeDays(clientType);
        const newExpiresAt = new Date(Date.now() + lifetimeDays * 86_400_000);
        const newId = uuidv4();

        await tx.query(
          `INSERT INTO refresh_sessions (id, user_id, token_hash, user_agent, ip_address, expires_at, client_type, device_name, last_used_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
          [
            newId,
            user.id,
            newTokenHash,
            request.headers['user-agent'] || null,
            request.ip || null,
            newExpiresAt,
            clientType,
            session.device_name,
          ],
        );

        if (!session.revoked_at) {
          // Active token: revoke it and record where it rotated to, so a later reuse can be
          // told apart from a logout revocation.
          await tx.query(`UPDATE refresh_sessions SET revoked_at = NOW(), replaced_by_id = $2 WHERE id = $1`, [
            session.id,
            newId,
          ]);
        } else {
          // Benign concurrent reuse: keep the original revocation time so the grace does not extend.
          await tx.query(`UPDATE refresh_sessions SET last_used_at = NOW() WHERE id = $1`, [session.id]);
        }

        return { kind: 'ok', newAccessToken, newRawRefreshToken, refreshMaxAge: lifetimeDays * 86_400 };
      },
    );

    if (outcome.kind !== 'ok') {
      // For 'replay' the family revocation has already been committed inside the transaction.
      throw Errors.unauthorized('Refresh token is invalid or expired');
    }

    const { newAccessToken, newRawRefreshToken, refreshMaxAge } = outcome;

    reply.setCookie('access_token', newAccessToken, {
      path: '/',
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 15 * 60,
    });

    reply.setCookie('refresh_token', newRawRefreshToken, {
      path: '/',
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: refreshMaxAge,
    });

    return reply.send({
      accessToken: newAccessToken,
      refreshToken: newRawRefreshToken,
    });
  });

  // POST /api/auth/logout
  app.post('/api/auth/logout', async (request, reply) => {
    const rawToken = (request.body as any)?.refreshToken || request.cookies?.refresh_token;

    if (rawToken) {
      const tokenHash = hashRefreshToken(rawToken);
      await runWithRlsContext({ systemContext: 'AUTH' }, async () => {
        await db
          .update(refreshSessions)
          .set({ revokedAt: new Date() })
          .where(eq(refreshSessions.tokenHash, tokenHash));
      });
    }

    reply.clearCookie('access_token', { path: '/' });
    reply.clearCookie('refresh_token', { path: '/' });

    return reply.send({ success: true, message: 'Logged out successfully' });
  });

  // GET /api/auth/me
  app.get('/api/auth/me', { preHandler: [authenticate] }, async (request, reply) => {
    const user = await db.query.users.findFirst({
      where: eq(users.id, request.user!.userId),
      with: { organization: true },
    });

    if (!user) {
      throw Errors.notFound('User not found');
    }

    return reply.send({
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      name: `${user.firstName} ${user.lastName}`,
      role: user.role,
      status: user.status,
      organizationId: user.organizationId,
      organization: user.organization,
      avatarUrl: user.avatarUrl,
    });
  });

  // POST /api/auth/change-password (disabled: OTP-only authentication)
  app.post('/api/auth/change-password', { preHandler: [authenticate] }, async (_request, reply) => {
    return reply.status(410).send({
      error: 'PASSWORD_LOGIN_DISABLED',
      message: 'Password authentication is disabled. Sign in with an email one-time code.',
    });
  });
}
