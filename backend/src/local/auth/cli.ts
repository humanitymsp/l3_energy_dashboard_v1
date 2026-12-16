// Account provisioning from the command line.
//
// Two reasons this exists rather than being UI-only:
//
//  1. RECOVERY. If every admin account is locked out or lost, the UI cannot
//     help - there is no self-service reset by design (the platform may run
//     with no outbound internet). This is the way back in.
//  2. EXCEPTIONS. A deliberate deviation from the password policy should be an
//     explicit, visible act on the server console, not a setting that quietly
//     weakens the policy for every future user.
//
// Usage:
//   npm run user:create -- --id sabinadmin --password 'secret' --role admin
//   npm run user:create -- --id ops@d-7.cc --password 'secret' --role manager \
//                          --first Ops --last Team
//
//   --force-weak-password   bypass the policy for THIS account only
//   --update                overwrite the password if the account exists
import bcrypt from 'bcryptjs';
import { query } from '../../shared/database';
import { assertIdentifierValid, assertPasswordAcceptable, ROLES, Role } from './users';
import { record as audit } from '../admin/audit';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index > -1 ? process.argv[index + 1] : undefined;
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

async function main(): Promise<void> {
  const identifier = (arg('id') || arg('email') || '').trim().toLowerCase();
  const password = arg('password') || '';
  const role = (arg('role') || 'admin') as Role;
  const firstName = arg('first');
  const lastName = arg('last');
  const force = flag('force-weak-password');
  const update = flag('update');

  if (!identifier || !password) {
    console.error(
      '\nUsage: npm run user:create -- --id <email|username> --password <password> [--role admin|manager|viewer]\n' +
        '       [--first <name>] [--last <name>] [--force-weak-password] [--update]\n'
    );
    process.exit(1);
  }

  assertIdentifierValid(identifier);

  if (!ROLES.includes(role)) {
    console.error(`\nRole must be one of: ${ROLES.join(', ')}\n`);
    process.exit(1);
  }

  if (force) {
    // Loud, and recorded. An exception nobody can see is indistinguishable
    // from a mistake six months later.
    console.warn(
      '\n  !! --force-weak-password: the password policy is being BYPASSED for this\n' +
        '     account only. The global policy is unchanged for everyone else.\n'
    );
  } else {
    assertPasswordAcceptable(password);
  }

  const existing = await query('SELECT id, role FROM users WHERE LOWER(email) = $1', [identifier]);
  if (existing.rows.length > 0 && !update) {
    console.error(
      `\n'${identifier}' already exists. Pass --update to overwrite its password and role.\n`
    );
    process.exit(1);
  }

  const hash = await bcrypt.hash(password, parseInt(process.env.AUTH_BCRYPT_ROUNDS || '12'));

  const result = await query(
    `INSERT INTO users (email, first_name, last_name, role, status, password_hash,
                        must_change_password, created_by)
     VALUES ($1, $2, $3, $4, 'active', $5, false, 'cli')
     ON CONFLICT (email) DO UPDATE
       SET password_hash = EXCLUDED.password_hash,
           role = EXCLUDED.role,
           status = 'active',
           must_change_password = false,
           failed_login_count = 0,
           locked_until = NULL,
           first_name = COALESCE(EXCLUDED.first_name, users.first_name),
           last_name = COALESCE(EXCLUDED.last_name, users.last_name)
     RETURNING id, email, role, status`,
    [identifier, firstName || null, lastName || null, role, hash]
  );

  const user = result.rows[0];

  // Any existing sessions belong to the old credentials.
  await query('UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [
    user.id,
  ]);

  await audit({
    actor: 'cli',
    action: existing.rows.length > 0 ? 'user.updated' : 'user.created',
    target: user.email,
    detail: { role: user.role, via: 'cli', policy_bypassed: force },
  });

  console.log(
    `\n  ${existing.rows.length > 0 ? 'Updated' : 'Created'}: ${user.email}  role=${user.role}  status=${user.status}\n`
  );

  if (role === 'admin') {
    console.log('  This account has full access: all properties, all data, platform settings,');
    console.log('  certificates, service control and user management.\n');
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(`\n  Error: ${error instanceof Error ? error.message : error}\n`);
    process.exit(1);
  });
