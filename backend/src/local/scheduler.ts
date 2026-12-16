// In-process cron scheduler for rollups/baselines.
//
// Replaces the pg_cron-based scheduling in database/schema.sql (which
// requires a Postgres build with the pg_cron extension - not available on
// plain postgres:16) and the scheduled-Lambda invocation used in AWS.
import cron from 'node-cron';
import { Logger } from '@aws-lambda-powertools/logger';
import { processHourlyRollups, processDailyRollups, cleanupOldEvents } from './rollup';
import { reconcileOpenVends } from './laundry/vend';
import { closeStaleCycles, markOfflineMachines } from './laundry/cycles';
import { rollupLaundryCreditPurchases, rollupLaundryDaily } from './laundry/rollup';

const logger = new Logger({ serviceName: 'local-scheduler' });

export function startRollupScheduler(): void {
  // Hourly rollups - 5 minutes past every hour, matching the previous pg_cron schedule.
  cron.schedule('5 * * * *', () => {
    processHourlyRollups().catch(err => logger.error('Hourly rollup failed', { err }));
  });

  // Daily rollups + baseline recalculation - 1:00 AM daily.
  cron.schedule('0 1 * * *', () => {
    processDailyRollups().catch(err => logger.error('Daily rollup failed', { err }));
  });

  // Cleanup of old raw_events (30d) / integration_events (90d) - 2:00 AM daily.
  cron.schedule('0 2 * * *', () => {
    cleanupOldEvents().catch(err => logger.error('Event cleanup failed', { err }));
  });

  logger.info('Rollup scheduler started');
}

export function startLaundryScheduler(): void {
  // Vend reconciliation holds customer money, so it runs often: any vend whose
  // pulses went in without a cycle starting gets refunded automatically.
  cron.schedule('* * * * *', () => {
    reconcileOpenVends().catch(err => logger.error('Vend reconciliation failed', { err }));
  });

  // Liveness + cycles orphaned by a controller dropping offline mid-run.
  cron.schedule('*/2 * * * *', () => {
    markOfflineMachines().catch(err => logger.error('Laundry offline sweep failed', { err }));
    closeStaleCycles().catch(err => logger.error('Stale cycle sweep failed', { err }));
  });

  // Daily laundry rollup - 1:10 AM, just after the energy daily rollup.
  cron.schedule('10 1 * * *', () => {
    rollupLaundryDaily()
      .then(() => rollupLaundryCreditPurchases())
      .catch(err => logger.error('Laundry daily rollup failed', { err }));
  });

  logger.info('Laundry scheduler started');
}
