// Laundry HTTP API, mounted at /api/laundry by backend/src/index.ts.
//
// Auth: mutating routes require `x-api-key` to match LAUNDRY_API_KEY. That is
// an interim measure - it protects the money endpoints until the real
// user/role auth lands (docs/BUILD_PLAN.md Phase 3, Q14). If the variable is
// unset the gate is open and every request logs a warning, so a production
// deploy without a key is noisy rather than silently unprotected.
import { randomUUID } from 'crypto';
import express, { NextFunction, Request, Response, Router } from 'express';
import { Logger } from '@aws-lambda-powertools/logger';
import * as commissioning from './commissioning';
import { getStatus as getDemoStatus } from '../demo';
import * as queries from './queries';
import * as admin from './admin';
import * as credits from './credits';
import * as controllers from './controllers';
import * as provisioning from './provisioning';
import * as publicApi from './public';
import { requestVend } from './vend';
import { isConnected } from './transport';
import { LaundryError } from './types';

const logger = new Logger({ serviceName: 'laundry-api' });

function requireApiKey(req: Request, res: Response, next: NextFunction) {
  // A signed-in operator (manager or admin) is sufficient. Checked first so
  // the browser never needs a bundled secret, and so the audit trail names a
  // person. Viewers are read-only and fall through to the key check, which
  // they will fail - correct, since these are write endpoints.
  if (req.user && (req.user.role === 'manager' || req.user.role === 'admin')) {
    if (req.user.must_change_password) {
      return res.status(403).json({
        error: 'Password change required before continuing',
        code: 'PASSWORD_CHANGE_REQUIRED',
      });
    }
    return next();
  }

  // Shared key for machine-to-machine callers: controllers, provisioning
  // scripts, the simulator.
  const expected = process.env.LAUNDRY_API_KEY;

  if (!expected) {
    logger.warn('LAUNDRY_API_KEY is not set - laundry write endpoints are UNPROTECTED', {
      path: req.path,
    });
    return next();
  }

  const provided = req.header('x-api-key');
  if (provided !== expected) {
    return res.status(401).json({ error: 'Authentication required: sign in or provide x-api-key' });
  }
  return next();
}

/** Turns LaundryError into its own status code; anything else is a 500. */
function handle(fn: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (error) {
      if (error instanceof LaundryError) {
        logger.warn('Laundry request rejected', {
          path: req.path,
          code: error.code,
          message: error.message,
        });
        res.status(error.statusCode).json({ error: error.message, code: error.code });
        return;
      }
      logger.error('Laundry request failed', { path: req.path, error });
      res.status(500).json({ error: 'Internal server error' });
    }
  };
}

const str = (v: any): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
const int = (v: any, fallback: number): number => {
  const parsed = parseInt(v);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export function createLaundryRouter(): Router {
  const router = express.Router();

  router.get(
    '/health',
    handle(async (_req, res) => {
      res.json({
        transport: isConnected() ? 'connected' : 'disconnected',
        api_key_configured: !!process.env.LAUNDRY_API_KEY,
        balance_drift: await credits.auditBalances(),
      });
    })
  );

  // ---- Customer-facing QR flow (no API key) ------------------------------

  router.get(
    '/public/machine/:qrCode',
    handle(async (req, res) => {
      res.json(await publicApi.getPublicMachine(req.params.qrCode));
    })
  );

  router.post(
    '/public/machine/:qrCode/pay',
    handle(async (req, res) => {
      res.json(
        await publicApi.payForMachine({
          qrCode: req.params.qrCode,
          idempotencyKey: str(req.body?.idempotency_key),
          simulate: str(req.body?.simulate),
        })
      );
    })
  );

  router.get(
    '/public/vend/:commandId',
    handle(async (req, res) => {
      res.json(await publicApi.getVendStatus(req.params.commandId));
    })
  );

  // ---- Controllers -------------------------------------------------------

  router.get(
    '/controllers',
    handle(async (req, res) => {
      res.json({ controllers: await controllers.listControllers(str(req.query.propertyId)) });
    })
  );

  router.get(
    '/controllers/:externalId',
    handle(async (req, res) => {
      res.json({ controller: await controllers.getControllerDetail(req.params.externalId) });
    })
  );

  router.post(
    '/controllers',
    requireApiKey,
    handle(async (req, res) => {
      const controller = await controllers.createController({
        propertyExternalId: req.body.property_id,
        buildingExternalId: req.body.building_id,
        externalId: req.body.external_id,
        name: req.body.name,
        mqttClientId: req.body.mqtt_client_id,
        location: req.body.location,
        kind: req.body.kind,
        relayCount: req.body.relay_count,
        inputCount: req.body.input_count,
      });
      res.status(201).json({ controller });
    })
  );

  /** Assign a self-registered board to a location. */
  router.post(
    '/controllers/claim',
    requireApiKey,
    handle(async (req, res) => {
      const controller = await controllers.claimController({
        mqttClientId: req.body.mqtt_client_id,
        propertyExternalId: req.body.property_id,
        buildingExternalId: req.body.building_id,
        externalId: req.body.external_id,
        name: req.body.name,
        location: req.body.location,
      });
      res.json({ controller });
    })
  );

  router.patch(
    '/controllers/:externalId',
    requireApiKey,
    handle(async (req, res) => {
      res.json({ controller: await controllers.updateController(req.params.externalId, req.body) });
    })
  );

  router.post(
    '/controllers/:externalId/channels',
    requireApiKey,
    handle(async (req, res) => {
      res.json({
        controller: await controllers.assignChannels(req.params.externalId, {
          pockets: req.body.pockets,
          machineRelays: req.body.machine_relays,
        }),
      });
    })
  );

  // ---- Location provisioning --------------------------------------------

  router.get(
    '/templates',
    handle(async (_req, res) => {
      res.json({
        templates: provisioning.SITE_TEMPLATES.map((template) => ({
          ...template,
          capacity: provisioning.stacksPerController(template),
        })),
      });
    })
  );

  /** Stand up a whole new location from a template. */
  router.post(
    '/provision',
    requireApiKey,
    handle(async (req, res) => {
      const report = await provisioning.provisionLocation({
        templateId: req.body.template_id,
        siteCode: req.body.site_code,
        propertyExternalId: req.body.property_id,
        propertyName: req.body.property_name,
        address: req.body.address,
        city: req.body.city,
        state: req.body.state,
        zipCode: req.body.zip_code,
        buildingExternalId: req.body.building_id,
        buildingName: req.body.building_name,
        stackCount: req.body.stack_count,
        washerPriceCents: req.body.washer_price_cents,
        dryerPriceCents: req.body.dryer_price_cents,
        qrBaseUrl: req.body.qr_base_url,
        dryRun: req.body.dry_run,
      });
      res.status(report.dry_run ? 200 : 201).json(report);
    })
  );

  router.get(
    '/qr-labels',
    handle(async (req, res) => {
      res.json({ labels: await provisioning.getQrLabels(str(req.query.propertyId)) });
    })
  );

  // ---- Read models -------------------------------------------------------

  router.get(
    '/overview',
    handle(async (req, res) => {
      res.json(await queries.getOverview(str(req.query.propertyId)));
    })
  );

  router.get(
    '/machines',
    handle(async (req, res) => {
      res.json({ machines: await queries.getMachines(str(req.query.propertyId)) });
    })
  );

  router.get(
    '/machines/:externalId',
    handle(async (req, res) => {
      res.json({ machine: await admin.getMachineDetail(req.params.externalId) });
    })
  );

  router.get(
    '/models',
    handle(async (_req, res) => {
      res.json({ models: admin.listModels() });
    })
  );

  router.get(
    '/cycles',
    handle(async (req, res) => {
      res.json({
        cycles: await queries.getCycles({
          propertyId: str(req.query.propertyId),
          machineId: str(req.query.machineId),
          limit: int(req.query.limit, 50),
        }),
      });
    })
  );

  router.get(
    '/vends',
    handle(async (req, res) => {
      res.json({
        vends: await queries.getVendCommands({
          propertyId: str(req.query.propertyId),
          machineId: str(req.query.machineId),
          status: str(req.query.status),
          limit: int(req.query.limit, 50),
        }),
      });
    })
  );

  router.get(
    '/revenue',
    handle(async (req, res) => {
      res.json({
        revenue: await queries.getRevenueSeries(str(req.query.propertyId), int(req.query.days, 30)),
      });
    })
  );

  router.get(
    '/usage-by-hour',
    handle(async (req, res) => {
      res.json({
        usage: await queries.getUsageByHour(str(req.query.propertyId), int(req.query.days, 30)),
      });
    })
  );

  router.get(
    '/accounts',
    handle(async (req, res) => {
      res.json({ accounts: await queries.getAccounts(str(req.query.propertyId)) });
    })
  );

  router.get(
    '/accounts/:externalId/transactions',
    handle(async (req, res) => {
      res.json({
        transactions: await credits.getTransactions(req.params.externalId, int(req.query.limit, 50)),
      });
    })
  );

  // ---- Provisioning -----------------------------------------------------

  router.post(
    '/machines',
    requireApiKey,
    handle(async (req, res) => {
      const result = await admin.registerMachine({
        propertyExternalId: req.body.property_id,
        buildingExternalId: req.body.building_id,
        externalId: req.body.external_id,
        name: req.body.name,
        location: req.body.location,
        modelId: req.body.model_id,
        controllerExternalId: req.body.controller_id,
        vendRelayChannel: req.body.vend_relay_channel,
        independentPocketVend: req.body.independent_pocket_vend,
        serialNumber: req.body.serial_number,
        installationDate: req.body.installation_date,
        coinValueCents: req.body.coin_value_cents,
        pulseLengthMs: req.body.pulse_length_ms,
        pulseIntervalMs: req.body.pulse_interval_ms,
        maxPulsesPerVend: req.body.max_pulses_per_vend,
        vendEnabled: req.body.vend_enabled,
        pockets: req.body.pockets,
      });
      res.status(201).json(result);
    })
  );

  router.patch(
    '/machines/:externalId',
    requireApiKey,
    handle(async (req, res) => {
      res.json({ machine: await admin.updateMachine(req.params.externalId, req.body) });
    })
  );

  router.delete(
    '/machines/:externalId',
    requireApiKey,
    handle(async (req, res) => {
      await admin.deleteMachine(req.params.externalId);
      res.status(204).send();
    })
  );

  router.patch(
    '/pockets/:externalId',
    requireApiKey,
    handle(async (req, res) => {
      res.json({ pocket: await admin.updatePocket(req.params.externalId, req.body) });
    })
  );

  router.post(
    '/accounts',
    requireApiKey,
    handle(async (req, res) => {
      const account = await credits.createAccount({
        propertyExternalId: req.body.property_id,
        externalId: req.body.external_id,
        unitExternalId: req.body.unit_id,
        holderName: req.body.holder_name,
        holderEmail: req.body.holder_email,
      });
      res.status(201).json({ account });
    })
  );

  // ---- Money ------------------------------------------------------------

  /**
   * Credit purchase. Call from a payment processor webhook and pass the
   * processor's event id as `idempotency_key` - webhooks get redelivered, and
   * without the key that would double-credit the account.
   *
   * Pass `machine_id` (+ `pocket_id` on a stack) to vend immediately on
   * purchase: that is the "signal the machine when credits are bought" path.
   */
  router.post(
    '/credits/purchase',
    requireApiKey,
    handle(async (req, res) => {
      const idempotencyKey = str(req.body.idempotency_key);
      if (!idempotencyKey) {
        throw new LaundryError(
          'idempotency_key is required (use the payment processor event id)',
          'MISSING_IDEMPOTENCY_KEY'
        );
      }

      const purchase = await credits.purchaseCredits({
        accountExternalId: req.body.account_id,
        amountCents: req.body.amount_cents,
        idempotencyKey,
        paymentProvider: str(req.body.payment_provider),
        paymentReference: str(req.body.payment_reference),
        createdBy: str(req.body.created_by),
        note: str(req.body.note),
      });

      const response: Record<string, unknown> = {
        account_id: req.body.account_id,
        balance_cents: purchase.balanceAfterCents,
        balance: purchase.balanceAfterCents / 100,
        replayed: purchase.replayed,
        transaction_id: purchase.txn.id,
      };

      if (str(req.body.machine_id)) {
        // Vend failures must not roll back the purchase - the money is in the
        // account either way, so report the failure and leave the balance.
        try {
          const vend = await requestVend({
            machineExternalId: req.body.machine_id,
            pocketExternalId: str(req.body.pocket_id),
            accountExternalId: req.body.account_id,
            idempotencyKey: `${idempotencyKey}:vend`,
            requestedBy: str(req.body.created_by) || 'credits/purchase',
          });
          response.vend = {
            command_id: vend.command.id,
            status: vend.command.status,
            pulses: vend.pulses,
            delivered_cents: vend.deliveredCents,
          };
          response.balance_cents = vend.balanceAfterCents ?? response.balance_cents;
          response.balance = (vend.balanceAfterCents ?? purchase.balanceAfterCents) / 100;
        } catch (error) {
          response.vend = {
            error: error instanceof Error ? error.message : String(error),
            code: error instanceof LaundryError ? error.code : 'VEND_FAILED',
          };
        }
      }

      res.status(201).json(response);
    })
  );

  /** Send the vend signal to a machine using existing credit. */
  router.post(
    '/vend',
    requireApiKey,
    handle(async (req, res) => {
      const result = await requestVend({
        machineExternalId: req.body.machine_id,
        pocketExternalId: str(req.body.pocket_id),
        accountExternalId: str(req.body.account_id),
        amountCents: req.body.amount_cents,
        // Generated when absent so the UI's "test vend" button works, but a
        // real client should always supply one so retries are safe.
        idempotencyKey: str(req.body.idempotency_key) || `vend:${randomUUID()}`,
        requestedBy: str(req.body.requested_by) || 'api',
      });

      res.status(202).json({
        command_id: result.command.id,
        status: result.command.status,
        machine_id: req.body.machine_id,
        pulses: result.pulses,
        amount_cents: result.command.amount_cents,
        delivered_cents: result.deliveredCents,
        balance_cents: result.balanceAfterCents,
        expires_at: result.command.expires_at,
        replayed: result.replayed,
      });
    })
  );

  router.post(
    '/accounts/:externalId/adjust',
    requireApiKey,
    handle(async (req, res) => {
      const account = await credits.requireAccountByExternalId(req.params.externalId);
      const result = await credits.applyLedgerEntry({
        accountId: account.id,
        txnType: 'adjustment' as any,
        amountCents: req.body.amount_cents,
        idempotencyKey: str(req.body.idempotency_key) || `adjust:${randomUUID()}`,
        note: str(req.body.note) || 'Manual adjustment',
        createdBy: str(req.body.created_by) || 'admin',
      });
      res.json({ balance_cents: result.balanceAfterCents, transaction_id: result.txn.id });
    })
  );

  // ---- Commissioning -----------------------------------------------------

  router.get(
    '/commissioning',
    requireApiKey,
    handle(async (_req, res) => {
      res.json({ sites: await commissioning.listSites() });
    })
  );

  router.get(
    '/commissioning/:propertyExternalId',
    requireApiKey,
    handle(async (req, res) => {
      const status = await commissioning.getStatus(req.params.propertyExternalId);

      // The readiness check is the authority on go-live; fold its verdict in
      // rather than duplicating the logic here where the two could disagree.
      const demoStatus = await getDemoStatus();
      const readinessPassed = demoStatus.readiness.every((check) => check.ok);

      res.json({ status: commissioning.applyReadiness(status, readinessPassed) });
    })
  );

  router.post(
    '/commissioning/:propertyExternalId/:stepKey',
    requireApiKey,
    handle(async (req, res) => {
      await commissioning.setStep({
        propertyExternalId: req.params.propertyExternalId,
        stepKey: req.params.stepKey,
        completed: req.body?.completed !== false,
        note: req.body?.note,
        actor: req.user?.email || 'api-key',
      });
      res.json({ ok: true });
    })
  );

  return router;
}
