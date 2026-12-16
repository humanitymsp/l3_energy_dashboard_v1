// User accounts: creation, invitation, roles and property scoping.
//
// Design notes:
//   * Passwords are bcrypt-hashed with a per-hash salt. bcryptjs (pure JS) is
//     used rather than native bcrypt so the Docker image needs no build tools.
//   * Tokens (session, invite) are random 32-byte values; only their SHA-256
//     is stored. A stolen database backup must not yield usable credentials.
//   * Login failures are counted and the account locks temporarily. Without
//     this, a shared-nothing on-prem box is trivially brute-forceable.
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import bcrypt from 'bcryptjs';
import { Logger } from '@aws-lambda-powertools/logger';
import { query } from '../../shared/database';

const logger = new Logger({ serviceName: 'auth-users' });

export type Role = 'admin' | 'manager' | 'viewer';
export const ROLES: Role[] = ['admin', 'manager', 'viewer'];

export const ROLE_DESCRIPTION: Record<Role, string> = {
  admin: 'Full access, including users, platform settings and certificates',
  manager: 'Day-to-day operations on permitted properties; can vend and acknowledge alerts',
  viewer: 'Read only',
};

const BCRYPT_ROUNDS = parseInt(process.env.AUTH_BCRYPT_ROUNDS || '12');
const MAX_FAILED_LOGINS = parseInt(process.env.AUTH_MAX_FAILED_LOGINS || '8');
const LOCKOUT_MINUTES = parseInt(process.env.AUTH_LOCKOUT_MINUTES || '15');
const MIN_PASSWORD_LENGTH = parseInt(process.env.AUTH_MIN_PASSWORD_LENGTH || '12');

export class AuthError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly statusCode = 400
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

export interface User {
  id: string;
  email: string;
  first_name?: string;
  last_name?: string;
  role: Role;
  status: 'active' | 'suspended' | 'invited';
  properties_access?: string[];
  must_change_password: boolean;
  last_login_at?: Date;
  created_at: Date;
}

export function newToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token) };
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Password policy, both rules configurable.
 *
 *   AUTH_MIN_PASSWORD_LENGTH  (default 12)
 *   AUTH_BLOCK_COMMON_WORDS   (default true)
 *
 * They are knobs rather than constants so a deployment can be relaxed for
 * commissioning and tightened again for production without a code change.
 * Length is the rule that actually matters; character-class requirements
 * mostly push people toward predictable substitutions.
 */
export function assertPasswordAcceptable(password: string): void {
  if (!password || password.length < MIN_PASSWORD_LENGTH) {
    throw new AuthError(
      `Password must be at least ${MIN_PASSWORD_LENGTH} characters`,
      'WEAK_PASSWORD'
    );
  }
  if (password.length > 200) {
    throw new AuthError('Password is too long', 'WEAK_PASSWORD');
  }

  if (process.env.AUTH_BLOCK_COMMON_WORDS !== 'false') {
    const common = ['password', 'sabin', 'laundry', '123456', 'qwerty', 'admin'];
    const lowered = password.toLowerCase();
    if (common.some((word) => lowered.includes(word))) {
      throw new AuthError('Password contains an easily guessed word', 'WEAK_PASSWORD');
    }
  }
}

/**
 * Login identifiers may be an email address or a plain username.
 *
 * A self-hosted deployment often wants a short operational account
 * ("sabinadmin") rather than a mailbox. Accounts without an email cannot
 * receive invitations or password-reset mail, which is the trade-off.
 */
export function assertIdentifierValid(identifier: string): void {
  const value = identifier.trim();
  const isEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);
  const isUsername = /^[a-z0-9][a-z0-9._-]{2,63}$/i.test(value);

  if (!isEmail && !isUsername) {
    throw new AuthError(
      'Provide a valid email address, or a username of 3-64 characters (letters, digits, dot, dash, underscore)',
      'INVALID_EMAIL'
    );
  }
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

function publicUser(row: any): User {
  return {
    id: row.id,
    email: row.email,
    first_name: row.first_name,
    last_name: row.last_name,
    role: row.role,
    status: row.status,
    properties_access: row.properties_access || undefined,
    must_change_password: row.must_change_password,
    last_login_at: row.last_login_at,
    created_at: row.created_at,
  };
}

/** True when no account exists yet - drives the first-run setup screen. */
export async function needsBootstrap(): Promise<boolean> {
  const result = await query('SELECT COUNT(*)::int AS count FROM users WHERE password_hash IS NOT NULL');
  return result.rows[0].count === 0;
}

/**
 * Create the first administrator. Only possible while no account exists, so
 * the endpoint cannot be used to add a second admin later.
 */
export async function bootstrapAdmin(params: {
  email: string;
  password: string;
  firstName?: string;
  lastName?: string;
}): Promise<User> {
  if (!(await needsBootstrap())) {
    throw new AuthError('Setup has already been completed', 'ALREADY_BOOTSTRAPPED', 409);
  }
  assertPasswordAcceptable(params.password);

  const email = params.email.trim().toLowerCase();
  assertIdentifierValid(email);

  const result = await query(
    `INSERT INTO users (email, first_name, last_name, role, status, password_hash, created_by)
     VALUES ($1, $2, $3, 'admin', 'active', $4, 'setup')
     ON CONFLICT (email) DO UPDATE
       SET password_hash = EXCLUDED.password_hash, role = 'admin', status = 'active'
     RETURNING *`,
    [email, params.firstName || null, params.lastName || null, await hashPassword(params.password)]
  );

  logger.warn('Initial administrator created', { email });
  return publicUser(result.rows[0]);
}

export async function findByEmail(email: string): Promise<any | null> {
  const result = await query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [email.trim()]);
  return result.rows[0] || null;
}

export async function findById(id: string): Promise<User | null> {
  const result = await query('SELECT * FROM users WHERE id = $1', [id]);
  return result.rows[0] ? publicUser(result.rows[0]) : null;
}

export interface VerifyResult {
  user: User;
  mustChangePassword: boolean;
}

/**
 * Verify credentials.
 *
 * Returns the same error for "unknown email" and "wrong password" so the
 * response cannot be used to enumerate who has an account.
 */
export async function verifyCredentials(email: string, password: string): Promise<VerifyResult> {
  const row = await findByEmail(email);
  const genericFailure = new AuthError('Email or password is incorrect', 'INVALID_CREDENTIALS', 401);

  if (!row || !row.password_hash) {
    // Spend comparable time even when the account does not exist, so response
    // timing does not reveal which emails are registered.
    await bcrypt.compare(password, '$2a$12$0000000000000000000000000000000000000000000000000000');
    throw genericFailure;
  }

  if (row.locked_until && new Date(row.locked_until) > new Date()) {
    throw new AuthError(
      `Account is locked until ${new Date(row.locked_until).toLocaleTimeString()}`,
      'LOCKED',
      429
    );
  }

  if (row.status === 'suspended') {
    throw new AuthError('This account has been suspended', 'SUSPENDED', 403);
  }

  const ok = await bcrypt.compare(password, row.password_hash);
  if (!ok) {
    const failures = (row.failed_login_count || 0) + 1;
    const lock = failures >= MAX_FAILED_LOGINS;
    await query(
      `UPDATE users SET failed_login_count = $2, locked_until = $3 WHERE id = $1`,
      [row.id, failures, lock ? new Date(Date.now() + LOCKOUT_MINUTES * 60000) : null]
    );
    if (lock) {
      logger.warn('Account locked after repeated failures', { email: row.email, failures });
    }
    throw genericFailure;
  }

  await query(
    `UPDATE users SET failed_login_count = 0, locked_until = NULL, last_login_at = NOW() WHERE id = $1`,
    [row.id]
  );

  return { user: publicUser(row), mustChangePassword: !!row.must_change_password };
}

export async function changePassword(
  userId: string,
  currentPassword: string | null,
  newPassword: string,
  options: { requireCurrent?: boolean } = {}
): Promise<void> {
  assertPasswordAcceptable(newPassword);

  const result = await query('SELECT * FROM users WHERE id = $1', [userId]);
  const row = result.rows[0];
  if (!row) {
    throw new AuthError('User not found', 'NOT_FOUND', 404);
  }

  if (options.requireCurrent !== false) {
    const ok = currentPassword ? await bcrypt.compare(currentPassword, row.password_hash || '') : false;
    if (!ok) {
      throw new AuthError('Current password is incorrect', 'INVALID_CREDENTIALS', 401);
    }
  }

  await query(
    `UPDATE users SET password_hash = $2, must_change_password = false,
                      failed_login_count = 0, locked_until = NULL
     WHERE id = $1`,
    [userId, await hashPassword(newPassword)]
  );

  // Every other session for this user is invalidated: a password change is
  // the usual response to a suspected compromise, and leaving old sessions
  // alive would defeat the point.
  await query('UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [
    userId,
  ]);

  logger.info('Password changed', { userId });
}

export async function listUsers(): Promise<User[]> {
  const result = await query(
    `SELECT * FROM users WHERE password_hash IS NOT NULL OR status = 'invited'
     ORDER BY role, LOWER(email)`
  );
  return result.rows.map(publicUser);
}

export interface InviteParams {
  email: string;
  role: Role;
  firstName?: string;
  lastName?: string;
  propertiesAccess?: string[];
  invitedBy: string;
}

export interface InviteResult {
  id: string;
  email: string;
  role: Role;
  /** Returned ONCE. Never retrievable again. */
  token: string;
  expiresAt: Date;
}

export async function inviteUser(params: InviteParams): Promise<InviteResult> {
  const email = params.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new AuthError('A valid email address is required', 'INVALID_EMAIL');
  }
  if (!ROLES.includes(params.role)) {
    throw new AuthError(`Role must be one of: ${ROLES.join(', ')}`, 'INVALID_ROLE');
  }

  const existing = await findByEmail(email);
  if (existing?.password_hash) {
    throw new AuthError('An account with that email already exists', 'DUPLICATE_EMAIL', 409);
  }

  const days = parseInt(process.env.AUTH_INVITE_DAYS || '7');
  const expiresAt = new Date(Date.now() + days * 86400000);
  const { token, hash } = newToken();

  // Supersede any outstanding invite for the same address.
  await query(
    `UPDATE user_invites SET revoked_at = NOW()
     WHERE LOWER(email) = $1 AND accepted_at IS NULL AND revoked_at IS NULL`,
    [email]
  );

  const result = await query(
    `INSERT INTO user_invites (email, token_hash, role, properties_access, first_name,
                               last_name, invited_by, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     RETURNING id, email, role, expires_at`,
    [
      email,
      hash,
      params.role,
      params.propertiesAccess && params.propertiesAccess.length ? params.propertiesAccess : null,
      params.firstName || null,
      params.lastName || null,
      params.invitedBy,
      expiresAt,
    ]
  );

  logger.info('User invited', { email, role: params.role, invitedBy: params.invitedBy });

  return {
    id: result.rows[0].id,
    email: result.rows[0].email,
    role: result.rows[0].role,
    token,
    expiresAt: result.rows[0].expires_at,
  };
}

export async function listInvites(): Promise<any[]> {
  const result = await query(
    `SELECT id, email, role, first_name, last_name, invited_by, expires_at,
            accepted_at, revoked_at, created_at,
            (accepted_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()) AS pending
     FROM user_invites
     ORDER BY created_at DESC
     LIMIT 100`
  );
  return result.rows;
}

export async function revokeInvite(id: string): Promise<void> {
  await query('UPDATE user_invites SET revoked_at = NOW() WHERE id = $1 AND accepted_at IS NULL', [id]);
}

/** Look up an invite by its raw token, for the acceptance screen. */
export async function peekInvite(token: string): Promise<{ email: string; role: Role } | null> {
  const result = await query(
    `SELECT email, role FROM user_invites
     WHERE token_hash = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()`,
    [hashToken(token)]
  );
  return result.rows[0] || null;
}

export async function acceptInvite(params: {
  token: string;
  password: string;
  firstName?: string;
  lastName?: string;
}): Promise<User> {
  assertPasswordAcceptable(params.password);

  const invites = await query(
    `SELECT * FROM user_invites
     WHERE token_hash = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()`,
    [hashToken(params.token)]
  );

  const invite = invites.rows[0];
  if (!invite) {
    throw new AuthError('This invitation is invalid, expired or already used', 'INVALID_INVITE', 400);
  }

  const result = await query(
    `INSERT INTO users (email, first_name, last_name, role, status, password_hash,
                        properties_access, created_by)
     VALUES ($1,$2,$3,$4,'active',$5,$6,$7)
     ON CONFLICT (email) DO UPDATE
       SET password_hash = EXCLUDED.password_hash,
           role = EXCLUDED.role,
           status = 'active',
           properties_access = EXCLUDED.properties_access
     RETURNING *`,
    [
      invite.email,
      params.firstName || invite.first_name,
      params.lastName || invite.last_name,
      invite.role,
      await hashPassword(params.password),
      invite.properties_access,
      invite.invited_by,
    ]
  );

  await query('UPDATE user_invites SET accepted_at = NOW() WHERE id = $1', [invite.id]);
  logger.info('Invitation accepted', { email: invite.email, role: invite.role });

  return publicUser(result.rows[0]);
}

export async function updateUser(
  id: string,
  updates: { role?: Role; status?: string; firstName?: string; lastName?: string; propertiesAccess?: string[] },
  actingUserId: string
): Promise<User> {
  if (updates.role && !ROLES.includes(updates.role)) {
    throw new AuthError(`Role must be one of: ${ROLES.join(', ')}`, 'INVALID_ROLE');
  }

  // Guard against an administrator removing the last route back in.
  if ((updates.role && updates.role !== 'admin') || updates.status === 'suspended') {
    const admins = await query(
      `SELECT COUNT(*)::int AS count FROM users
       WHERE role = 'admin' AND status = 'active' AND password_hash IS NOT NULL AND id <> $1`,
      [id]
    );
    if (admins.rows[0].count === 0) {
      throw new AuthError(
        'This is the last active administrator. Promote another admin first.',
        'LAST_ADMIN',
        409
      );
    }
  }

  if (id === actingUserId && updates.status === 'suspended') {
    throw new AuthError('You cannot suspend your own account', 'SELF_SUSPEND', 409);
  }

  const result = await query(
    `UPDATE users SET
       role = COALESCE($2, role),
       status = COALESCE($3, status),
       first_name = COALESCE($4, first_name),
       last_name = COALESCE($5, last_name),
       properties_access = COALESCE($6, properties_access)
     WHERE id = $1
     RETURNING *`,
    [
      id,
      updates.role || null,
      updates.status || null,
      updates.firstName ?? null,
      updates.lastName ?? null,
      updates.propertiesAccess && updates.propertiesAccess.length ? updates.propertiesAccess : null,
    ]
  );

  if (!result.rows[0]) {
    throw new AuthError('User not found', 'NOT_FOUND', 404);
  }

  // A suspended user must lose access immediately, not at session expiry.
  if (updates.status === 'suspended') {
    await query('UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [
      id,
    ]);
  }

  return publicUser(result.rows[0]);
}

/** Admin-initiated reset: returns a temporary password shown once. */
export async function resetPassword(id: string): Promise<string> {
  const temporary = `${randomBytes(9).toString('base64url')}-${randomBytes(3).toString('hex')}`;

  const result = await query(
    `UPDATE users SET password_hash = $2, must_change_password = true,
                      failed_login_count = 0, locked_until = NULL
     WHERE id = $1 RETURNING email`,
    [id, await hashPassword(temporary)]
  );

  if (!result.rows[0]) {
    throw new AuthError('User not found', 'NOT_FOUND', 404);
  }

  await query('UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [
    id,
  ]);

  logger.warn('Password reset by administrator', { userId: id, email: result.rows[0].email });
  return temporary;
}

export async function deleteUser(id: string, actingUserId: string): Promise<void> {
  if (id === actingUserId) {
    throw new AuthError('You cannot delete your own account', 'SELF_DELETE', 409);
  }

  const admins = await query(
    `SELECT COUNT(*)::int AS count FROM users
     WHERE role = 'admin' AND status = 'active' AND password_hash IS NOT NULL AND id <> $1`,
    [id]
  );
  if (admins.rows[0].count === 0) {
    throw new AuthError('This is the last active administrator', 'LAST_ADMIN', 409);
  }

  await query('DELETE FROM users WHERE id = $1', [id]);
}

/** Constant-time compare for anywhere a secret is checked outside bcrypt. */
export function safeEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a);
  const bufferB = Buffer.from(b);
  return bufferA.length === bufferB.length && timingSafeEqual(bufferA, bufferB);
}
