// Fleet API. Two distinct audiences, two distinct auth schemes:
//
//   * POST /api/fleet/report  - site servers pushing health. Authenticated with
//     FLEET_HUB_KEY, a shared secret held by each site.
//   * GET  /api/fleet/*       - the ADMIN dashboard. Authenticated with
//     FLEET_ADMIN_KEY. This is cross-property data and must not be visible to
//     a single property's staff.
//
// Both gates are server-side, so the admin view cannot be reached by hiding a
// link in the UI. Until real user auth lands (docs/BUILD_PLAN.md Q14) these
// shared secrets are the enforcement boundary; treat FLEET_ADMIN_KEY as a
// password and do not embed it in a customer-facing build.
import express, { NextFunction, Request, Response, Router } from 'express';
import { Logger } from '@aws-lambda-powertools/logger';
import { collectSiteHealth } from './health';
import {
  getFleetSummary,
  getSiteHistory,
  ingestHealthReport,
  isHub,
  listFleetSites,
  setSiteMonitored,
} from './hub';

const logger = new Logger({ serviceName: 'fleet-api' });

function requireHubRole(_req: Request, res: Response, next: NextFunction) {
  if (!isHub()) {
    return res.status(404).json({
      error: 'This instance is not a fleet hub. Set FLEET_ROLE=hub to enable the fleet API.',
    });
  }
  return next();
}

/** Site -> hub reporting key. */
function requireFleetKey(req: Request, res: Response, next: NextFunction) {
  const expected = process.env.FLEET_HUB_KEY;
  if (!expected) {
    logger.warn('FLEET_HUB_KEY is not set - the fleet report endpoint is UNPROTECTED');
    return next();
  }
  if (req.header('x-fleet-key') !== expected) {
    return res.status(401).json({ error: 'Invalid or missing x-fleet-key' });
  }
  return next();
}

/**
 * Cross-property admin access: a signed-in administrator, or the shared key.
 *
 * The session is checked first so a real identity is preferred over a shared
 * secret, and so the audit trail records a person rather than "api-key".
 */
function requireAdminKey(req: Request, res: Response, next: NextFunction) {
  if (req.user?.role === 'admin' && !req.user.must_change_password) {
    return next();
  }

  const expected = process.env.FLEET_ADMIN_KEY;
  if (!expected) {
    logger.error('FLEET_ADMIN_KEY is not set - refusing to serve cross-property admin data');
    return res.status(503).json({
      error:
        'Fleet admin API is disabled because FLEET_ADMIN_KEY is not configured on the server.',
    });
  }
  if (req.header('x-admin-key') !== expected) {
    return res.status(401).json({ error: 'Invalid or missing x-admin-key' });
  }
  return next();
}

function handle(fn: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (error) {
      logger.error('Fleet request failed', { path: req.path, error });
      res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
    }
  };
}

export function createFleetRouter(): Router {
  const router = express.Router();

  // Available on EVERY instance, hub or site: lets an operator (or a probe)
  // check one server directly without going through the hub.
  router.get(
    '/local-health',
    handle(async (_req, res) => {
      res.json(await collectSiteHealth());
    })
  );

  router.post(
    '/report',
    requireHubRole,
    requireFleetKey,
    handle(async (req, res) => {
      await ingestHealthReport(req.body);
      res.status(202).json({ accepted: true });
    })
  );

  router.get(
    '/sites',
    requireHubRole,
    requireAdminKey,
    handle(async (_req, res) => {
      res.json({ sites: await listFleetSites() });
    })
  );

  router.get(
    '/summary',
    requireHubRole,
    requireAdminKey,
    handle(async (_req, res) => {
      res.json(await getFleetSummary());
    })
  );

  router.get(
    '/sites/:siteId/history',
    requireHubRole,
    requireAdminKey,
    handle(async (req, res) => {
      const limit = parseInt(String(req.query.limit || '100'));
      res.json({ history: await getSiteHistory(req.params.siteId, limit) });
    })
  );

  router.patch(
    '/sites/:siteId',
    requireHubRole,
    requireAdminKey,
    handle(async (req, res) => {
      await setSiteMonitored(req.params.siteId, !!req.body.monitored);
      res.json({ site_id: req.params.siteId, monitored: !!req.body.monitored });
    })
  );

  return router;
}
