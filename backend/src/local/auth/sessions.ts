// Server-side sessions.
//
// Opaque DB-backed tokens rather than JWTs, because a self-hosted operator
// must be able to revoke access *now* - suspend a user, respond to an
// incident, force re-login after a password change. A stateless token cannot
// be withdrawn before it expires.
//
// The token is delivered as an httpOnly cookie so page JavaScript cannot read
// it, which limits the damage an XSS bug could do.
import { Request, Response } from 'express';
import { Logger } from '@aws-lambda-powertools/logger';
import { query } from '../../shared/database';
import { hashToken, newToken, User } from './users';

const logger = new Logger({ serviceName: 'auth-sessions' });

export const COOKIE_NAME = 'sabin_session';
const TTL_HOURS = parseInt(process.env.AUTH_SESSION_HOURS || '12');

export async function createSession(
  user: User,
  context: { userAgent?: string; ip?: string }
): Promise<string> {
  const { token, hash } = newToken();
  const expiresAt = new Date(Date.now() + TTL_HOURS * 3600000);

  await query(
    `INSERT INTO user_sessions (user_id, token_hash, expires_at, user_agent, ip)
     VALUES ($1, $2, $3, $4, $5)`,
    [user.id, hash, expiresAt, context.userAgent?.slice(0, 500) || null, context.ip?.slice(0, 64) || null]
  );

  return token;
}

export interface SessionUser extends User {
  sessionId: string;
}

export async function resolveSession(token: string): Promise<SessionUser | null> {
  if (!token) return null;

  const result = await query(
    `SELECT s.id AS session_id, u.*
     FROM user_sessions s
     JOIN users u ON s.user_id = u.id
     WHERE s.token_hash = $1
       AND s.revoked_at IS NULL
       AND s.expires_at > NOW()
       AND u.status = 'active'`,
    [hashToken(token)]
  );

  const row = result.rows[0];
  if (!row) return null;

  // Cheap liveness tracking for the sessions list; not on the hot path for
  // correctness, so failures here are ignored.
  query('UPDATE user_sessions SET last_seen_at = NOW() WHERE id = $1', [row.session_id]).catch(
    () => undefined
  );

  return {
    sessionId: row.session_id,
    id: row.id,
    email: row.email,
    first_name: row.first_name,
    last_name: row.last_name,
    role: row.role,
    status: row.status,
    properties_access: row.properties_access || undefined,
    must_change_password: row.must_change_password,
    last_login_at: row.last_login_at,
    created_at: row.created_at,
  };
}

export async function revokeSession(token: string): Promise<void> {
  await query('UPDATE user_sessions SET revoked_at = NOW() WHERE token_hash = $1', [hashToken(token)]);
}

export async function revokeAllForUser(userId: string): Promise<number> {
  const result = await query(
    'UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL RETURNING id',
    [userId]
  );
  return result.rows.length;
}

export async function listSessions(userId: string): Promise<any[]> {
  const result = await query(
    `SELECT id, issued_at, last_seen_at, expires_at, user_agent, ip
     FROM user_sessions
     WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()
     ORDER BY last_seen_at DESC`,
    [userId]
  );
  return result.rows;
}

export function setSessionCookie(res: Response, token: string): void {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    // Secure requires HTTPS; forcing it on a plaintext LAN deployment would
    // silently break login. Driven by the same flag that enables TLS.
    secure: process.env.TLS_ENABLED === 'true',
    // 'lax' keeps the cookie on same-site navigation while blocking it on
    // cross-site POSTs, which is the CSRF case that matters here.
    sameSite: process.env.TLS_ENABLED === 'true' ? 'none' : 'lax',
    maxAge: TTL_HOURS * 3600000,
    path: '/',
  });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(COOKIE_NAME, { path: '/' });
}

/** Cookie first; Bearer header as a fallback for API clients and curl. */
export function tokenFromRequest(req: Request): string {
  const cookie = (req as any).cookies?.[COOKIE_NAME];
  if (cookie) return cookie;

  const header = req.header('authorization');
  if (header?.toLowerCase().startsWith('bearer ')) {
    return header.slice(7).trim();
  }
  return '';
}

/** Remove expired and long-revoked rows; called from the scheduler. */
export async function pruneSessions(): Promise<number> {
  const result = await query(
    `DELETE FROM user_sessions
     WHERE expires_at < NOW() - INTERVAL '7 days'
        OR (revoked_at IS NOT NULL AND revoked_at < NOW() - INTERVAL '7 days')
     RETURNING id`
  );
  if (result.rows.length > 0) {
    logger.info('Pruned old sessions', { count: result.rows.length });
  }
  return result.rows.length;
}
