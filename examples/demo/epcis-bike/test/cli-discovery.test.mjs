import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('the documented demo launch finds the local CLI before checking daemon status', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'epcis-demo-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const demo = join(root, 'examples/demo/epcis-bike');
  const cli = join(root, 'packages/cli/dist');
  const bin = join(root, 'bin');
  for (const dir of [demo, cli, bin]) mkdirSync(dir, { recursive: true });
  copyFileSync(new URL('../run.mjs', import.meta.url), join(demo, 'run.mjs'));
  cpSync(new URL('../lib/', import.meta.url), join(demo, 'lib'), { recursive: true });

  // Expose Node alone on PATH. The fixture stops the demo before any daemon work.
  if (process.platform === 'win32') copyFileSync(process.execPath, join(bin, 'node.exe'));
  else symlinkSync(process.execPath, join(bin, 'node'));
  writeFileSync(join(cli, 'cli.js'), `
    const args = process.argv.slice(2).join(' ');
    require('node:fs').appendFileSync('calls.txt', args + '\\n');
    process.exitCode = args === 'epcis --help' ? 0 : 1;
  `);
  const run = spawnSync(process.execPath, ['run.mjs', '--no-pause'], {
    cwd: demo, env: { PATH: bin, DKG_HOME: root }, encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(run.error);
  assert.equal(run.status, 1);
  assert.match(run.stdout + run.stderr, /DKG daemon is not responding/);
  assert.equal(readFileSync(join(demo, 'calls.txt'), 'utf8'), 'epcis --help\nstatus\n');
});
