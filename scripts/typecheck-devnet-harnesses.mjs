#!/usr/bin/env node
// pnpm typecheck:devnet:harnesses: the type checks of the recovery harnesses and the other folders of devnet/ with a
// tsconfig.json of their own. Runs all of them, also after a failure, and names those that failed at the end. Needs a
// build, because the harnesses import the packages' dist. `typecheck:devnet:suites` checks everything else in devnet/.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { harnessTypeChecks } from './lib/qa/suite-places.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const names = harnessTypeChecks(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts);
const failed = names.filter((name) => {
  console.log(`\n=== ${name}`);
  const { status, error } = spawnSync('pnpm', ['run', '--silent', name], { cwd: root, stdio: 'inherit' });
  if (error) console.error(error.message);
  console.log(status === 0 ? 'OK' : 'FAILED');
  return status !== 0;
});
console.log(failed.length ? `\n${failed.length} of ${names.length} type checks failed: ${failed.join(', ')}` : `\nAll ${names.length} type checks passed.`);
// Nothing found would mean that nobody looked.
process.exitCode = failed.length || !names.length ? 1 : 0;
