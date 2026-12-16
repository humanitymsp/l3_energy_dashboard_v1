// Append-only record of administrative actions.
//
// This is the only evidence of who changed a price, rotated a key or stopped
// a service. It is written for failures as well as successes - a stream of
// rejected attempts is exactly what an intrusion looks like.
import { Request } from 'express';
import { Logger } from '@aws-lambda-powertools/logger';
import { query } from '../../shared/database';

const logger = new Logger({ serviceName: 'admin-audit' });

/** Field names whose values must never reach the audit table. */
const REDACT = /key|secret|password|token|private/i;

function redact(detail: Record<string, any> = {}): Record<string, any> {
  const safe: Record<string, any> = {};
  for (const [field, value] of Object.entries(detail)) {
    safe[field] = REDACT.test(field) ? '[redacted]' : value;
  }
  return safe;
}

export function actorOf(req: Request): string {
  // No user accounts yet (BUILD_PLAN Q14), so the best available identity is
  // an operator-supplied label plus the source address.
  return (req.header('x-admin-user') || 'admin').slice(0, 120);
}

export function sourceIpOf(req: Request): string {
  return (req.header('x-forwarded-for')?.split(',')[0].trim() || req.ip || 'unknown').slice(0, 64);
}

export async function record(params: {
  actor: string;
  action: string;
  target?: string;
  detail?: Record<string, any>;
  success?: boolean;
  error?: string;
  sourceIp?: string;
}): Promise<void> {
  try {
    await query(
      `INSERT INTO admin_audit_log (actor, action, target, detail, success, error, source_ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        params.actor,
        params.action,
        params.target || null,
        redact(params.detail),
        params.success !== false,
        params.error || null,
        params.sourceIp || null,
      ]
    );
  } catch (error) {
    // Never let audit-write failure break the action itself, but make the gap
    // visible in the logs.
    logger.error('Could not write audit entry', { action: params.action, error });
  }
}

export async function list(limit = 100, action?: string): Promise<any[]> {
  const result = await query(
    `SELECT id, at, actor, action, target, detail, success, error, source_ip
     FROM admin_audit_log
     WHERE ($1::text IS NULL OR action = $1)
     ORDER BY at DESC
     LIMIT $2`,
    [action || null, Math.min(limit, 500)]
  );
  return result.rows;
}
