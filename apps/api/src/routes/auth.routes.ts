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

    const { newAccessToken, newRawRefreshToken, refreshMaxAge } = await withScopedTx(
      { systemContext: 'AUTH' },
      async (tx) => {
        const sRes = await tx.query<{
          id: string;
          user_id: string;
          revoked_at: Date | null;
          expires_at: Date;
          client_type: string | null;
          device_name: string | null;
        }>(
          `SELECT id, user_id, revoked_at, expires_at, client_type, device_name
           FROM refresh_sessions WHERE token_hash = $1 FOR UPDATE`,
          [tokenHash],
        );
        const session = sRes.rows[0];

        if (!session || session.revoked_at || new Date(session.expires_at) < new Date()) {
          if (session?.revoked_at) {
            await tx.query(`UPDATE refresh_sessions SET revoked_at = NOW() WHERE user_id = $1`, [
              session.user_id,
            ]);
          }
          throw Errors.unauthorized('Refresh token is invalid or expired');
        }

        await tx.query(`UPDATE refresh_sessions SET revoked_at = NOW() WHERE id = $1`, [session.id]);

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
          throw Errors.unauthorized('User not found or inactive');
        }
        if (user.org_status && user.org_status !== 'ACTIVE') {
          throw Errors.unauthorized('Organization is suspended or inactive');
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

        await tx.query(
          `INSERT INTO refresh_sessions (id, user_id, token_hash, user_agent, ip_address, expires_at, client_type, device_name, last_used_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
          [
            uuidv4(),
            user.id,
            newTokenHash,
            request.headers['user-agent'] || null,
            request.ip || null,
            newExpiresAt,
            clientType,
            session.device_name,
          ],
        );

        return { newAccessToken, newRawRefreshToken, refreshMaxAge: lifetimeDays * 86_400 };
      },
    );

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
