// Outbound mail for account lifecycle messages (invitations, password resets).
//
// Deliberately plain SMTP via nodemailer rather than the SES SDK:
//   * the same code then works with SES, Google Workspace, O365 or a local
//     Postfix relay - the proposal's on-prem profile may use any of them
//   * no AWS SDK or IAM role is required on an on-prem box
//
// For Amazon SES the host is email-smtp.<region>.amazonaws.com on port 587
// with STARTTLS. Note that SES SMTP credentials are NOT your AWS access key
// and secret - they are generated separately in the SES console ("Create SMTP
// credentials"), and the SMTP password is a derived value, not the secret key.
import nodemailer, { Transporter } from 'nodemailer';
import { Logger } from '@aws-lambda-powertools/logger';

const logger = new Logger({ serviceName: 'auth-mail' });

let transport: Transporter | null = null;
let cachedSignature = '';

/** Rebuilt when any SMTP setting changes, so the admin console takes effect live. */
function signature(): string {
  return [
    process.env.SMTP_HOST,
    process.env.SMTP_PORT,
    process.env.SMTP_USER,
    process.env.SMTP_PASSWORD,
    process.env.SMTP_SECURE,
  ].join('|');
}

export function mailConfigured(): boolean {
  return !!process.env.SMTP_HOST;
}

function getTransport(): Transporter | null {
  if (!mailConfigured()) {
    return null;
  }

  if (transport && cachedSignature === signature()) {
    return transport;
  }

  const port = parseInt(process.env.SMTP_PORT || '587');
  transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    // 465 is implicit TLS; 587 and 25 start plaintext and upgrade via STARTTLS.
    secure: process.env.SMTP_SECURE === 'true' || port === 465,
    requireTLS: port === 587,
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD }
      : undefined,
    connectionTimeout: 15000,
    greetingTimeout: 10000,
  });
  cachedSignature = signature();

  logger.info('Mail transport configured', {
    host: process.env.SMTP_HOST,
    port,
    authenticated: !!process.env.SMTP_USER,
  });

  return transport;
}

function fromAddress(): string {
  return process.env.SMTP_FROM || 'no-reply@d-7.cc';
}

/** Base URL users click through to. Must be reachable from their device. */
function appBaseUrl(): string {
  return (process.env.APP_BASE_URL || process.env.LAUNDRY_QR_BASE_URL || 'http://localhost:3000').replace(
    /\/+$/,
    ''
  );
}

export interface SendResult {
  sent: boolean;
  reason?: string;
  messageId?: string;
}

async function send(to: string, subject: string, text: string, html: string): Promise<SendResult> {
  const mailer = getTransport();
  if (!mailer) {
    // Not an error: a site with no relay configured falls back to the admin
    // copying the link out of the UI.
    return { sent: false, reason: 'SMTP_HOST is not configured' };
  }

  try {
    const info = await mailer.sendMail({ from: fromAddress(), to, subject, text, html });
    logger.info('Mail sent', { to, subject, messageId: info.messageId });
    return { sent: true, messageId: info.messageId };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.error('Mail send failed', { to, subject, reason });
    return { sent: false, reason };
  }
}

/** Minimal, text-first HTML. Mail clients mangle anything elaborate. */
function wrap(heading: string, body: string, action?: { label: string; url: string }): string {
  return `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f1f5f9;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;">
  <table role="presentation" cellpadding="0" cellspacing="0" style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:6px;border:1px solid #e2e8f0;">
    <tr><td style="background:#0c4a6e;color:#ffffff;padding:16px 24px;border-radius:6px 6px 0 0;">
      <div style="font-size:13px;font-weight:700;letter-spacing:.06em;">SABIN COMMUNITY DEVELOPMENT</div>
      <div style="font-size:11px;opacity:.85;">Smart Platform</div>
    </td></tr>
    <tr><td style="padding:24px;color:#0f172a;">
      <h1 style="margin:0 0 12px;font-size:17px;">${heading}</h1>
      <div style="font-size:14px;line-height:1.55;color:#334155;">${body}</div>
      ${
        action
          ? `<p style="margin:22px 0 8px;">
               <a href="${action.url}" style="display:inline-block;background:#0ea5e9;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:4px;font-size:14px;font-weight:600;">${action.label}</a>
             </p>
             <p style="font-size:11px;color:#94a3b8;word-break:break-all;margin:8px 0 0;">
               Or paste this into your browser:<br>${action.url}
             </p>`
          : ''
      }
    </td></tr>
    <tr><td style="padding:14px 24px;border-top:1px solid #e2e8f0;font-size:11px;color:#94a3b8;">
      Sent by the Sabin Smart Platform. If you were not expecting this, you can ignore it.
    </td></tr>
  </table>
</body></html>`;
}

export async function sendInvite(params: {
  to: string;
  token: string;
  role: string;
  invitedBy: string;
  firstName?: string;
  expiresAt: Date;
}): Promise<SendResult> {
  const url = `${appBaseUrl()}/accept-invite?token=${encodeURIComponent(params.token)}`;
  const greeting = params.firstName ? `Hello ${params.firstName},` : 'Hello,';
  const expires = params.expiresAt.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  const text = [
    greeting,
    '',
    `${params.invitedBy} has invited you to the Sabin Smart Platform with the "${params.role}" role.`,
    '',
    'Set your password here:',
    url,
    '',
    `This invitation expires on ${expires} and can only be used once.`,
  ].join('\n');

  return send(
    params.to,
    'Your Sabin Smart Platform account',
    text,
    wrap(
      'You have been invited',
      `${greeting}<br><br><strong>${params.invitedBy}</strong> has invited you to the Sabin Smart
       Platform with the <strong>${params.role}</strong> role.<br><br>
       This invitation expires on <strong>${expires}</strong> and can only be used once.`,
      { label: 'Set your password', url }
    )
  );
}

export async function sendPasswordReset(params: {
  to: string;
  temporaryPassword: string;
  resetBy: string;
}): Promise<SendResult> {
  const url = `${appBaseUrl()}/login`;

  const text = [
    'Hello,',
    '',
    `Your Sabin Smart Platform password was reset by ${params.resetBy}.`,
    '',
    `Temporary password: ${params.temporaryPassword}`,
    '',
    'You will be asked to choose a new password when you sign in:',
    url,
  ].join('\n');

  return send(
    params.to,
    'Your Sabin Smart Platform password was reset',
    text,
    wrap(
      'Password reset',
      `Your password was reset by <strong>${params.resetBy}</strong>.<br><br>
       Temporary password:<br>
       <code style="display:inline-block;margin-top:6px;padding:8px 12px;background:#f1f5f9;border-radius:4px;font-size:15px;font-weight:700;">${params.temporaryPassword}</code>
       <br><br>You will be asked to choose a new password when you sign in.`,
      { label: 'Sign in', url }
    )
  );
}

/** Verify the relay works, from the admin console. */
export async function sendTest(to: string, triggeredBy: string): Promise<SendResult> {
  return send(
    to,
    'Sabin Smart Platform — test message',
    `This is a test message sent by ${triggeredBy}.\n\nIf you received it, outbound mail is working.\n\nFrom: ${fromAddress()}\nRelay: ${process.env.SMTP_HOST}:${process.env.SMTP_PORT || 587}`,
    wrap(
      'Mail is working',
      `This test was sent by <strong>${triggeredBy}</strong>.<br><br>
       <span style="font-family:ui-monospace,monospace;font-size:12px;color:#64748b;">
         from ${fromAddress()}<br>via ${process.env.SMTP_HOST}:${process.env.SMTP_PORT || 587}
       </span>`
    )
  );
}

/** Check the relay accepts our credentials without sending anything. */
export async function verifyConnection(): Promise<{ ok: boolean; detail: string }> {
  const mailer = getTransport();
  if (!mailer) {
    return { ok: false, detail: 'SMTP_HOST is not configured' };
  }
  try {
    await mailer.verify();
    return { ok: true, detail: `Connected to ${process.env.SMTP_HOST}` };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}
