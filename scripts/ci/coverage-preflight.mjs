#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkPackageCoverage } from './check-coverage.mjs';
import { VITEST_COVERAGE_ARGS } from './run-vitest-junit.mjs';
import { PACKAGE_SHARD_COUNTS } from '../lib/ci-lanes.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

// Local feedback only. Use the package's full Vitest inventory and fresh
// coverage, never previous CI receipts or a subset picked by a file filter.
export function preflight(args, { run = execFileSync, check = checkPackageCoverage } = {}) {
  const [name, ref] = args;
  if (!Object.hasOwn(PACKAGE_SHARD_COUNTS, name) || args.length > 2 || ref === '') {
    throw new Error('usage: node scripts/ci/coverage-preflight.mjs PACKAGE [BASE_REVISION]');
  }
  const base = ref && run('git', ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'],
    { cwd: root, encoding: 'utf8' }).trim();
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const options = { cwd: root, stdio: 'inherit' };
  const prefix = ['--dir', 'packages/' + name];
  if (name === 'adapter-prime-agent') run(pnpm, [...prefix, 'run', 'build:extension'], options);
  run(pnpm, [...prefix, 'exec', 'vitest', 'run', ...VITEST_COVERAGE_ARGS], options);
  return check(name, { base });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    console.log(JSON.stringify(preflight(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
