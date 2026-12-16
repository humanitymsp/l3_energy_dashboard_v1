// Authentication and user management API, mounted at /api/auth.
//
// Public (no session): /status, /setup, /login, /invite/:token, /accept
// Everything else requires a signed-in user; user management requires admin.
import express, { Request, Response, Router } from 'express';
import { Logger } from '@aws-lambda-powertools/logger';
import * as users from './users';
import * as sessions from './sessions';
import { actorOf, requireAuth } from './middleware';
import { record as audit } from '../admin/audit';
import * as mail from './mail';

const logger = new Logger({ serviceName: 'auth-api' });

function handle(fn: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (error) {
      if (error instanceof users.AuthError) {
        res.status(error.statusCode).json({ error: error.message, code: error.code });
        return;
      }
      logger.error('Auth request failed', { path: req.path, error });
      res.status(500).json({ error: 'Internal server error' });
    }
  };
}

function clientContext(req: Request) {
  return {
    userAgent: req.header('user-agent') || undefined,
    ip: (req.header('x-forwarded-for')?.split(',')[0].trim() || req.ip || '').slice(0, 64),
  };
}

export function createAuthRouter(): Router {
  const router = express.Router();

  // ---- Public -----------------------------------------------------------

  /** Drives the first-run setup screen and the login page. */
  router.get(
    '/status',
    handle(async (_req, res) => {
      res.json({ needsSetup: await users.needsBootstrap() });
    })
  );

  /** Create the first administrator. Refuses once any account exists. */
  router.post(
    '/setup',
    handle(async (req, res) => {
      const user = await users.bootstrapAdmin({
        email: String(req.body?.email || ''),
        password: String(req.body?.password || ''),
        firstName: req.body?.first_name,
        lastName: req.body?.last_name,
      });

      const token = await sessions.createSession(user, clientContext(req));
      sessions.setSessionCookie(res, token);

      await audit({ actor: user.email, action: 'auth.setup', target: user.email });
      res.status(201).json({ user, token });
    })
  );

  router.post(
    '/login',
    handle(async (req, res) => {
      const email = String(req.body?.email || '');
      const context = clientContext(req);

      try {
        const result = await users.verifyCredentials(email, String(req.body?.password || ''));
        const token = await sessions.createSession(result.user, context);
        sessions.setSessionCookie(res, token);

        await audit({ actor: result.user.email, action: 'auth.login', sourceIp: context.ip });
        res.json({
          user: result.user,
          token,
          must_change_password: result.mustChangePassword,
        });
      } catch (error) {
        await audit({
          actor: email || 'unknown',
          action: 'auth.login',
          success: false,
          error: error instanceof Error ? error.message : String(error),
          sourceIp: context.ip,
        });
        throw error;
      }
    })
  );

  router.post(
    '/logout',
    handle(async (req, res) => {
      const token = sessions.tokenFromRequest(req);
      if (token) await sessions.revokeSession(token);
      sessions.clearSessionCookie(res);
      res.json({ ok: true });
    })
  );

  /** Preview an invitation so the acceptance page can show who it is for. */
  router.get(
    '/invite/:token',
    handle(async (req, res) => {
      const invite = await users.peekInvite(req.params.token);
      if (!invite) {
        res.status(404).json({ error: 'This invitation is invalid, expired or already used' });
        return;
      }
      res.json({ invite });
    })
  );

  router.post(
    '/accept',
    handle(async (req, res) => {
      const user = await users.acceptInvite({
        token: String(req.body?.token || ''),
        password: String(req.body?.password || ''),
        firstName: req.body?.first_name,
        lastName: req.body?.last_name,
      });

      const token = await sessions.createSession(user, clientContext(req));
      sessions.setSessionCookie(res, token);

      await audit({ actor: user.email, action: 'auth.invite_accepted', target: user.email });
      res.status(201).json({ user, token });
    })
  );

  // ---- Signed in --------------------------------------------------------

  router.get(
    '/me',
    handle(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'Not signed in', code: 'UNAUTHENTICATED' });
        return;
      }
      res.json({ user: req.user, sessions: await sessions.listSessions(req.user.id) });
    })
  );

  /** Change own password. Reachable even when must_change_password is set. */
  router.post(
    '/password',
    handle(async (req, res) => {
      if (!req.user) {
        res.status(401).json({ error: 'Not signed in', code: 'UNAUTHENTICATED' });
        return;
      }

      await users.changePassword(
        req.user.id,
        String(req.body?.current_password || ''),
        String(req.body?.new_password || ''),
        // A forced change has no trustworthy "current" password to supply.
        { requireCurrent: !req.user.must_change_password }
      );

      // changePassword revokes every session, including this one; issue a new
      // one so the user is not bounced to the login screen straight away.
      const token = await sessions.createSession(req.user, clientContext(req));
      sessions.setSessionCookie(res, token);

      await audit({ actor: req.user.email, action: 'auth.password_changed' });
      res.json({ ok: true, token });
    })
  );

  router.post(
    '/sessions/revoke-others',
    requireAuth('viewer'),
    handle(async (req, res) => {
      const current = sessions.tokenFromRequest(req);
      const count = await sessions.revokeAllForUser(req.user!.id);
      const token = await sessions.createSession(req.user!, clientContext(req));
      sessions.setSessionCookie(res, token);
      await audit({ actor: req.user!.email, action: 'auth.sessions_revoked', detail: { count } });
      res.json({ revoked: count, token, previous: current ? 'replaced' : 'none' });
    })
  );

  // ---- User management (admin) ------------------------------------------

  router.get(
    '/users',
    requireAuth('admin', 'ADMIN_API_KEY'),
    handle(async (_req, res) => {
      res.json({
        users: await users.listUsers(),
        invites: await users.listInvites(),
        roles: users.ROLES.map((role) => ({ role, description: users.ROLE_DESCRIPTION[role] })),
      });
    })
  );

  router.post(
    '/users/invite',
    requireAuth('admin', 'ADMIN_API_KEY'),
    handle(async (req, res) => {
      const actor = actorOf(req);
      const invite = await users.inviteUser({
        email: String(req.body?.email || ''),
        role: req.body?.role,
        firstName: req.body?.first_name,
        lastName: req.body?.last_name,
        propertiesAccess: req.body?.properties_access,
        invitedBy: actor,
      });

      // Try to email the link. Failure is reported, not fatal: the token is
      // still returned so an admin can always deliver it another way rather
      // than being blocked by a mail problem.
      const delivery = await mail.sendInvite({
        to: invite.email,
        token: invite.token,
        role: invite.role,
        invitedBy: actor,
        firstName: req.body?.first_name,
        expiresAt: invite.expiresAt,
      });

      await audit({
        actor,
        action: 'user.invited',
        target: invite.email,
        detail: { role: invite.role, emailed: delivery.sent, mail_error: delivery.reason },
      });

      // The raw token is returned ONCE and never retrievable again.
      res.status(201).json({ invite, delivery });
    })
  );

  router.delete(
    '/users/invite/:id',
    requireAuth('admin', 'ADMIN_API_KEY'),
    handle(async (req, res) => {
      await users.revokeInvite(req.params.id);
      await audit({ actor: actorOf(req), action: 'user.invite_revoked', target: req.params.id });
      res.json({ ok: true });
    })
  );

  router.patch(
    '/users/:id',
    requireAuth('admin', 'ADMIN_API_KEY'),
    handle(async (req, res) => {
      const actor = actorOf(req);
      const user = await users.updateUser(
        req.params.id,
        {
          role: req.body?.role,
          status: req.body?.status,
          firstName: req.body?.first_name,
          lastName: req.body?.last_name,
          propertiesAccess: req.body?.properties_access,
        },
        req.user?.id || ''
      );

      await audit({
        actor,
        action: 'user.updated',
        target: user.email,
        detail: { role: req.body?.role, status: req.body?.status },
      });
      res.json({ user });
    })
  );

  router.post(
    '/users/:id/reset-password',
    requireAuth('admin', 'ADMIN_API_KEY'),
    handle(async (req, res) => {
      const actor = actorOf(req);
      const target = await users.findById(req.params.id);
      const temporary = await users.resetPassword(req.params.id);

      const delivery = target
        ? await mail.sendPasswordReset({
            to: target.email,
            temporaryPassword: temporary,
            resetBy: actor,
          })
        : { sent: false, reason: 'user not found' };

      await audit({
        actor,
        action: 'user.password_reset',
        target: target?.email || req.params.id,
        detail: { emailed: delivery.sent, mail_error: delivery.reason },
      });

      // Shown once; the user must change it at next login.
      res.json({ temporary_password: temporary, delivery });
    })
  );

  router.delete(
    '/users/:id',
    requireAuth('admin', 'ADMIN_API_KEY'),
    handle(async (req, res) => {
      await users.deleteUser(req.params.id, req.user?.id || '');
      await audit({ actor: actorOf(req), action: 'user.deleted', target: req.params.id });
      res.status(204).send();
    })
  );

  return router;
}
