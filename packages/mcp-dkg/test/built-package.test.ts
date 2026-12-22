import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, it } from 'vitest';
// @ts-expect-error plain .mjs release script, no type declarations
import { checkInitialize } from '../scripts/mcp-registry/initialize-check.mjs';

// Checks the built package the way it is used: imported by name, as
// `dkg mcp serve` does, and launched through the bin that package.json maps,
// via a symlink as npm installs it on Linux and macOS. Needs a build: CI test
// jobs restore build outputs, and `pnpm test` builds first. Loading the
// package's dependencies can take tens of seconds on a cold Windows machine,
// hence the long limits.
const LOAD_MS = 60_000;
const packageDir = fileURLToPath(new URL('..', import.meta.url));
const packageJson = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
const built = existsSync(join(packageDir, 'dist/main.js'));
const requireBuild = !built && !process.env.CI;
const scratch = mkdtempSync(join(tmpdir(), 'dkg-mcp-built-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const probe = `
const url = import.meta.resolve('@origintrail-official/dkg-mcp');
const mod = await import('@origintrail-official/dkg-mcp');
process.stderr.write('PROBE ' + JSON.stringify({ url, main: typeof mod.main }) + '\\n');
`;

it.skipIf(requireBuild)('importing the package root by name starts nothing', () => {
  expect(built, 'dist/main.js is missing: build @origintrail-official/dkg-mcp first').toBe(true);
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', probe, 'serve', '--verbose'], {
    cwd: packageDir,
    env: { ...process.env, DKG_HOME: scratch, DKG_API: 'http://127.0.0.1:9' },
    encoding: 'utf8',
    timeout: LOAD_MS,
  });
  expect(run.error, 'the import did not exit on its own').toBeUndefined();
  expect(run.status).toBe(0);
  expect(run.stdout).toBe('');
  expect(run.stderr).not.toContain('[dkg-mcp');
  const line = run.stderr.split('\n').find((l) => l.startsWith('PROBE '));
  const result = JSON.parse(line!.slice('PROBE '.length));
  expect(result.url).toMatch(/\/dist\/main\.js$/);
  expect(result.main).toBe('function');
}, LOAD_MS + 10_000);

it.skipIf(requireBuild)('the dkg-mcp bin starts the server when launched through a symlink', async (ctx) => {
  expect(built, 'dist/main.js is missing: build @origintrail-official/dkg-mcp first').toBe(true);
  const target = resolve(packageDir, packageJson.bin['dkg-mcp']);
  const link = join(scratch, 'dkg-mcp');
  try {
    symlinkSync(target, link);
  } catch (err) {
    // Windows without Developer Mode can't create symlinks. Linux CI can.
    if (process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EPERM') return ctx.skip();
    throw err;
  }
  const home = mkdtempSync(join(scratch, 'home-'));
  const info = await checkInitialize({
    command: process.execPath,
    args: [link],
    env: { DKG_HOME: home, DKG_API: 'http://127.0.0.1:9' },
    timeoutMs: LOAD_MS,
  });
  expect(info.name).toBeTruthy();
}, LOAD_MS + 10_000);
