import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { nodeProcesses, runsOneOf } from '../edge-auto-update/node-processes.mjs';

const program = fileURLToPath(new URL('../edge-auto-update/node-processes.mjs', import.meta.url));

test('ends the supervisor, its worker and what that started, and nobody who only names the CLI', async (t) => {
  const prefix = join(realpathSync(mkdtempSync(join(tmpdir(), 'dkg-node-processes-'))), 'npm-global');
  const dist = join(prefix, 'lib/node_modules/@origintrail-official/dkg/dist');
  mkdirSync(dist, { recursive: true });
  mkdirSync(join(prefix, 'bin'));
  const cli = join(dist, 'cli.js');
  // A supervisor starts a new worker whenever one ends.
  writeFileSync(cli, `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const start = () => spawn(process.execPath, ['--no-warnings', __filename, 'daemon-worker'], { stdio: 'ignore' }).on('exit', start);
if (process.argv[2] === 'daemon-supervisor') start(); else spawn('sleep', ['60']);
setTimeout(() => process.exit(), 60000);
`, { mode: 0o755 });
  symlinkSync(cli, join(prefix, 'bin/dkg'));
  const started = [];
  t.after(() => { for (const child of started) child.kill('SIGKILL'); rmSync(join(prefix, '..'), { recursive: true }); });
  const run = (command, ...args) => { const child = spawn(command, args, { stdio: 'ignore' }); started.push(child); return child; };
  // These name the CLI too: a shell, a tail, and node with a program of its own.
  const bystanders = [run('sh', '-c', `sleep 60; : ${prefix}/bin/dkg start`), run('tail', '-f', cli),
    run(process.execPath, '-e', 'setTimeout(() => {}, 60000)', cli, 'daemon-worker')];
  run(join(prefix, 'bin/dkg'), 'daemon-supervisor');
  const kinds = () => nodeProcesses(prefix).map(({ command }) => command.match(/daemon-\w+|sleep/)?.[0]).sort();
  for (let i = 0; i < 100 && kinds().length < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(kinds(), ['daemon-supervisor', 'daemon-worker', 'sleep']);

  const ended = spawnSync(process.execPath, [program, prefix], { encoding: 'utf8' });
  assert.equal(ended.status, 0, ended.stderr);
  assert.deepEqual(kinds(), []);
  await new Promise((resolve) => setTimeout(resolve, 200));
  for (const { exitCode, signalCode } of bystanders) assert.deepEqual([exitCode, signalCode], [null, null]);
});

test('never lists the process that asks or those it was started by', () => {
  const prefix = mkdtempSync(join(tmpdir(), 'dkg-node-processes-'));
  try {
    mkdirSync(join(prefix, 'bin'));
    // The CLI itself asks, so its own command matches.
    writeFileSync(join(prefix, 'bin/dkg'),
      'import(process.env.PROGRAM).then(({ nodeProcesses }) => console.log(JSON.stringify(nodeProcesses(process.env.PREFIX))));');
    const asked = spawnSync(process.execPath, [join(prefix, 'bin/dkg'), 'start'],
      { encoding: 'utf8', env: { ...process.env, PROGRAM: program, PREFIX: prefix } });
    assert.equal(asked.stdout.trim(), '[]', asked.stderr);
  } finally { rmSync(prefix, { recursive: true }); }
});

test('knows a node by its path, also by one with spaces', () => {
  const node = '/Users/a/Library/Application Support/fnm/bin/node';
  const cli = '/tmp/run/bin/dkg';
  const runs = (command) => runsOneOf(command, [cli], node);
  for (const command of [`${cli} start`, `node ${cli}`, `/usr/bin/node --no-warnings ${cli} start`, `${node} ${cli} start`, `${node} --no-warnings ${cli} daemon-worker`]) {
    assert.equal(runs(command), true, command);
  }
  for (const command of [`tail -f ${cli}`, `sh -c node ${cli}`, `${node} other.js ${cli}`, `${node}-old ${cli}`, `/Users/a/other folder/node ${cli}`, `${cli}-other start`]) {
    assert.equal(runs(command), false, command);
  }
});
