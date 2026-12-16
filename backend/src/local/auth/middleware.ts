// Authentication and authorisation middleware.
//
// Migration strategy: the existing shared API keys (LAUNDRY_API_KEY,
// ADMIN_API_KEY) still work, because controllers, scripts and the payment
// webhook authenticate with them and would all break at once otherwise.
// A request is authorised if EITHER a valid session OR the matching API key
// is present.
//
// The difference that matters: a session carries an identity, so the audit log
// records a person. An API key records only "api-key", which is precisely why
// keys should be reserved for machine-to-machine callers.
import { NextFunction, Request, Response } from 'express';
import { Logger } from '@aws-lambda-powertools/logger';
import { resolveSession, SessionUser, tokenFromRequest } from './sessions';
import { Role, safeEqual } from './users';

const logger = new Logger({ serviceName: 'auth-middleware' });

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: SessionUser;
      /** Set when the caller authenticated with a shared key, not a session. */
      apiKeyAuth?: 'laundry' | 'admin';
    }
  }
}

/** Attach req.user when a valid session cookie or Bearer token is present. */
export async function attachUser(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const token = tokenFromRequest(req);
    if (token) {
      const user = await resolveSession(token);
      if (user) req.user = user;
    }
  } catch (error) {
    logger.warn('Session resolution failed', { error });
  }
  next();
}

const RANK: Record<Role, number> = { viewer: 1, manager: 2, admin: 3 };

export function hasRole(user: SessionUser | undefined, minimum: Role): boolean {
  return !!user && RANK[user.role] >= RANK[minimum];
}

/**
 * Require a signed-in user of at least `minimum` role, OR the named shared
 * API key. `keyEnv` is omitted where only a real user should be accepted.
 */
export function requireAuth(minimum: Role, keyEnv?: 'LAUNDRY_API_KEY' | 'ADMIN_API_KEY') {
  return (req: Request, res: Response, next: NextFunction) => {
    if (hasRole(req.user, minimum)) {
      // A user who must change their password can do nothing else first.
      if (req.user!.must_change_password && !req.path.startsWith('/auth/password')) {
        return res.status(403).json({
          error: 'Password change required before continuing',
          code: 'PASSWORD_CHANGE_REQUIRED',
        });
      }
      return next();
    }

    if (keyEnv) {
      const expected = process.env[keyEnv];
      const provided = req.header('x-api-key') || '';
      if (expected && provided && safeEqual(provided, expected)) {
        req.apiKeyAuth = keyEnv === 'ADMIN_API_KEY' ? 'admin' : 'laundry';
        return next();
      }
    }

    if (req.user) {
      return res.status(403).json({
        error: `This action requires the ${minimum} role`,
        code: 'INSUFFICIENT_ROLE',
      });
    }
    return res.status(401).json({ error: 'Authentication required', code: 'UNAUTHENTICATED' });
  };
}

/**
 * Restrict a manager/viewer to their assigned properties. Admins and API-key
 * callers see everything. An empty list means "all properties".
 */
export function propertyScope(req: Request): string[] | null {
  if (!req.user || req.user.role === 'admin') return null;
  const scope = req.user.properties_access;
  return scope && scope.length > 0 ? scope : null;
}

/** Identity for the audit log. */
export function actorOf(req: Request): string {
  if (req.user) return req.user.email;
  if (req.apiKeyAuth) return `api-key:${req.apiKeyAuth}`;
  return req.header('x-admin-user') || 'anonymous';
}
