// Commissioning checklist for a property.
//
// Two kinds of step:
//
//   DERIVED - the system can see whether it is true (controllers reporting,
//             relay maps verified, QR codes generated). Never stored, so it
//             cannot drift from reality or be ticked off dishonestly.
//   MANUAL  - only a human knows (hardware ordered, cable pulled, labels
//             applied). Stored in site_commissioning.
//
// The distinction matters: a checklist whose items can be ticked without the
// underlying thing being true is worse than no checklist, because it is
// trusted.
import { Logger } from '@aws-lambda-powertools/logger';
import { query } from '../../shared/database';
import { LaundryError } from './types';

const logger = new Logger({ serviceName: 'commissioning' });

export type StepKind = 'derived' | 'manual';

export interface Step {
  key: string;
  title: string;
  detail: string;
  kind: StepKind;
  complete: boolean;
  /** Progress for countable steps, e.g. "2 of 4 controllers". */
  progress?: string;
  /** True when nothing can proceed until this is done. */
  blocking?: boolean;
  completedAt?: Date;
  completedBy?: string;
  note?: string;
  /** Where in the app to go and do it. */
  action?: { label: string; to: string };
}

export interface CommissioningStatus {
  propertyId: string;
  propertyExternalId: string;
  propertyName: string;
  steps: Step[];
  complete: number;
  total: number;
  /** Short statement of what to do next. */
  nextAction: string;
}

const MANUAL_STEPS: Array<{ key: string; title: string; detail: string }> = [
  {
    key: 'hardware_ordered',
    title: 'Hardware ordered',
    detail:
      'Controllers, PoE switch, harnesses and labels. See the hardware bill of materials. ' +
      'Do not order harnesses for every cabinet until the bench test has settled whether ' +
      'each cabinet needs one vend line or two.',
  },
  {
    key: 'network_configured',
    title: 'Network configured',
    detail:
      'Laundry IoT VLAN, DHCP reservations for every controller, firewall rules allowing ' +
      'the controllers to reach the broker and nothing else.',
  },
  {
    key: 'bench_tested',
    title: 'One cabinet bench tested',
    detail:
      'Coin input pinout, voltage and polarity confirmed against the service manual; pulse ' +
      'timing measured; established whether washer and dryer vend independently; confirmed ' +
      'the feedback signal is a dry contact and not mains voltage.',
  },
  {
    key: 'labels_applied',
    title: 'Labels printed and applied',
    detail:
      'Print one, scan it with several phones in the laundry room lighting, then print the ' +
      'rest. Check the QR base URL first - labels are expensive to reprint.',
  },
];

export async function getStatus(propertyExternalId: string): Promise<CommissioningStatus> {
  const property = await query(
    'SELECT id, external_id, name FROM properties WHERE external_id = $1',
    [propertyExternalId]
  );
  if (!property.rows[0]) {
    throw new LaundryError(`Property '${propertyExternalId}' not found`, 'NOT_FOUND', 404);
  }
  const { id: propertyId, external_id, name } = property.rows[0];

  // --- observable facts -------------------------------------------------
  const counts = await query(
    `SELECT
       (SELECT COUNT(*)::int FROM laundry_machines WHERE property_id = $1) AS machines,
       (SELECT COUNT(*)::int FROM laundry_pockets p
          JOIN laundry_machines m ON p.machine_id = m.id
         WHERE m.property_id = $1) AS pockets,
       (SELECT COUNT(*)::int FROM laundry_pockets p
          JOIN laundry_machines m ON p.machine_id = m.id
         WHERE m.property_id = $1 AND p.qr_code IS NOT NULL) AS with_qr,
       (SELECT COUNT(*)::int FROM laundry_controllers WHERE property_id = $1) AS controllers,
       (SELECT COUNT(*)::int FROM laundry_controllers
         WHERE property_id = $1 AND last_seen > NOW() - INTERVAL '10 minutes') AS controllers_live,
       (SELECT COUNT(*)::int FROM laundry_controllers
         WHERE property_id = $1 AND provisioned) AS controllers_verified,
       (SELECT COUNT(*)::int FROM laundry_cycles WHERE property_id = $1) AS cycles`,
    [propertyId]
  );
  const c = counts.rows[0];

  const stored = await query('SELECT * FROM site_commissioning WHERE property_id = $1', [propertyId]);
  const byKey = new Map(stored.rows.map((row: any) => [row.step_key, row]));

  const steps: Step[] = [];

  steps.push({
    key: 'created',
    title: 'Property and machines created',
    detail: `${c.machines} cabinet(s), ${c.pockets} drum(s)`,
    kind: 'derived',
    complete: c.machines > 0,
    progress: `${c.machines} cabinets`,
    action: { label: 'Machines', to: '/laundry' },
  });

  steps.push({
    key: 'qr_generated',
    title: 'QR codes generated',
    detail: 'Every drum has a unique code for residents to scan',
    kind: 'derived',
    complete: c.pockets > 0 && c.with_qr === c.pockets,
    progress: `${c.with_qr} of ${c.pockets}`,
    action: { label: 'Print labels', to: '/laundry/labels' },
  });

  // Manual steps are interleaved in the order the work actually happens.
  const manual = (key: string): Step => {
    const spec = MANUAL_STEPS.find((s) => s.key === key)!;
    const row: any = byKey.get(key);
    return {
      key,
      title: spec.title,
      detail: spec.detail,
      kind: 'manual',
      complete: !!row?.completed,
      completedAt: row?.completed_at,
      completedBy: row?.completed_by,
      note: row?.note,
    };
  };

  steps.push(manual('hardware_ordered'));
  steps.push(manual('network_configured'));

  steps.push({
    key: 'controllers_registered',
    title: 'Controllers reporting in',
    detail:
      'Controllers self-register when they boot. A controller that has never reported is ' +
      'either unpowered or cannot reach the broker.',
    kind: 'derived',
    complete: c.controllers > 0 && c.controllers_live === c.controllers,
    progress: `${c.controllers_live} of ${c.controllers} live`,
    action: { label: 'Controllers', to: '/laundry' },
  });

  steps.push(manual('bench_tested'));

  steps.push({
    key: 'maps_verified',
    title: 'Relay maps verified against real wiring',
    detail:
      'Until a human confirms which relay drives which machine, vends are refused. A wrong ' +
      'map charges one resident and starts somebody else\u2019s machine.',
    kind: 'derived',
    complete: c.controllers > 0 && c.controllers_verified === c.controllers,
    progress: `${c.controllers_verified} of ${c.controllers} verified`,
    blocking: true,
    action: { label: 'Controllers', to: '/laundry' },
  });

  steps.push(manual('labels_applied'));

  steps.push({
    key: 'first_cycle',
    title: 'First real cycle completed',
    detail: 'Proves payment, vend, machine start and revenue attribution all work end to end',
    kind: 'derived',
    complete: c.cycles > 0,
    progress: `${c.cycles} cycle(s)`,
    action: { label: 'Activity', to: '/laundry' },
  });

  steps.push({
    key: 'go_live',
    title: 'Go-live checks passed',
    detail:
      'Real payment provider, TLS, reachable QR base URL, sample data removed, two ' +
      'administrators. Checked continuously on the platform console.',
    kind: 'derived',
    // Evaluated by the readiness check, which is the authority. Reported here
    // rather than duplicated, so the two can never disagree.
    complete: false,
    blocking: true,
    action: { label: 'Readiness', to: '/admin/platform' },
  });

  const complete = steps.filter((s) => s.complete).length;
  const next = steps.find((s) => !s.complete);

  return {
    propertyId,
    propertyExternalId: external_id,
    propertyName: name,
    steps,
    complete,
    total: steps.length,
    nextAction: next ? next.title : 'Commissioning complete',
  };
}

/** Fold the live readiness result into the final step. */
export function applyReadiness(status: CommissioningStatus, readinessPassed: boolean): CommissioningStatus {
  const step = status.steps.find((s) => s.key === 'go_live');
  if (step) {
    step.complete = readinessPassed;
  }
  const complete = status.steps.filter((s) => s.complete).length;
  const next = status.steps.find((s) => !s.complete);
  return {
    ...status,
    complete,
    nextAction: next ? next.title : 'Commissioning complete',
  };
}

export async function setStep(params: {
  propertyExternalId: string;
  stepKey: string;
  completed: boolean;
  note?: string;
  actor: string;
}): Promise<void> {
  if (!MANUAL_STEPS.some((s) => s.key === params.stepKey)) {
    // Derived steps reflect observed state; allowing them to be ticked by hand
    // would let the checklist claim something untrue.
    throw new LaundryError(
      `'${params.stepKey}' is observed by the system and cannot be ticked by hand. ` +
        'It becomes complete when the condition is actually true.',
      'DERIVED_STEP',
      400
    );
  }

  const property = await query('SELECT id FROM properties WHERE external_id = $1', [
    params.propertyExternalId,
  ]);
  if (!property.rows[0]) {
    throw new LaundryError(
      `Property '${params.propertyExternalId}' not found`,
      'NOT_FOUND',
      404
    );
  }

  await query(
    `INSERT INTO site_commissioning (property_id, step_key, completed, completed_at,
                                     completed_by, note)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (property_id, step_key) DO UPDATE
       SET completed = EXCLUDED.completed,
           completed_at = EXCLUDED.completed_at,
           completed_by = EXCLUDED.completed_by,
           note = COALESCE(EXCLUDED.note, site_commissioning.note),
           updated_at = NOW()`,
    [
      property.rows[0].id,
      params.stepKey,
      params.completed,
      params.completed ? new Date() : null,
      params.completed ? params.actor : null,
      params.note ?? null,
    ]
  );

  logger.info('Commissioning step updated', {
    property: params.propertyExternalId,
    step: params.stepKey,
    completed: params.completed,
    actor: params.actor,
  });
}

/** Summary across all properties, for the provisioning page. */
export async function listSites(): Promise<
  Array<{ externalId: string; name: string; complete: number; total: number; nextAction: string }>
> {
  const properties = await query(
    'SELECT external_id FROM properties WHERE NOT is_demo ORDER BY name'
  );

  const out = [];
  for (const row of properties.rows) {
    try {
      const status = await getStatus(row.external_id);
      out.push({
        externalId: status.propertyExternalId,
        name: status.propertyName,
        complete: status.complete,
        total: status.total,
        nextAction: status.nextAction,
      });
    } catch {
      /* skip anything that cannot be read rather than failing the whole list */
    }
  }
  return out;
}
