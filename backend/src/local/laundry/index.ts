// Laundry module wiring. Keeps the MQTT transport decoupled from the vend
// orchestrator and cycle tracker by registering the routing here.
import { Logger } from '@aws-lambda-powertools/logger';
import { onLaundryMessage, startLaundryTransport, stopLaundryTransport } from './transport';
import { handleVendAck } from './vend';
import { handleControllerState } from './cycles';
import { registerControllerFromAnnouncement } from './controllers';
import { startLaundryScheduler } from '../scheduler';

const logger = new Logger({ serviceName: 'laundry' });

export function startLaundry(): void {
  onLaundryMessage(async (mqttClientId, kind, payload) => {
    switch (kind) {
      case 'register':
        // Controller self-registration on boot. Creates an UNCLAIMED row - an
        // unknown board on the network can never vend by itself.
        await registerControllerFromAnnouncement(mqttClientId, payload);
        break;
      case 'vend/ack':
        await handleVendAck(mqttClientId, payload);
        break;
      case 'state':
        await handleControllerState(mqttClientId, payload);
        break;
      case 'event':
        // Controller-reported faults (jammed coin mech, door switch, etc).
        logger.info('Laundry controller event', { mqttClientId, payload });
        break;
      default:
        logger.warn('Unhandled laundry message kind', { mqttClientId, kind });
    }
  });

  startLaundryTransport();
  startLaundryScheduler();
  logger.info('Laundry subsystem started');
}

export function stopLaundry(): void {
  stopLaundryTransport();
}

export * as laundryQueries from './queries';
export * as laundryAdmin from './admin';
export * as laundryCredits from './credits';
export * as laundryControllers from './controllers';
export * as laundryProvisioning from './provisioning';
export * as laundryPublic from './public';
export * from './vend';
export * from './models';
export { closeStaleCycles, markOfflineMachines } from './cycles';
export { rollupLaundryDaily, rollupLaundryCreditPurchases } from './rollup';
export { LaundryError } from './types';
export { isConnected as isLaundryTransportConnected } from './transport';
