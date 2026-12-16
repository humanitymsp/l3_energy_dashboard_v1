// Local (AWS-free) alerting.
//
// Mirrors src/functions/alert/index.ts, but replaces SNS/SES with the two
// channels actually contracted in docs/PROPOSAL.md: a local SMTP relay
// (nodemailer) for email, and Web Push (no third-party SaaS) for push
// notifications. See docs/BUILD_PLAN.md Q12/Q13 for the open questions on
// mail deliverability and Web Push's internet dependency for delivery.
import axios from 'axios';
import nodemailer from 'nodemailer';
import webpush from 'web-push';
import { Logger } from '@aws-lambda-powertools/logger';
import { query } from '../shared/database';
import { AlertChannel, AnomalySeverity } from '../shared/types';

const logger = new Logger({ serviceName: 'local-alerting' });

let mailTransport: nodemailer.Transporter | null = null;
function getMailTransport(): nodemailer.Transporter | null {
  if (!process.env.SMTP_HOST) {
    return null;
  }
  if (!mailTransport) {
    mailTransport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT || '25'),
      secure: process.env.SMTP_SECURE === 'true',
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } : undefined,
    });
  }
  return mailTransport;
}

let webPushConfigured = false;
function ensureWebPushConfigured(): boolean {
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT || 'mailto:admin@example.com';

  if (!publicKey || !privateKey) {
    return false;
  }
  if (!webPushConfigured) {
    webpush.setVapidDetails(subject, publicKey, privateKey);
    webPushConfigured = true;
  }
  return true;
}

export async function processAlert(anomaly: any): Promise<void> {
  const matchingRules = await findMatchingAlertRules(anomaly);

  if (matchingRules.length === 0) {
    logger.debug('No matching alert rules', { anomaly });
    return;
  }

  for (const rule of matchingRules) {
    if (!shouldTriggerAlert(rule)) {
      logger.debug('Alert suppressed by cooldown or mute', { ruleId: rule.id });
      continue;
    }

    const alert = await createAlert(rule, anomaly);
    await dispatchNotifications(alert, rule.channels);
  }
}

async function findMatchingAlertRules(anomaly: any): Promise<any[]> {
  const result = await query(
    `SELECT *
     FROM alert_rules
     WHERE enabled = true
       AND (muted_until IS NULL OR muted_until < NOW())
       AND metric_type = $1
       AND (property_id IS NULL OR property_id = $2)
       AND (building_id IS NULL OR building_id = $3)
       AND (unit_id IS NULL OR unit_id = $4)`,
    [anomaly.metric_type, anomaly.property_id, anomaly.building_id, anomaly.unit_id]
  );

  return result.rows.filter((rule: any) => evaluateCondition(rule.condition, anomaly));
}

function evaluateCondition(condition: any, anomaly: any): boolean {
  if (condition.operator === 'baseline_deviation') {
    return anomaly.anomaly_type === 'baseline_deviation' &&
           anomaly.deviation_percent >= (condition.multiplier || 2) * 100;
  }

  if (condition.operator === '>') {
    return anomaly.actual_value > condition.threshold;
  }

  if (condition.operator === '>=') {
    return anomaly.actual_value >= condition.threshold;
  }

  if (condition.operator === '<') {
    return anomaly.actual_value < condition.threshold;
  }

  if (condition.operator === '<=') {
    return anomaly.actual_value <= condition.threshold;
  }

  if (condition.operator === '=') {
    return anomaly.actual_value === condition.threshold;
  }

  return true;
}

function shouldTriggerAlert(rule: any): boolean {
  if (rule.muted_until && new Date(rule.muted_until) > new Date()) {
    return false;
  }

  return true;
}

async function createAlert(rule: any, anomaly: any): Promise<any> {
  const unitInfo = await query(
    `SELECT u.unit_number, b.name as building_name, p.name as property_name
     FROM units u
     JOIN buildings b ON u.building_id = b.id
     JOIN properties p ON u.property_id = p.id
     WHERE u.id = $1`,
    [anomaly.unit_id]
  );

  const location = unitInfo.rows.length > 0
    ? `${unitInfo.rows[0].property_name} - ${unitInfo.rows[0].building_name} - Unit ${unitInfo.rows[0].unit_number}`
    : 'Unknown location';

  const title = `${getSeverityLabel(anomaly.severity)} ${anomaly.anomaly_type.replace(/_/g, ' ').toUpperCase()}`;
  const message = `${anomaly.description}\n\nLocation: ${location}\nRecommended Action: ${anomaly.recommended_action}`;

  const result = await query(
    `INSERT INTO alerts (
      alert_rule_id, anomaly_id, property_id, building_id, unit_id,
      severity, status, title, message
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    RETURNING *`,
    [
      rule.id,
      anomaly.id || null,
      anomaly.property_id,
      anomaly.building_id,
      anomaly.unit_id,
      anomaly.severity,
      'active',
      title,
      message,
    ]
  );

  return result.rows[0];
}

function getSeverityLabel(severity: AnomalySeverity): string {
  const labels: Record<AnomalySeverity, string> = {
    [AnomalySeverity.LOW]: '[LOW]',
    [AnomalySeverity.MEDIUM]: '[MEDIUM]',
    [AnomalySeverity.HIGH]: '[HIGH]',
    [AnomalySeverity.CRITICAL]: '[CRITICAL]',
  };
  return labels[severity] || '[ALERT]';
}

async function dispatchNotifications(alert: any, channels: AlertChannel[]): Promise<void> {
  const channelsSent: AlertChannel[] = [];

  for (const channel of channels) {
    try {
      switch (channel) {
        case AlertChannel.EMAIL:
          await sendEmailNotification(alert);
          channelsSent.push(AlertChannel.EMAIL);
          break;

        case AlertChannel.PUSH:
          await sendWebPushNotification(alert);
          channelsSent.push(AlertChannel.PUSH);
          break;

        case AlertChannel.WEBHOOK:
          await sendWebhookNotification(alert);
          channelsSent.push(AlertChannel.WEBHOOK);
          break;

        case AlertChannel.HOME_ASSISTANT:
          await sendHomeAssistantNotification(alert);
          channelsSent.push(AlertChannel.HOME_ASSISTANT);
          break;

        case AlertChannel.SMS:
          // Not in scope per docs/PROPOSAL.md - Twilio SMS is a priced
          // optional add-on (~$300/yr), not part of the base build.
          logger.info('SMS alerts are an optional add-on, not configured', { alertId: alert.id });
          break;

        default:
          logger.warn('Unsupported alert channel', { channel });
      }
    } catch (error) {
      logger.error('Failed to send notification', { channel, error });
    }
  }

  logger.info('Alert created', { alertId: alert.id, title: alert.title, severity: alert.severity });

  await query(
    'UPDATE alerts SET channels_sent = $1 WHERE id = $2',
    [channelsSent, alert.id]
  );
}

async function sendEmailNotification(alert: any): Promise<void> {
  const transport = getMailTransport();
  if (!transport) {
    logger.debug('SMTP_HOST not configured, skipping email notification');
    return;
  }

  const recipients = await getAlertRecipients(alert.property_id);
  if (recipients.length === 0) {
    logger.warn('No email recipients found for property', { propertyId: alert.property_id });
    return;
  }

  await transport.sendMail({
    from: process.env.SMTP_FROM || 'alerts@energy-dashboard.local',
    to: recipients,
    subject: alert.title,
    text: alert.message,
    html: `<h2>${alert.title}</h2><p>${alert.message.replace(/\n/g, '<br>')}</p><p><strong>Severity:</strong> ${alert.severity}</p>`,
  });

  logger.info('Email notification sent', { alertId: alert.id, recipients: recipients.length });
}

async function getAlertRecipients(propertyId: string): Promise<string[]> {
  const result = await query(
    `SELECT DISTINCT email
     FROM users
     WHERE $1 = ANY(properties_access)
       AND email IS NOT NULL
       AND role IN ('admin', 'manager')`,
    [propertyId]
  );

  return result.rows.map((r: any) => r.email);
}

async function sendWebPushNotification(alert: any): Promise<void> {
  if (!ensureWebPushConfigured()) {
    logger.debug('VAPID keys not configured, skipping web push notification');
    return;
  }

  const subscriptionsResult = await query(
    `SELECT endpoint, p256dh_key, auth_key FROM push_subscriptions WHERE property_id = $1`,
    [alert.property_id]
  );

  if (subscriptionsResult.rows.length === 0) {
    logger.debug('No push subscriptions registered for property', { propertyId: alert.property_id });
    return;
  }

  const payload = JSON.stringify({ title: alert.title, body: alert.message, severity: alert.severity });

  await Promise.all(subscriptionsResult.rows.map(async (sub: any) => {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh_key, auth: sub.auth_key } },
        payload
      );
    } catch (error) {
      logger.error('Failed to send web push notification', { endpoint: sub.endpoint, error });
    }
  }));

  logger.info('Web push notifications sent', { alertId: alert.id, subscribers: subscriptionsResult.rows.length });
}

async function sendWebhookNotification(alert: any): Promise<void> {
  const webhookUrl = process.env.ALERT_WEBHOOK_URL;
  if (!webhookUrl) {
    logger.debug('ALERT_WEBHOOK_URL not configured, skipping webhook notification');
    return;
  }

  await axios.post(webhookUrl, {
    id: alert.id,
    title: alert.title,
    message: alert.message,
    severity: alert.severity,
    property_id: alert.property_id,
    created_at: alert.created_at,
  }, { timeout: 5000 });

  logger.info('Webhook notification sent', { alertId: alert.id, webhookUrl });
}

async function sendHomeAssistantNotification(alert: any): Promise<void> {
  const haUrl = process.env.HOME_ASSISTANT_URL;
  const haToken = process.env.HOME_ASSISTANT_TOKEN;

  if (!haUrl || !haToken) {
    logger.debug('Home Assistant not configured, skipping notification');
    return;
  }

  await axios.post(
    `${haUrl}/api/services/persistent_notification/create`,
    { title: alert.title, message: alert.message },
    { headers: { Authorization: `Bearer ${haToken}` }, timeout: 5000 }
  );

  logger.info('Home Assistant notification sent', { alertId: alert.id });
}
