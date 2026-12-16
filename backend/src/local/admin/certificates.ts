// TLS certificate management for the admin console.
//
// The whole point of validating here rather than letting nginx discover the
// problem: a mismatched certificate and key, or a truncated paste, takes the
// site offline including the resident payment page. nginx fails to start and
// the operator is left with a dead site and a cryptic log line.
//
// So an upload is only written to disk once we have verified:
//   * both PEMs parse
//   * the private key actually belongs to the certificate
//   * the certificate is not already expired
//   * any provided chain parses
//
// The previous pair is kept as .bak so a bad swap can be rolled back.
import { X509Certificate, createPrivateKey } from 'crypto';
import { existsSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, statSync } from 'fs';
import { join } from 'path';
import { Logger } from '@aws-lambda-powertools/logger';

const logger = new Logger({ serviceName: 'admin-certificates' });

/** Where nginx reads its certificate from (bind-mounted into the container). */
const CERT_DIR = process.env.CERT_DIR || '/app/certs';

export class CertificateError extends Error {}

export interface CertificateInfo {
  name: string;
  present: boolean;
  subject?: string;
  issuer?: string;
  /** True when issuer === subject, i.e. a browser will not trust it. */
  selfSigned?: boolean;
  validFrom?: string;
  validTo?: string;
  daysRemaining?: number;
  expired?: boolean;
  expiringSoon?: boolean;
  subjectAltNames?: string;
  fingerprint?: string;
  keyPresent?: boolean;
  updatedAt?: string;
  /** Operator-facing warnings, worst first. */
  warnings: string[];
}

function certPath(name: string): string {
  return join(CERT_DIR, `${name}.crt`);
}

function keyPath(name: string): string {
  return join(CERT_DIR, `${name}.key`);
}

function parse(pem: string): X509Certificate {
  try {
    return new X509Certificate(pem);
  } catch (error) {
    throw new CertificateError(
      `Certificate could not be parsed. Expected a PEM block beginning ` +
        `"-----BEGIN CERTIFICATE-----". (${error instanceof Error ? error.message : error})`
    );
  }
}

/** Inspect a certificate on disk. `name` is 'web' or 'server' (the broker). */
export function inspectCertificate(name: string): CertificateInfo {
  const info: CertificateInfo = { name, present: false, warnings: [] };
  const path = certPath(name);

  if (!existsSync(path)) {
    info.warnings.push('No certificate installed.');
    return info;
  }

  try {
    const cert = parse(readFileSync(path, 'utf8'));
    const validTo = new Date(cert.validTo);
    const daysRemaining = Math.floor((validTo.getTime() - Date.now()) / 86400000);

    info.present = true;
    info.subject = cert.subject?.replace(/\n/g, ', ');
    info.issuer = cert.issuer?.replace(/\n/g, ', ');
    info.selfSigned = cert.subject === cert.issuer;
    info.validFrom = new Date(cert.validFrom).toISOString();
    info.validTo = validTo.toISOString();
    info.daysRemaining = daysRemaining;
    info.expired = daysRemaining < 0;
    info.expiringSoon = daysRemaining >= 0 && daysRemaining <= 30;
    info.subjectAltNames = cert.subjectAltName;
    info.fingerprint = cert.fingerprint256;
    info.keyPresent = existsSync(keyPath(name));
    info.updatedAt = statSync(path).mtime.toISOString();

    if (info.expired) {
      info.warnings.push(
        `EXPIRED ${Math.abs(daysRemaining)} days ago. Browsers will refuse this site.`
      );
    } else if (info.expiringSoon) {
      info.warnings.push(`Expires in ${daysRemaining} days - renew now.`);
    }

    if (info.selfSigned) {
      info.warnings.push(
        'Self-signed. Fine for staff, but residents will see a full-page security ' +
          'warning on the payment page and most will not continue.'
      );
    }

    if (!info.keyPresent) {
      info.warnings.push('Private key is missing - nginx will not start with TLS enabled.');
    }
  } catch (error) {
    info.warnings.push(error instanceof Error ? error.message : String(error));
  }

  return info;
}

export function listCertificates(): CertificateInfo[] {
  return [inspectCertificate('web'), inspectCertificate('server')];
}

export interface InstallCertificateParams {
  /** 'web' for the dashboard/QR page, 'server' for the MQTT broker. */
  name: string;
  certificatePem: string;
  privateKeyPem: string;
  /** Optional intermediate chain, appended after the leaf. */
  chainPem?: string;
  actor: string;
}

export interface InstallResult {
  info: CertificateInfo;
  backedUp: boolean;
  restartRequired: string[];
}

/**
 * Validate and install a certificate/key pair.
 *
 * Nothing is written until every check passes, so a failed upload leaves the
 * running configuration untouched.
 */
export function installCertificate(params: InstallCertificateParams): InstallResult {
  const { name, actor } = params;

  if (!['web', 'server'].includes(name)) {
    throw new CertificateError(`Unknown certificate '${name}'. Expected 'web' or 'server'.`);
  }

  const certificatePem = params.certificatePem?.trim();
  const privateKeyPem = params.privateKeyPem?.trim();

  if (!certificatePem || !privateKeyPem) {
    throw new CertificateError('Both a certificate and a private key are required.');
  }

  // 1. Certificate parses.
  const cert = parse(certificatePem);

  // 2. Private key parses. Encrypted keys are rejected rather than silently
  //    failing later - nginx cannot prompt for a passphrase at boot.
  let privateKey;
  try {
    privateKey = createPrivateKey(privateKeyPem);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CertificateError(
      /bad decrypt|passphrase/i.test(message)
        ? 'The private key is passphrase-protected. Remove the passphrase first: ' +
          'openssl rsa -in key.pem -out key-nopass.pem'
        : `Private key could not be parsed: ${message}`
    );
  }

  // 3. The key must actually belong to this certificate. This is the check
  //    that prevents the classic "pasted last year's key" outage.
  if (!cert.checkPrivateKey(privateKey)) {
    throw new CertificateError(
      'This private key does not match the certificate. Check you pasted the matching pair.'
    );
  }

  // 4. Refuse an already-expired certificate.
  const validTo = new Date(cert.validTo);
  if (validTo.getTime() < Date.now()) {
    throw new CertificateError(
      `This certificate expired on ${validTo.toISOString().slice(0, 10)}. Obtain a current one.`
    );
  }

  // 5. Chain, if supplied, must parse too.
  let bundle = certificatePem;
  if (params.chainPem?.trim()) {
    const chain = params.chainPem.trim();
    parse(chain); // throws if the first block is malformed
    bundle = `${certificatePem}\n${chain}\n`;
  }

  if (!existsSync(CERT_DIR)) {
    mkdirSync(CERT_DIR, { recursive: true });
  }

  // Keep the outgoing pair so a bad swap can be undone.
  let backedUp = false;
  if (existsSync(certPath(name))) {
    copyFileSync(certPath(name), `${certPath(name)}.bak`);
    if (existsSync(keyPath(name))) {
      copyFileSync(keyPath(name), `${keyPath(name)}.bak`);
    }
    backedUp = true;
  }

  try {
    writeFileSync(certPath(name), bundle, { mode: 0o644 });
    writeFileSync(keyPath(name), `${privateKeyPem}\n`, { mode: 0o640 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CertificateError(
      `Could not write to ${CERT_DIR}: ${message}. The certificate directory must be ` +
        `mounted writable for uploads (it is read-only by default).`
    );
  }

  logger.warn('Certificate installed', {
    name,
    actor,
    subject: cert.subject,
    validTo: cert.validTo,
  });

  return {
    info: inspectCertificate(name),
    backedUp,
    // nginx and mosquitto read certificates at start; neither reloads on its own.
    restartRequired: name === 'web' ? ['frontend'] : ['mqtt', 'backend'],
  };
}

/** Restore the previous pair after a bad upload. */
export function rollbackCertificate(name: string, actor: string): CertificateInfo {
  const backup = `${certPath(name)}.bak`;
  if (!existsSync(backup)) {
    throw new CertificateError('No previous certificate to roll back to.');
  }

  copyFileSync(backup, certPath(name));
  if (existsSync(`${keyPath(name)}.bak`)) {
    copyFileSync(`${keyPath(name)}.bak`, keyPath(name));
  }

  logger.warn('Certificate rolled back', { name, actor });
  return inspectCertificate(name);
}

/**
 * Preview an uploaded certificate without installing it, so an operator can
 * confirm the hostname and expiry before committing.
 */
export function previewCertificate(certificatePem: string): CertificateInfo {
  const cert = parse(certificatePem.trim());
  const validTo = new Date(cert.validTo);
  const daysRemaining = Math.floor((validTo.getTime() - Date.now()) / 86400000);

  const warnings: string[] = [];
  if (daysRemaining < 0) warnings.push(`Expired ${Math.abs(daysRemaining)} days ago.`);
  else if (daysRemaining <= 30) warnings.push(`Expires in ${daysRemaining} days.`);
  if (cert.subject === cert.issuer) {
    warnings.push('Self-signed - residents will see a browser security warning.');
  }

  return {
    name: 'preview',
    present: true,
    subject: cert.subject?.replace(/\n/g, ', '),
    issuer: cert.issuer?.replace(/\n/g, ', '),
    selfSigned: cert.subject === cert.issuer,
    validFrom: new Date(cert.validFrom).toISOString(),
    validTo: validTo.toISOString(),
    daysRemaining,
    expired: daysRemaining < 0,
    expiringSoon: daysRemaining >= 0 && daysRemaining <= 30,
    subjectAltNames: cert.subjectAltName,
    fingerprint: cert.fingerprint256,
    warnings,
  };
}
