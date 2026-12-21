// Normalise line endings for files that Linux executes or parses.
//
// Developed on Windows, deployed on Linux. With core.autocrlf=true Git
// rewrites text files to CRLF on checkout, which is harmless for source code
// and fatal for shell scripts: Linux reads "#!/usr/bin/env bash\r" and reports
// "bad interpreter", or fails mid-script on "$'\r': command not found".
//
// .gitattributes prevents this for future clones. This fixes a working tree
// that was already checked out before that existed.
//
//   node scripts/fix-line-endings.mjs [--check]
//
// --check reports without writing, so CI can fail instead of silently fixing.
import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, extname, basename } from 'node:path';

const CHECK_ONLY = process.argv.includes('--check');

const EXTENSIONS = ['.sh', '.bash', '.mjs', '.cjs', '.yml', '.yaml', '.conf', '.sql'];
const NAMES = ['Dockerfile', '.dockerignore'];
const SKIP_DIRS = ['node_modules', '.git', '.devdata', 'dist', 'backups', 'build'];

function isTarget(name) {
  return (
    EXTENSIONS.includes(extname(name)) ||
    NAMES.includes(name) ||
    name.startsWith('Dockerfile') ||
    name.startsWith('docker-entrypoint') ||
    // Any env file or template. Checked with includes() rather than a suffix
    // match because '.env.site.example' does not end in '.env.example' - the
    // mistake that let a CRLF template through and broke a live install.
    name.includes('.env')
  );
}

const offenders = [];
let scanned = 0;

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.includes(entry)) continue;
    const full = join(dir, entry);

    let stats;
    try {
      stats = statSync(full);
    } catch {
      continue;
    }

    if (stats.isDirectory()) {
      walk(full);
      continue;
    }
    if (!isTarget(basename(full))) continue;

    scanned++;
    const buffer = readFileSync(full);
    if (!buffer.includes(0x0d)) continue;

    offenders.push(full);
    if (!CHECK_ONLY) {
      writeFileSync(full, buffer.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
    }
  }
}

walk('.');

const show = (p) => p.split('\\').join('/');

if (offenders.length === 0) {
  console.log(`\n  ${scanned} file(s) checked, all LF.\n`);
  process.exit(0);
}

console.log(`\n  ${offenders.length} of ${scanned} file(s) had CRLF:\n`);
offenders.forEach((p) => console.log(`    ${show(p)}`));

if (CHECK_ONLY) {
  console.log('\n  Run without --check to fix.\n');
  process.exit(1);
}

console.log('\n  Converted to LF.\n');
