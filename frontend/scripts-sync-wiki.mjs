// Copy docs/wiki into public/ so the in-app Guide serves the same files that
// live in the repository. Run automatically before dev and build.
//
// Without this the two copies drift, and the version staff read in the app
// silently stops matching the one reviewed in pull requests.
import { cpSync, mkdirSync, rmSync, existsSync } from 'node:fs';

const source = '../docs/wiki';
const target = 'public/wiki';

if (!existsSync(source)) {
  console.warn(`  wiki source ${source} not found - skipping`);
  process.exit(0);
}

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
cpSync(source, target, { recursive: true });
console.log(`  wiki synced: ${source} -> ${target}`);
