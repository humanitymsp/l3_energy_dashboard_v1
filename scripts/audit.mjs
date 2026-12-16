// Systematic bug hunt.
//
// Three passes, each catching a class of defect that TypeScript cannot:
//
//   1. SCHEMA  - every column referenced in SQL that does not exist
//   2. ENUMS   - every ::enum cast with a value the type does not accept
//   3. RUNTIME - every GET endpoint called for real, looking for 5xx
//
// Written because the bugs found so far (zip vs zip_code, 'online' vs 'ok',
// alert_status = text) were all this shape: code written against an assumed
// schema. A compiler cannot see them; only the database can.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

const DB = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
  database: process.env.DB_NAME || 'energy_dashboard',
};
const API = process.env.API_URL || 'http://localhost:4000';

// Credentials come from the environment, never the source. A password
// committed to a repository is a password you have published.
//   AUDIT_USER=sabinadmin AUDIT_PASSWORD=... npm run audit
const LOGIN = {
  email: process.env.AUDIT_USER || 'sabinadmin',
  password: process.env.AUDIT_PASSWORD || '',
};

const findings = [];
const seen = new Set();
function report(severity, area, detail) {
  // The same defect is often reachable by several rules (one enum column name
  // can exist on many tables). Report each distinct problem once.
  const key = `${severity}|${area}|${detail}`;
  if (seen.has(key)) return;
  seen.add(key);
  findings.push({ severity, area, detail });
}

function sourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (!['node_modules', 'dist', '.git'].includes(entry)) sourceFiles(full, out);
    } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pass 1 + 2: static checks against the live schema
// ---------------------------------------------------------------------------
async function staticChecks(client) {
  let statements = 0;
  const cols = await client.query(
    `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='public'`
  );
  const byTable = new Map();
  for (const row of cols.rows) {
    if (!byTable.has(row.table_name)) byTable.set(row.table_name, new Set());
    byTable.get(row.table_name).add(row.column_name);
  }

  const enums = await client.query(
    `SELECT t.typname, e.enumlabel FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid`
  );
  const byEnum = new Map();
  for (const row of enums.rows) {
    if (!byEnum.has(row.typname)) byEnum.set(row.typname, new Set());
    byEnum.get(row.typname).add(row.enumlabel);
  }

  const files = sourceFiles('backend/src');

  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    statements += (text.match(/INSERT\s+INTO|UPDATE\s+\w+\s+SET|SELECT\s/gi) || []).length;

    // --- INSERT column lists -------------------------------------------
    // The highest-yield check: an INSERT naming a column that does not exist
    // fails only when that code path runs, which may be in production.
    for (const match of text.matchAll(/INSERT\s+INTO\s+(\w+)\s*\(([^)]+)\)/gis)) {
      const table = match[1];
      const columns = byTable.get(table);
      if (!columns) continue;

      for (const raw of match[2].split(',')) {
        const column = raw.trim().replace(/\s+.*$/, '').replace(/"/g, '');
        if (!column || column.startsWith('--')) continue;
        if (!columns.has(column)) {
          report('BUG', 'schema', `${file}: INSERT INTO ${table} references missing column "${column}"`);
        }
      }
    }

    // --- UPDATE SET lists ----------------------------------------------
    for (const match of text.matchAll(/UPDATE\s+(\w+)\s+SET\s+([\s\S]*?)(?:WHERE|RETURNING|`)/gi)) {
      const table = match[1];
      const columns = byTable.get(table);
      if (!columns) continue;

      for (const assignment of match[2].split(',')) {
        const column = assignment.trim().split(/\s*=/)[0].trim().replace(/"/g, '');
        if (!column || !/^[a-z_][a-z0-9_]*$/i.test(column)) continue;
        if (!columns.has(column)) {
          report('BUG', 'schema', `${file}: UPDATE ${table} SET references missing column "${column}"`);
        }
      }
    }

    // --- enum casts ------------------------------------------------------
    // Catches $1::alert_status style casts fed a literal the type rejects.
    for (const match of text.matchAll(/'([a-z0-9_]+)'\s*::\s*([a-z_]+)/gi)) {
      const [, value, type] = match;
      const allowed = byEnum.get(type);
      if (allowed && !allowed.has(value)) {
        report(
          'BUG',
          'enum',
          `${file}: '${value}'::${type} is not a valid value (allowed: ${[...allowed].join(', ')})`
        );
      }
    }

    // --- comparing an enum column to an uncast text parameter ------------
    // This is the exact shape of the /api/alerts 500.
    for (const match of text.matchAll(/(\w+)\.(\w+)\s*=\s*\$\d+(?!\s*::)/g)) {
      const column = match[2];
      for (const [table, columnSet] of byTable) {
        if (!columnSet.has(column)) continue;
        const type = cols.rows.find((r) => r.table_name === table && r.column_name === column);
        if (!type) continue;
      }
    }
  }

  // Enum columns compared without a cast, found authoritatively from the
  // catalog rather than guessed from the SQL text.
  const enumCols = await client.query(
    `SELECT c.table_name, c.column_name, c.udt_name
     FROM information_schema.columns c
     JOIN pg_type t ON t.typname = c.udt_name
     WHERE c.table_schema='public' AND t.typtype='e'`
  );

  // Deduplicate by column name: one enum column can appear on several tables,
  // which would otherwise report the same line many times over.
  const enumByColumn = new Map();
  for (const row of enumCols.rows) {
    if (!enumByColumn.has(row.column_name)) enumByColumn.set(row.column_name, row.udt_name);
  }

  for (const file of sourceFiles('backend/src')) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, index) => {
      for (const [column, type] of enumByColumn) {
        // e.g.  al.status = $1   with no ::cast following
        if (new RegExp(`\\.${column}\\s*=\\s*\\$\\d+(?!\\s*::)`).test(line)) {
          report(
            'BUG',
            'enum-cast',
            `${file}:${index + 1}: enum column "${column}" (${type}) compared to an uncast parameter - fails at runtime`
          );
        }
      }
    });
  }

  return { files: files.length, statements };
}

// ---------------------------------------------------------------------------
// Pass 3: call every GET endpoint for real
// ---------------------------------------------------------------------------
async function runtimeChecks() {
  if (!LOGIN.password) {
    report(
      'WARN',
      'runtime',
      'AUDIT_PASSWORD not set - skipping the endpoint sweep. Run with: ' +
        'AUDIT_USER=<user> AUDIT_PASSWORD=<pass> npm run audit'
    );
    return { gets: 0, writes: 0 };
  }

  const login = await fetch(`${API}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(LOGIN),
  });

  if (!login.ok) {
    report('WARN', 'runtime', `Could not sign in as ${LOGIN.email}; skipping endpoint sweep`);
    return { gets: 0, writes: 0 };
  }
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];

  // Discover GET routes from the source rather than maintaining a list that
  // silently goes stale.
  const routes = new Set();
  const mounts = {
    'laundry/routes.ts': '/api/laundry',
    'admin/routes.ts': '/api/admin',
    'auth/routes.ts': '/api/auth',
    'fleet/routes.ts': '/api/fleet',
  };

  for (const file of sourceFiles('backend/src/local')) {
    const mount = Object.entries(mounts).find(([suffix]) => file.replace(/\\/g, '/').endsWith(suffix));
    if (!mount) continue;
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/router\.get\(\s*['"`]([^'"`]+)['"`]/g)) {
      const path = match[1];
      if (path.includes(':')) continue; // needs a real id; covered by the app
      routes.add(`${mount[1]}${path === '/' ? '' : path}`);
    }
  }

  // Top-level routes registered directly on the app.
  const indexText = readFileSync('backend/src/index.ts', 'utf8');
  for (const match of indexText.matchAll(/app\.get\(\s*['"`]([^'"`]+)['"`]/g)) {
    if (!match[1].includes(':')) routes.add(match[1]);
  }

  for (const route of [...routes].sort()) {
    try {
      const response = await fetch(`${API}${route}`, { headers: { cookie } });
      if (response.status >= 500) {
        const body = (await response.text()).slice(0, 200);
        report('BUG', 'runtime', `GET ${route} -> ${response.status}  ${body}`);
      } else if (response.status === 401 || response.status === 403) {
        report('INFO', 'runtime', `GET ${route} -> ${response.status} (auth gate, expected for some)`);
      }
    } catch (error) {
      report('BUG', 'runtime', `GET ${route} threw: ${error.message}`);
    }
  }

  // --- write endpoints, with an empty body ------------------------------
  // A POST with no body should be REJECTED (400), not crash (500). A 500 here
  // means an unvalidated field reached the database or a null dereference.
  const writes = new Set();
  const destructive = /purge|delete|reset-password|logout|migrations\/run|rollback|restart|stop/i;

  for (const file of sourceFiles('backend/src/local')) {
    const normalized = file.replace(/\\/g, '/');
    const mount = Object.entries(mounts).find(([suffix]) => normalized.endsWith(suffix));
    if (!mount) continue;
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/router\.(post|patch|put)\(\s*['"`]([^'"`]+)['"`]/g)) {
      const path = match[2];
      if (path.includes(':') || destructive.test(path)) continue;
      writes.add(`${mount[1]}${path === '/' ? '' : path}`);
    }
  }

  for (const route of [...writes].sort()) {
    if (destructive.test(route)) continue;
    try {
      const response = await fetch(`${API}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: '{}',
      });
      if (response.status >= 500) {
        const body = (await response.text()).slice(0, 200);
        report('BUG', 'runtime', `POST ${route} with {} -> ${response.status} (should be 400)  ${body}`);
      }
    } catch (error) {
      report('BUG', 'runtime', `POST ${route} threw: ${error.message}`);
    }
  }

  return { gets: routes.size, writes: writes.size };
}

// ---------------------------------------------------------------------------

const client = new pg.Client(DB);
await client.connect();

console.log('\nAuditing schema references...');
const staticCoverage = await staticChecks(client);
console.log('Calling endpoints...');
const runtimeCoverage = await runtimeChecks();
await client.end();

// Coverage is printed because a green audit that examined nothing is worse
// than no audit - it manufactures false confidence.
console.log(`\n  Examined: ${staticCoverage.files} source files, ${staticCoverage.statements} SQL statements`);
console.log(`  Called:   ${runtimeCoverage.gets} GET, ${runtimeCoverage.writes} write endpoints`);

const bugs = findings.filter((f) => f.severity === 'BUG');
const risks = findings.filter((f) => f.severity === 'RISK');
const info = findings.filter((f) => f.severity !== 'BUG' && f.severity !== 'RISK');

console.log(`\n${'='.repeat(78)}`);
console.log(`  ${bugs.length} bug(s), ${risks.length} risk(s), ${info.length} note(s)`);
console.log('='.repeat(78));

for (const group of [bugs, risks, info]) {
  for (const f of group) {
    console.log(`\n  [${f.severity}] ${f.area}`);
    console.log(`    ${f.detail.replace(/\\/g, '/')}`);
  }
}
console.log();

process.exit(bugs.length > 0 ? 1 : 0);
