import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

// Imports the built package by name, the way `dkg mcp serve` does, so the
// check covers Node's resolution of package.json "exports" as well as the
// module's side effects. Run from the package directory, Node resolves the
// name to this package (self-reference). Needs a build: CI test jobs restore
// build outputs, and `pnpm test` builds first.
const packageDir = fileURLToPath(new URL('..', import.meta.url));
const built = existsSync(new URL('../dist/main.js', import.meta.url));

const probe = `
const url = import.meta.resolve('@origintrail-official/dkg-mcp');
const mod = await import('@origintrail-official/dkg-mcp');
process.stderr.write('PROBE ' + JSON.stringify({ url, main: typeof mod.main }) + '\\n');
`;

it.skipIf(!built && !process.env.CI)('importing the package root by name starts nothing', () => {
  expect(built, 'dist/main.js is missing: build @origintrail-official/dkg-mcp first').toBe(true);
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', probe, 'serve', '--verbose'], {
    cwd: packageDir,
    env: { ...process.env, DKG_HOME: packageDir, DKG_API: 'http://127.0.0.1:9' },
    encoding: 'utf8',
    timeout: 15_000,
  });
  expect(run.error, 'the import did not exit on its own').toBeUndefined();
  expect(run.status).toBe(0);
  expect(run.stdout).toBe('');
  expect(run.stderr).not.toContain('[dkg-mcp');
  const line = run.stderr.split('\n').find((l) => l.startsWith('PROBE '));
  const result = JSON.parse(line!.slice('PROBE '.length));
  expect(result.url).toMatch(/\/dist\/main\.js$/);
  expect(result.main).toBe('function');
}, 20_000);
