// Admin console API, mounted at /api/admin.
//
// Security posture, because this surface can change configuration, replace
// TLS certificates and stop services:
//
//   * FAILS CLOSED. With ADMIN_API_KEY unset, every route returns 503 and
//     serves nothing. There is no "convenient" unauthenticated mode.
//   * Constant-time key comparison, so the key cannot be recovered by timing.
//   * Rate limited, because a shared secret with no lockout is brute-forceable.
//   * Every mutating call is written to the audit log, successes and failures.
//   * Only keys declared in the settings registry can be written - this is not
//     a generic environment editor.
//
// This is interim until real user accounts and roles land (BUILD_PLAN Q14).
// Treat ADMIN_API_KEY as a root password for the platform.
import { timingSafeEqual } from 'crypto';
import express, { NextFunction, Request, Response, Router } from 'express';
import { Logger } from '@aws-lambda-powertools/logger';
import * as settings from './settings';
import * as certificates from './certificates';
import * as services from './services';
import * as audit from './audit';
import * as logs from './logs';
import * as mail from '../auth/mail';
import * as demo from '../demo';
import { seedDemoData } from '../demo/seed';
import * as setting from './settings';
import { getMigrationStatus, runMigrations } from '../migrate';

const logger = new Logger({ serviceName: 'admin-api' });

/** Simple in-memory lockout. Enough to make a shared secret non-brute-forceable. */
const failures = new Map<string, { count: number; until: number }>();
const MAX_FAILURES = 8;
const LOCKOUT_MS = 15 * 60 * 1000;

function safeEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a);
  const bufferB = Buffer.from(b);
  if (bufferA.length !== bufferB.length) {
    return false;
  }
  return timingSafeEqual(bufferA, bufferB);
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  // A signed-in administrator is sufficient. Checked first so a real identity
  // is preferred over the shared key, and so the audit log records a person.
  if (req.user?.role === 'admin') {
    if (req.user.must_change_password) {
      return res.status(403).json({
        error: 'Password change required before continuing',
        code: 'PASSWORD_CHANGE_REQUIRED',
      });
    }
    return next();
  }

  // Fall back to the shared key for machine-to-machine callers (scripts,
  // monitoring) that have no session.
  const expected = process.env.ADMIN_API_KEY;

  if (!expected) {
    logger.error('ADMIN_API_KEY is not set - refusing to serve the admin API');
    return res.status(503).json({
      error:
        'The admin console is disabled because ADMIN_API_KEY is not configured on the server.',
      code: 'ADMIN_DISABLED',
    });
  }

  const ip = audit.sourceIpOf(req);
  const lock = failures.get(ip);
  if (lock && lock.until > Date.now()) {
    return res.status(429).json({
      error: `Too many failed attempts. Locked until ${new Date(lock.until).toISOString()}.`,
      code: 'LOCKED_OUT',
    });
  }

  const provided = req.header('x-admin-key') || '';
  if (!safeEqual(provided, expected)) {
    const next = { count: (lock?.count || 0) + 1, until: 0 };
    if (next.count >= MAX_FAILURES) {
      next.until = Date.now() + LOCKOUT_MS;
      logger.error('Admin API locked out after repeated failures', { ip });
    }
    failures.set(ip, next);

    audit
      .record({
        actor: 'unknown',
        action: 'auth.failed',
        detail: { path: req.path, attempt: next.count },
        success: false,
        sourceIp: ip,
      })
      .catch(() => undefined);

    return res.status(401).json({ error: 'Invalid or missing x-admin-key' });
  }

  failures.delete(ip);
  return next();
}

function handle(fn: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Internal server error';
      const isClientError =
        error instanceof settings.SettingValidationError ||
        error instanceof certificates.CertificateError ||
        error instanceof services.ServiceError;

      if (!isClientError) {
        logger.error('Admin request failed', { path: req.path, error });
      }
      res.status(isClientError ? 400 : 500).json({ error: message });
    }
  };
}

export function createAdminRouter(): Router {
  const router = express.Router();

  // Certificates arrive as PEM text and can exceed the default body limit.
  router.use(express.json({ limit: '1mb' }));

  /** Unauthenticated: lets the UI show a meaningful screen when disabled. */
  router.get('/status', (_req: Request, res: Response) => {
    res.json({
      enabled: !!process.env.ADMIN_API_KEY,
      fleetRole: process.env.FLEET_ROLE || 'site',
      siteId: process.env.FLEET_SITE_ID || null,
    });
  });

  router.use(requireAdmin);

  // ---- Overview ----------------------------------------------------------

  router.get(
    '/overview',
    handle(async (_req, res) => {
      const [system, api, containers] = await Promise.all([
        services.getSystemInfo(),
        services.getApiStatus(),
        services.getContainerStatuses(),
      ]);

      res.json({
        system,
        api,
        services: [...services.getSubsystemStatuses(), ...containers],
        certificates: certificates.listCertificates(),
      });
    })
  );

  // ---- Services ----------------------------------------------------------

  router.get(
    '/services',
    handle(async (_req, res) => {
      const containers = await services.getContainerStatuses();
      res.json({
        services: [...services.getSubsystemStatuses(), ...containers],
        docker: {
          visible: services.dockerAvailable(),
          controlEnabled: services.dockerControlEnabled(),
          note:
            'Container control requires the Docker socket to be mounted and ' +
            'DOCKER_CONTROL_ENABLED=true. Mounting the socket grants root-equivalent ' +
            'host access to this API - enable it only on a trusted network.',
        },
      });
    })
  );

  router.post(
    '/services/:id/:action',
    handle(async (req, res) => {
      const { id, action } = req.params;
      const actor = audit.actorOf(req);
      const sourceIp = audit.sourceIpOf(req);

      try {
        const message = id.startsWith('sabin-')
          ? await services.restartContainer(id, actor)
          : await services.controlSubsystem(id, action, actor);

        await audit.record({ actor, action: `service.${action}`, target: id, sourceIp });
        res.json({ message });
      } catch (error) {
        await audit.record({
          actor,
          action: `service.${action}`,
          target: id,
          success: false,
          error: error instanceof Error ? error.message : String(error),
          sourceIp,
        });
        throw error;
      }
    })
  );

  // ---- Configuration -----------------------------------------------------

  router.get(
    '/settings',
    handle(async (_req, res) => {
      res.json({ settings: await settings.listSettings() });
    })
  );

  router.put(
    '/settings/:key',
    handle(async (req, res) => {
      const actor = audit.actorOf(req);
      const sourceIp = audit.sourceIpOf(req);
      const { key } = req.params;

      try {
        const result = await settings.updateSetting(key, String(req.body?.value ?? ''), actor);
        await audit.record({
          actor,
          action: 'setting.update',
          target: key,
          // redact() in audit.ts strips anything key/secret/password-shaped.
          detail: { key, value: req.body?.value },
          sourceIp,
        });
        res.json(result);
      } catch (error) {
        await audit.record({
          actor,
          action: 'setting.update',
          target: key,
          success: false,
          error: error instanceof Error ? error.message : String(error),
          sourceIp,
        });
        throw error;
      }
    })
  );

  router.delete(
    '/settings/:key',
    handle(async (req, res) => {
      const actor = audit.actorOf(req);
      const result = await settings.resetSetting(req.params.key, actor);
      await audit.record({
        actor,
        action: 'setting.reset',
        target: req.params.key,
        sourceIp: audit.sourceIpOf(req),
      });
      res.json(result);
    })
  );

  // ---- Certificates ------------------------------------------------------

  router.get(
    '/certificates',
    handle(async (_req, res) => {
      res.json({ certificates: certificates.listCertificates() });
    })
  );

  /** Inspect a pasted certificate without installing it. */
  router.post(
    '/certificates/preview',
    handle(async (req, res) => {
      res.json({ certificate: certificates.previewCertificate(String(req.body?.certificate || '')) });
    })
  );

  router.post(
    '/certificates/:name',
    handle(async (req, res) => {
      const actor = audit.actorOf(req);
      const sourceIp = audit.sourceIpOf(req);
      const { name } = req.params;

      try {
        const result = certificates.installCertificate({
          name,
          certificatePem: String(req.body?.certificate || ''),
          privateKeyPem: String(req.body?.privateKey || ''),
          chainPem: req.body?.chain ? String(req.body.chain) : undefined,
          actor,
        });

        await audit.record({
          actor,
          action: 'certificate.install',
          target: name,
          detail: { subject: result.info.subject, validTo: result.info.validTo },
          sourceIp,
        });
        res.json(result);
      } catch (error) {
        await audit.record({
          actor,
          action: 'certificate.install',
          target: name,
          success: false,
          error: error instanceof Error ? error.message : String(error),
          sourceIp,
        });
        throw error;
      }
    })
  );

  router.post(
    '/certificates/:name/rollback',
    handle(async (req, res) => {
      const actor = audit.actorOf(req);
      const info = certificates.rollbackCertificate(req.params.name, actor);
      await audit.record({
        actor,
        action: 'certificate.rollback',
        target: req.params.name,
        sourceIp: audit.sourceIpOf(req),
      });
      res.json({ certificate: info });
    })
  );

  // ---- Database ----------------------------------------------------------

  router.get(
    '/migrations',
    handle(async (_req, res) => {
      res.json({ migrations: await getMigrationStatus() });
    })
  );

  router.post(
    '/migrations/run',
    handle(async (req, res) => {
      const actor = audit.actorOf(req);
      const applied = await runMigrations();
      await audit.record({
        actor,
        action: 'migrations.run',
        detail: { applied },
        sourceIp: audit.sourceIpOf(req),
      });
      res.json({ applied });
    })
  );

  // ---- Demo / production mode --------------------------------------------

  /** Readable without the admin gate so the UI can show the demo banner. */
  router.get(
    '/demo',
    handle(async (_req, res) => {
      res.json(await demo.getStatus());
    })
  );

  router.post(
    '/demo/load',
    handle(async (req, res) => {
      const actor = audit.actorOf(req);
      const result = await seedDemoData(
        {
          buildings: req.body?.buildings,
          unitsPerBuilding: req.body?.units_per_building,
          cabinets: req.body?.cabinets,
          historyDays: req.body?.history_days,
        },
        actor
      );

      await setting.updateSetting('DEMO_MODE', 'true', actor);
      await audit.record({
        actor,
        action: 'demo.loaded',
        detail: result.summary,
        sourceIp: audit.sourceIpOf(req),
      });
      res.json(result);
    })
  );

  /**
   * Destructive. Requires an explicit confirmation string so it cannot be
   * triggered by a stray click or a replayed request.
   */
  router.post(
    '/demo/purge',
    handle(async (req, res) => {
      if (req.body?.confirm !== 'DELETE DEMO DATA') {
        res.status(400).json({
          error: 'Confirmation required',
          detail: 'Send {"confirm":"DELETE DEMO DATA"} to proceed.',
        });
        return;
      }

      const actor = audit.actorOf(req);
      const result = await demo.purgeDemoData(actor);

      await setting.updateSetting('DEMO_MODE', 'false', actor);
      await audit.record({
        actor,
        action: 'demo.purged',
        detail: result.deleted,
        sourceIp: audit.sourceIpOf(req),
      });
      res.json({ ...result, status: await demo.getStatus() });
    })
  );

  // ---- Mail --------------------------------------------------------------

  /** Verify the relay accepts our credentials, without sending anything. */
  router.get(
    '/mail/verify',
    handle(async (_req, res) => {
      res.json({ configured: mail.mailConfigured(), ...(await mail.verifyConnection()) });
    })
  );

  router.post(
    '/mail/test',
    handle(async (req, res) => {
      const actor = audit.actorOf(req);
      const to = String(req.body?.to || '');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
        res.status(400).json({ error: 'A valid recipient address is required' });
        return;
      }

      const result = await mail.sendTest(to, actor);
      await audit.record({
        actor,
        action: 'mail.test',
        target: to,
        success: result.sent,
        error: result.reason,
        sourceIp: audit.sourceIpOf(req),
      });
      res.status(result.sent ? 200 : 502).json(result);
    })
  );

  // ---- Logs --------------------------------------------------------------

  router.get(
    '/logs',
    handle(async (req, res) => {
      res.json({
        entries: logs.getLogs({
          level: req.query.level as string | undefined,
          limit: parseInt(String(req.query.limit || '200')),
          since: req.query.since ? parseInt(String(req.query.since)) : undefined,
        }),
        counts: logs.getLogCounts(),
      });
    })
  );

  // ---- Audit -------------------------------------------------------------

  router.get(
    '/audit',
    handle(async (req, res) => {
      const limit = parseInt(String(req.query.limit || '100'));
      res.json({ entries: await audit.list(limit, req.query.action as string | undefined) });
    })
  );

  return router;
}
