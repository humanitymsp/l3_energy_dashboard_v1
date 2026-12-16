// Site side of fleet monitoring: pushes this site's health to the admin hub.
//
// Outbound-only by design. A property's site server sits behind the property's
// NAT with no inbound route (and per the proposal it must keep working with no
// internet at all), so the hub can never poll it. If the link is down the push
// simply fails and is retried on the next tick - nothing local is affected.
import cron from 'node-cron';
import axios from 'axios';
import { Logger } from '@aws-lambda-powertools/logger';
import { collectSiteHealth } from './health';

const logger = new Logger({ serviceName: 'fleet-reporter' });

let consecutiveFailures = 0;

export async function reportHealthToHub(): Promise<boolean> {
  const hubUrl = process.env.FLEET_HUB_URL;
  const hubKey = process.env.FLEET_HUB_KEY;

  if (!hubUrl) {
    return false;
  }

  try {
    const report = await collectSiteHealth();

    await axios.post(`${hubUrl.replace(/\/+$/, '')}/api/fleet/report`, report, {
      headers: {
        'content-type': 'application/json',
        ...(hubKey ? { 'x-fleet-key': hubKey } : {}),
      },
      timeout: 10000,
    });

    if (consecutiveFailures > 0) {
      logger.info('Fleet reporting recovered', { afterFailures: consecutiveFailures });
      consecutiveFailures = 0;
    }
    return true;
  } catch (error) {
    consecutiveFailures++;
    // Log loudly the first few times, then back off so a long outage doesn't
    // fill the disk with identical lines.
    const message = error instanceof Error ? error.message : String(error);
    if (consecutiveFailures <= 3 || consecutiveFailures % 60 === 0) {
      logger.warn('Could not push health report to fleet hub', {
        hubUrl,
        consecutiveFailures,
        error: message,
      });
    }
    return false;
  }
}

export function startFleetReporter(): void {
  const hubUrl = process.env.FLEET_HUB_URL;
  if (!hubUrl) {
    logger.info('FLEET_HUB_URL not set - this site will not report to a hub');
    return;
  }

  if (!process.env.FLEET_SITE_ID) {
    logger.error('FLEET_SITE_ID is not set - refusing to report with an ambiguous site identity');
    return;
  }

  const intervalSeconds = parseInt(process.env.FLEET_REPORT_INTERVAL_SECONDS || '60');
  const expression = intervalSeconds >= 60 ? `*/${Math.round(intervalSeconds / 60)} * * * *` : '* * * * *';

  cron.schedule(expression, () => {
    reportHealthToHub().catch((err) => logger.error('Fleet report failed', { err }));
  });

  // Report immediately so a freshly started site appears in the dashboard
  // without waiting for the first tick.
  reportHealthToHub().catch(() => undefined);

  logger.info('Fleet reporter started', {
    hubUrl,
    siteId: process.env.FLEET_SITE_ID,
    intervalSeconds,
  });
}
