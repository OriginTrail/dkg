import assert from 'node:assert/strict';
import { running } from './fixture-process-state.mjs';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Writable } from 'node:stream';
import { runStage } from '../edge-update-stages.mjs';
import { spawnProcessGroup } from '../../testing/owned-process.mjs';
import { runStages, startRegistry, configureRegistry, edgeClient, prepareBinary, workspaceBinary } from '../edge-update-registry.mjs';
import { describe, test } from 'node:test';
import { parse } from 'yaml';

// These fixtures execute the POSIX manual gate (shell shims and process groups).
describe('POSIX Edge update gate', {
  skip: process.platform === 'win32' && 'Requires shell executables and POSIX process groups',
}, () => {
const helper = fileURLToPath(new URL('../edge-update-registry.mjs', import.meta.url));
const run = promisify(execFile);

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'edge-registry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const shell = resolve(dirname(helper), '../devnet-test-edge-update.sh');
async function freePort() {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  return port;
}

test('the manual gate reports early startup failures', async t => {
  const env = { PATH: process.env.PATH, EDGE_UPDATE_SCRATCH: scratch(t), EDGE_VERDACCIO_BIN: '/no/such/verdaccio' };
  await assert.rejects(run('bash', [shell], { env, timeout: 5000 }), error => {
    assert.equal(error.killed, false);
    assert.match(error.stderr, /^\[edge-update\] FAIL: /m);
    assert.ok(Number.isInteger(error.code) && error.code !== 0);
    assert.match(error.stderr, /ENOENT.*no\/such\/verdaccio/);
    return true;
  });
});

test('the manual override finishes installation before launch and an explicit binary wins', async t => {
  const root = scratch(t);
  const env = { PATH: root + ':' + process.env.PATH, HOME: root };
  writeFileSync(join(root, '.npmrc'), 'bin-links=false\n');
  const prepare = overrides => prepareBinary(root, { ...env, ...overrides });
  assert.equal(await prepare({}), workspaceBinary);
  writeFileSync(join(root, 'npm'), `#!/bin/sh
set -eu
grep -qx 'bin-links=true' "$NPM_CONFIG_USERCONFIG"
if env | grep -qi '^npm_config_global='; then exit 1; fi
case " $* " in *" --global=false "*) ;; *) exit 1 ;; esac
while [ "$1" != "--prefix" ]; do shift; done
prefix="$2"
shift 2
[ "$4" = "verdaccio@6.11.5" ]
mkdir -p "$prefix/node_modules/.bin"
printf '#!/bin/sh\\necho prepared\\n' > "$prefix/node_modules/.bin/verdaccio"
chmod +x "$prefix/node_modules/.bin/verdaccio"
`, { mode: 0o755 });
  const binary = await prepare({ VERDACCIO_VERSION: '6.11.5', npm_config_global: 'true', NPM_CONFIG_GLOBAL: 'true' });
  assert.equal(binary, join(root, 'registry-override/node_modules/.bin/verdaccio'));
  assert.equal((await run(binary)).stdout.trim(), 'prepared');
  assert.equal(await prepare({ EDGE_VERDACCIO_BIN: binary, VERDACCIO_VERSION: 'unused' }), binary);
});

test('the local scope has no uplink and unrelated publishing requires login', t => {
  const root = scratch(t);
  const { bind, url, file } = configureRegistry(root, 54873);
  const { NPM_CONFIG_USERCONFIG: rc } = edgeClient(root, process.env, url).env;
  const config = parse(readFileSync(file, 'utf8'));
  assert.equal(bind, '127.0.0.1:54873');
  assert.equal(url, `http://${bind}/`);
  assert.equal(readFileSync(rc, 'utf8'), `registry=${url}
//${bind}/:_authToken=anon-token-for-verdaccio
@origintrail-official:registry=${url}
`);
  assert.deepEqual(Object.keys(config.packages), ['@origintrail-official/*', '**']);
  assert.equal(config.packages['@origintrail-official/*'].proxy, undefined);
  const uplink = config.packages['**'].proxy;
  assert.equal(config.uplinks[uplink].url, 'https://registry.npmjs.org/');
  assert.equal(config.packages['**'].publish, '$authenticated');
});

async function listen(server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function registry(t, uplink, firstPort) {
  const root = mkdtempSync(join(tmpdir(), 'edge-registry-'));
  let fixture;
  t.after(async () => {
    await fixture?.owner.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const env = { PATH: process.env.PATH, HOME: root, NO_PROXY: '*', npm_config_update_notifier: 'false',
    npm_config_fetch_retries: '0' };
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = (attempt === 0 && firstPort) || await freePort();
    try {
      fixture = await startRegistry({ root, env, uplink, port });
      break;
    } catch (error) {
      if (attempt === 4 || !/EADDRINUSE|address already in use/i.test(error.message)) throw error;
    }
  }
  assert.notEqual(Number(new URL(fixture.url).port), firstPort);
  return { ...fixture, root, ...edgeClient(root, env, fixture.url) };
}

test('a different registry answering ping cannot satisfy child readiness', { timeout: 15_000 }, async t => {
  const port = await freePort();
  const other = createServer((req, res) => res.end('{}'));
  await listen(other, port);
  t.after(() => other.close());
  const root = scratch(t);
  const env = { PATH: process.env.PATH, HOME: root };
  await assert.rejects(startRegistry({ root, env, port, signal: AbortSignal.timeout(6000) }), /EADDRINUSE|address already in use/i);
  await registry(t, undefined, port);
});

// Wait for the real worker PID so a missing or orphaned worker fails the test.
function registryWrapper(root) {
  const binary = join(root, 'registry-wrapper');
  writeFileSync(binary, `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const { existsSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const server = createServer((req,res) => {
  if (process.env.BAD_PING) { res.statusCode = 503; writeFileSync(process.env.BAD_PING, req.url); }
  res.end('{}');
});
const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {});setInterval(() => {}, 1000)'], {
  stdio: ['ignore', 'inherit', 'inherit'],
});
writeFileSync(process.env.PIDS, JSON.stringify([process.pid, child.pid]));
server.listen(Number(process.env.VERDACCIO_PORT), '127.0.0.1', () => {
  if (!process.env.SILENT) process.send({ verdaccio_started: true });
});
if (process.env.RETIRING) process.on('SIGTERM', () => {
  writeFileSync(process.env.RETIRING, 'received');
  setTimeout(() => process.exit(0), 250);
});
if (process.env.QUIT) setInterval(() => { if (existsSync(process.env.QUIT)) process.exit(9); }, 20);
`, { mode: 0o755 });
  return binary;
}

async function assertGone(pid) {
  for (let i = 0; i < 80; i++) {
    if (!running(pid)) return;
    await delay(50);
  }
  assert.fail('Process survived shutdown: ' + pid);
}

test('a timed out command reports diagnostics and stops its worker', async t => {
  const root = scratch(t);
  const marker = join(root, 'running');
  const command = spawnProcessGroup('sh', ['-c', 'trap "" TERM; echo edge-worker-stalled >&2; echo $$ > "$1"; exec sleep 30', 'sh', marker],
    {}, { label: 'slow' }).waitForExit(1000);
  const rejection = assert.rejects(command, /timed out[\s\S]*edge-worker-stalled/);
  // Opening the marker precedes the shell's write. Wait for a complete PID.
  let pid;
  for (let i = 0; i < 60; i++) {
    if (readdirSync(root).includes('running')) {
      const value = readFileSync(marker, 'utf8');
      if (/^\d+\n$/.test(value)) { pid = Number(value); break; }
    }
    await delay(10);
  }
  assert.ok(Number.isSafeInteger(pid) && pid > 1 && running(pid));
  await rejection;
  await assertGone(pid);
});

test('an interrupt during registry shutdown cancels a successful exercise before PASS', { timeout: 5000 }, async t => {
  const parent = scratch(t);
  const controller = new AbortController();
  const log = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const stopping = Promise.withResolvers();
  const release = Promise.withResolvers();
  const owner = { closed: new Promise(() => {}), stop() { stopping.resolve(); return release.promise; } };
  const output = t.mock.method(console, 'log', () => {});
  const task = runStages(parent, controller, {
    env: { EDGE_UPDATE_SCRATCH: parent }, openLog: () => log,
    start: async () => ({ owner, url: 'http://127.0.0.1:4873/' }),
    exercise: async () => ({ target: '1.0.1', stages: [
      { stage: 'installed', version: '1.0.0' }, { stage: 'previous', version: '1.0.0' },
      { stage: 'upgraded', version: '1.0.1' }, { stage: 'rolledBack', version: '1.0.0' },
    ] }),
  });
  const assertNoSuccess = () => assert.ok(!output.mock.calls.some(call =>
    /PASS|\[edge-result\]/.test(String(call.arguments[0]))));
  await Promise.race([stopping.promise, task]);
  assertNoSuccess();
  controller.abort(new Error('shutdown requested'));
  release.resolve();
  await assert.rejects(task, error => error === controller.signal.reason);
  assert.equal(log.closed, true);
  assert.deepEqual(readdirSync(parent), []);
  assertNoSuccess();
});

test('SIGTERM during synchronous scratch removal prevents a success report', async t => {
  const parent = scratch(t);
  // Isolate the real signal from the test runner and its own handlers.
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', `
    import { rmSync } from 'node:fs';
    import { pathToFileURL } from 'node:url';
    import assert from 'node:assert/strict';
    const { runStages } = await import(pathToFileURL(process.argv[2]));
    const controller = new AbortController();
    process.once('SIGTERM', () => controller.abort(new Error('interrupted during cleanup')));
    const owner = { closed: new Promise(() => {}), async stop() {} };
    const parent = process.argv[1];
    await assert.rejects(runStages(parent, controller, {
      env: { EDGE_UPDATE_SCRATCH: parent },
      start: async () => ({ owner, url: 'http://127.0.0.1:4873/' }),
      exercise: async () => ({}),
      remove: (path, options) => {
        process.kill(process.pid, 'SIGTERM');
        rmSync(path, options);
      },
    }), /interrupted during cleanup/);
  `, parent, helper]);
  assert.deepEqual(readdirSync(parent), []);
  assert.doesNotMatch(stdout, /PASS|\[edge-result\]/);
});

test('scratch cleanup crossing the deadline cannot report a successful exercise', async t => {
  const parent = scratch(t);
  const output = t.mock.method(console, 'log', () => {});
  let clock = 0;
  const owner = { closed: new Promise(() => {}), async stop() {} };
  await assert.rejects(runStages(parent, new AbortController(), {
    env: { EDGE_UPDATE_SCRATCH: parent, EDGE_UPDATE_TIMEOUT_MS: '5000' },
    now: () => clock,
    start: async () => ({ owner, url: 'http://127.0.0.1:4873/' }),
    exercise: async () => ({}),
    remove: (path, options) => { rmSync(path, options); clock = 5001; },
  }), /Edge gate timed out/);
  assert.deepEqual(readdirSync(parent), []);
  assert.ok(!output.mock.calls.some(call => /PASS|\[edge-result\]/.test(String(call.arguments[0]))));
});

for (const failStop of [true, false]) {
  test('log closes and scratch retention follows process shutdown, stop failure=' + failStop, async t => {
    const parent = scratch(t);
    let stopped = false;
    const log = new Writable({
      write(chunk, encoding, callback) { callback(failStop ? undefined : new Error('log unavailable')); },
    });
    const owner = { closed: new Promise(() => {}), async stop() {
      stopped = true;
      if (failStop) throw new Error('stop failed');
    } };
    await assert.rejects(runStages(parent, new AbortController(), {
      env: { EDGE_UPDATE_SCRATCH: parent }, openLog: () => log,
      start: async () => ({ owner, url: 'http://127.0.0.1:4873/' }), exercise: async () => { log.write('entry'); },
    }), failStop ? /stop failed/ : /log unavailable/);
    assert.equal(stopped, true);
    assert.equal(log.closed, true);
    assert.equal(readdirSync(parent).length, failStop ? 1 : 0);
  });
}

test('IPC readiness alone cannot admit a registry returning HTTP 503', { timeout: 15_000 }, async t => {
  const root = scratch(t);
  const port = await freePort();
  const env = { PATH: process.env.PATH, VERDACCIO_PORT: String(port), PIDS: join(root, 'pids'), BAD_PING: join(root, 'ping') };
  const started = startRegistry({ root, binary: registryWrapper(root), env, port, timeoutMs: 2000 });
  await assert.rejects(started, /timed out/);
  assert.equal(readFileSync(env.BAD_PING, 'utf8'), '/-/ping');
  for (const pid of JSON.parse(readFileSync(env.PIDS))) await assertGone(pid);
});

for (const silent of [false, true]) {
  test('registry wrapper and descendants exit, missing handshake=' + silent, { timeout: 15_000 }, async t => {
    const root = scratch(t);
    const port = await freePort();
    const env = { PATH: process.env.PATH, PIDS: join(root, 'pids'), VERDACCIO_PORT: String(port), SILENT: silent ? 'yes' : '' };
    const started = startRegistry({ root, binary: registryWrapper(root), env, port, timeoutMs: silent ? 2000 : 8000 });
    if (silent) await assert.rejects(started, /verdaccio_started=true over IPC/);
    else await (await started).owner.stop();
    for (const pid of JSON.parse(readFileSync(env.PIDS))) await assertGone(pid);
    await assert.rejects(fetch('http://127.0.0.1:' + port + '/-/ping'), error => error.cause?.code === 'ECONNREFUSED');
  });
}

async function interruptWorker(t, task, marker, interrupt = () => task.child.kill('SIGTERM'), attempts = 200) {
  let pid;
  for (let i = 0; i < attempts && task.child.exitCode === null; i++) {
    try { pid = Number(readFileSync(marker, 'utf8')); if (pid > 1) break; } catch {}
    await delay(50);
  }
  assert.ok(Number.isSafeInteger(pid) && pid > 1, 'worker never announced its PID');
  let stopped = false;
  t.after(() => { if (!stopped && running(pid)) process.kill(pid, 'SIGKILL'); });
  assert.ok(running(pid));
  await interrupt();
  await assertGone(pid);
  stopped = true;
  return pid;
}

test('a stalled registry override install is cancelled before listener startup', { timeout: 15_000 }, async t => {
  const repo = scratch(t);
  const marker = join(repo, 'installer');
  writeFileSync(join(repo, 'npm'), '#!/bin/sh\necho $$ > "$MARKER"\nexec sleep 30\n', { mode: 0o755 });
  const env = { PATH: repo + ':' + process.env.PATH, HOME: repo, VERDACCIO_VERSION: '6.11.5',
    MARKER: marker, EDGE_UPDATE_SCRATCH: join(repo, 'work') };
  const task = run('bash', [shell], { env, timeout: 12_000 });
  const result = task.catch(error => error);
  await interruptWorker(t, task, marker);
  const failure = await result;
  assert.match(failure.stderr, /AbortError|operation was aborted/);
  assert.deepEqual(readdirSync(env.EDGE_UPDATE_SCRATCH), []);
});

// Exercise the installed entry point against an isolated, tiny workspace.
async function handoff(t) {
  const repo = scratch(t);
  const pkg = join(repo, 'packages/cli');
  mkdirSync(join(pkg, 'dist'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), '{"private": true}');
  const manifest = JSON.stringify({ name: '@origintrail-official/dkg', version: '1.0.0', dependencies: { fixture: '1.2.3' } });
  writeFileSync(join(pkg, 'package.json'), manifest);
  writeFileSync(join(pkg, 'dist/cli.js'), '');
  const marker = join(repo, 'pack-started');
  const port = await freePort();
  const url = 'http://127.0.0.1:' + port + '/';
  const env = { PATH: repo + ':' + process.env.PATH, HOME: repo, VERDACCIO_PORT: String(port), NO_PROXY: '*',
    CLI_DIR: pkg, REAL_TAR: (await run('sh', ['-c', 'command -v tar'])).stdout.trim(),
    REAL_NPM: (await run('sh', ['-c', 'command -v npm'])).stdout.trim(), CHECKOUT: join(pkg, 'package.json'),
    npm_config_registry: 'http://127.0.0.1:1/', npm_config_prefix: join(repo, 'wrong-prefix'),
    npm_config_userconfig: join(repo, 'wrong-userconfig'), npm_config_cache: join(repo, 'wrong-cache'),
    EDGE_UPDATE_SCRATCH: join(repo, 'work-%v'), MARKER: marker };
  const start = () => {
    const task = run(process.execPath, [helper, repo], { env, timeout: 18_000 });
    return { task, result: task.catch(error => error) };
  };
  const check = async result => {
    const failure = await result;
    assert.ok(Number.isInteger(failure.code) && failure.code !== 0, failure.stderr || failure.stdout);
    assert.equal(readFileSync(env.CHECKOUT, 'utf8'), manifest);
    assert.deepEqual(readdirSync(env.EDGE_UPDATE_SCRATCH), []);
    assert.ok(!readdirSync(repo).includes('work-1.0.0'));
    await assert.rejects(fetch(url + '-/ping', { signal: AbortSignal.timeout(1000) }),
      error => error.cause?.code === 'ECONNREFUSED');
    return failure;
  };
  return { repo, env, manifest, url, marker, start, check };
}

function observePublishes({ repo, env, manifest, url }) {
  const receipt = join(repo, 'npm-observed');
  const observed = join(repo, 'publishes.jsonl');
  Object.assign(env, { RECEIPT: receipt, OBSERVED: observed });
  writeFileSync(join(repo, 'npm'), `#!/bin/sh
set -eu
if [ "$1" = publish ]; then
  node "$HOME/observe.cjs" "$@"
  exec "$REAL_NPM" "$@"
fi
[ "$1" = install ]
curl -fsS "$NPM_CONFIG_REGISTRY"@origintrail-official%2Fdkg > "$RECEIPT"
exit 42
`, { mode: 0o755 });
  writeFileSync(join(repo, 'observe.cjs'), `
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { REAL_NPM, REAL_TAR, OBSERVED, CHECKOUT, DKG_HOME } = process.env;
function archive(args) {
  const matches = args.filter(arg => arg.endsWith('.tgz') && existsSync(arg));
  require('node:assert/strict').equal(matches.length, 1);
  return matches[0];
}
const args = process.argv.slice(3);
const file = archive(args);
require('node:assert/strict').equal(archive([file, ...args.filter(arg => arg !== file)]), file);
const read = (tool, args) => execFileSync(tool, args, { encoding: 'utf8' }).trim();
const config = key => read(REAL_NPM, ['config', 'get', key]);
const packed = JSON.parse(read(REAL_TAR, ['-xOf', file, 'package/package.json']));
appendFileSync(OBSERVED, JSON.stringify({
  version: packed.version, scoped: config('@origintrail-official:registry'), fallback: config('registry'),
  prefix: config('prefix'), userconfig: config('userconfig'), cache: config('cache'),
  home: DKG_HOME, exists: existsSync(DKG_HOME), checkout: readFileSync(CHECKOUT, 'utf8'),
  dependency: packed.dependencies.fixture,
  cli: read(REAL_TAR, ['-tzf', file]).split('\\n').includes('package/dist/cli.js'),
}) + '\\n');
`);
  return {
    receipt,
    reset() { for (const file of [receipt, observed]) rmSync(file, { force: true }); },
    verify() {
      const records = readFileSync(observed, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(records.map(item => item.version), ['1.0.0', '1.0.0-edge-update-test.1']);
      for (const record of records) {
        const root = dirname(record.cache);
        assert.equal(dirname(root), env.EDGE_UPDATE_SCRATCH);
        assert.deepEqual(record, {
          version: record.version, scoped: url, fallback: url, prefix: join(root, 'npm-global'),
          userconfig: join(root, '.npmrc'), cache: join(root, 'cache'), home: join(root, 'dkg-home'),
          exists: true, checkout: manifest, dependency: '1.2.3', cli: true,
        });
      }
    },
  };
}

test('publishes both versions with real pnpm under a literal %v path and retries cleanly', { timeout: 45_000 }, async t => {
  const fixture = await handoff(t);
  const { start, check } = fixture;
  const { receipt, reset, verify } = observePublishes(fixture);
  for (let attempt = 0; attempt < 2; attempt++) {
    reset();
    const failure = await check(start().result);
    assert.match(failure.stdout, /verdaccio knows CLI v1 \+ v2/, failure.stderr);
    verify();
    const tags = JSON.parse(readFileSync(receipt, 'utf8'))['dist-tags'];
    assert.equal(tags.latest, '1.0.0');
    assert.equal(tags['edge-update-test'], '1.0.0-edge-update-test.1');
  }
});

async function stalledHandoff(t, tool) {
  const fixture = await handoff(t);
  const { repo, env } = fixture;
  Object.assign(env, { EDGE_VERDACCIO_BIN: registryWrapper(repo), PIDS: join(repo, 'pids'),
    QUIT: join(repo, 'quit'), RETIRING: join(repo, 'retiring') });
  const passThrough = tool === 'tar' ? '[ "$1" = -czf ] || exec "$REAL_TAR" "$@"' : '';
  writeFileSync(join(repo, tool), `#!/bin/sh
set -eu
${passThrough}
trap '' TERM
echo $$ > "$MARKER"
exec sleep 30
`, { mode: 0o755 });
  return fixture;
}

for (const [stage, tool] of [['original pack', 'pnpm'], ['update tarball', 'tar']]) {
  test('cancels ' + stage + ' and reaps the registry on repeated interruption', { timeout: 25_000 }, async t => {
    const { env, manifest, start, marker, check } = await stalledHandoff(t, tool);
    const { task, result } = start();
    await interruptWorker(t, task, marker, async () => {
      assert.equal(readFileSync(env.CHECKOUT, 'utf8'), manifest);
      task.child.kill('SIGTERM');
      for (let i = 0; i < 200 && !readdirSync(env.HOME).includes('retiring'); i++) await delay(10);
      assert.equal(readFileSync(env.RETIRING, 'utf8'), 'received');
      assert.ok(task.child.kill('SIGTERM'));
    });
    await check(result);
    for (const pid of JSON.parse(readFileSync(env.PIDS))) await assertGone(pid);
  });
}

test('the gate deadline stops npm and releases the port before a retry', { timeout: 30_000 }, async t => {
  const { env, start, marker, check } = await stalledHandoff(t, 'npm');
  env.EDGE_UPDATE_TIMEOUT_MS = '5000';
  const { task, result } = start();
  await interruptWorker(t, task, marker, () => result);
  const failure = await check(result);
  assert.match(failure.stderr, /Edge gate timed out after 5000 ms/);
  for (const pid of JSON.parse(readFileSync(env.PIDS))) await assertGone(pid);
  const next = await startRegistry({ root: scratch(t), env, binary: env.EDGE_VERDACCIO_BIN,
    port: Number(env.VERDACCIO_PORT), timeoutMs: 5000 });
  await next.owner.stop();
});

test('registry exit interrupts a stalled pack and reaps descendants', { timeout: 25_000 }, async t => {
  const { env, start, marker, check } = await stalledHandoff(t, 'pnpm');
  const { task, result } = start();
  await interruptWorker(t, task, marker, () => writeFileSync(env.QUIT, 'stop'));
  const failure = await check(result);
  assert.match(failure.stderr, /Verdaccio quit during the edge update/);
  for (const pid of JSON.parse(readFileSync(env.PIDS))) await assertGone(pid);
});

test('real npm installs both repacked CLI versions with their workspace dependency', { timeout: 260_000 }, async t => {
  const repo = scratch(t);
  const cli = join(repo, 'packages/cli');
  const dependency = join(repo, 'packages/edge-helper');
  mkdirSync(join(cli, 'dist'), { recursive: true });
  mkdirSync(dependency);
  writeFileSync(join(repo, 'package.json'), '{"private":true}');
  writeFileSync(join(repo, 'pnpm-workspace.yaml'), 'packages: ["packages/*"]\n');
  writeFileSync(join(dependency, 'package.json'), JSON.stringify({
    name: '@origintrail-official/edge-helper', version: '1.2.3', main: 'index.cjs',
  }));
  writeFileSync(join(dependency, 'index.cjs'), 'module.exports = require("./package.json").version;');
  const manifest = JSON.stringify({
    name: '@origintrail-official/dkg', version: '1.0.0', bin: { dkg: 'dist/cli.js' },
    dependencies: { '@origintrail-official/edge-helper': 'workspace:*' },
  });
  writeFileSync(join(cli, 'package.json'), manifest);
  writeFileSync(join(cli, 'dist/cli.js'), `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { name, version, dependencies } = require('../package.json');
const dependency = '@origintrail-official/edge-helper';
require('node:assert/strict').equal(require(dependency), '1.2.3');
require('node:assert/strict').equal(dependencies[dependency], '1.2.3');
const previous = process.env.DKG_HOME + '/previous-version';
const action = process.argv[2];
if (action === '--version') console.log(version);
else {
  const config = JSON.parse(fs.readFileSync(process.env.DKG_HOME + '/config.json', 'utf8'));
  require('node:assert/strict').equal(config.nodeRole, 'edge');
  require('node:assert/strict').equal(config.autoUpdate.source, 'npm');
  if (action === 'rollback' && process.env.IGNORE_ROLLBACK) process.exit(0);
  if (action === 'update') {
    fs.writeFileSync(previous, version);
    if (process.env.STALL_UPGRADE) process.env.NODE_OPTIONS = '--require=' + JSON.stringify(process.env.STALL_UPGRADE);
  }
  const target = action === 'rollback' ? fs.readFileSync(previous, 'utf8') : process.argv[3];
  execFileSync('npm', ['install', '-g', name + '@' + target], { stdio: 'inherit' });
}
`, { mode: 0o755 });
  const env = { PATH: process.env.PATH, HOME: repo, VERDACCIO_PORT: String(await freePort()),
    EDGE_UPDATE_SCRATCH: join(repo, 'work'), EDGE_REGISTRY_UPLINK: 'http://127.0.0.1:1/',
    npm_config_audit: 'false', npm_config_fund: 'false', EDGE_UPDATE_TIMEOUT_MS: '75000' };
  await run('pnpm', ['install', '--offline', '--ignore-scripts', '--no-frozen-lockfile'],
    { cwd: repo, env, timeout: 10_000 });
  // Pause the real upgrade npm process after exec. The initial install and
  // publishes run normally and the CLI remains blocked on its child.
  const marker = join(repo, 'upgrade.pid');
  const stall = join(repo, 'pause-upgrade.cjs');
  writeFileSync(stall, `
    require('node:fs').writeFileSync(process.env.UPGRADE_PID, String(process.pid));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
  `);
  const task = run(process.execPath, [helper, repo], {
    env: { ...env, STALL_UPGRADE: stall, UPGRADE_PID: marker }, timeout: 80_000,
  });
  const cancelled = task.then(() => assert.fail('interrupted gate succeeded'), error => error);
  const pid = await interruptWorker(t, task, marker, async () => {
    const sent = performance.now();
    assert.ok(task.child.kill('SIGTERM'));
    const failure = await cancelled;
    assert.ok(performance.now() - sent < 10_000, 'SIGTERM must cancel the gate promptly');
    assert.match(failure.stderr, /AbortError|operation was aborted/i);
    assert.doesNotMatch(failure.stderr, /gate timed out/i);
    assert.doesNotMatch(failure.stdout, /PASS|\[edge-result\]/);
    assert.equal(running(Number(readFileSync(marker, 'utf8'))), false);
  }, 1200);
  assert.equal(running(pid), false);
  assert.deepEqual(readdirSync(env.EDGE_UPDATE_SCRATCH), []);
  const { stdout } = await run(process.execPath, [helper, repo], { env, timeout: 80_000 });
  const target = '1.0.0-edge-update-test.1';
  await assert.rejects(run(process.execPath, [helper, repo], {
    env: { ...env, IGNORE_ROLLBACK: '1' }, timeout: 80_000,
  }), error => {
    assert.match(error.stderr, /binary back to .*expected 1\.0\.0, got 1\.0\.0-edge-update-test\.1/);
    assert.doesNotMatch(error.stdout, /PASS|\[edge-result\]/);
    return true;
  });
  const markers = stdout.split(/\r?\n/).filter(line => line.startsWith('[edge-result] '));
  assert.equal(markers.length, 1);
  assert.deepEqual(JSON.parse(markers[0].slice('[edge-result] '.length)), { target, stages: [
    { stage: 'installed', version: '1.0.0' }, { stage: 'previous', version: '1.0.0' },
    { stage: 'upgraded', version: target }, { stage: 'rolledBack', version: '1.0.0' },
  ] });
  assert.equal(readFileSync(join(cli, 'package.json'), 'utf8'), manifest);
  assert.deepEqual(readdirSync(env.EDGE_UPDATE_SCRATCH), []);
});

test('anonymous cold install runs a scoped CLI with an upstream dependency', { timeout: 90_000 }, async t => {
  const calls = [];
  const upstream = createServer((req, res) => {
    const path = decodeURIComponent(req.url);
    calls.push(path);
    if (path === '/dependency.tgz') return res.end(tarball);
    const name = path.slice(1);
    if (!['edge-fixture', '@origintrail-official/dkg'].includes(name)) {
      res.writeHead(404);
      return res.end();
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name, 'dist-tags': { latest: '1.0.0' }, versions: {
      '1.0.0': { name, version: '1.0.0', dist: { tarball: uplink + 'dependency.tgz' } },
    } }));
  });
  const uplink = `http://127.0.0.1:${await listen(upstream)}/`;
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const { root, url, env } = await registry(t, uplink, upstream.address().port);
  const dep = join(root, 'dependency');
  const cliDir = join(root, 'cli');
  mkdirSync(dep);
  mkdirSync(cliDir);
  writeFileSync(join(dep, 'package.json'), JSON.stringify({ name: 'edge-fixture', version: '1.0.0' }));
  await run('npm', ['pack', '--ignore-scripts'], { cwd: dep, env, timeout: 10000 });
  const tarball = readFileSync(join(dep, 'edge-fixture-1.0.0.tgz'));
  const missing = await fetch(url + '@origintrail-official%2Fdkg');
  assert.equal(missing.status, 404, await missing.text());
  assert.deepEqual(calls, []);
  const publish = async name => {
    writeFileSync(join(cliDir, 'edge-probe.cjs'), '#!/usr/bin/env node\nconsole.log(require("edge-fixture/package.json").version);\n');
    writeFileSync(join(cliDir, 'package.json'), JSON.stringify({
      name, version: '1.0.0', files: ['edge-probe.cjs'], bin: { 'edge-probe': './edge-probe.cjs' },
      dependencies: { 'edge-fixture': '1.0.0' },
    }));
    return run('npm', ['publish', '--registry', url, '--access', 'public', '--ignore-scripts'],
      { cwd: cliDir, env, timeout: 15_000 });
  };
  await publish('@origintrail-official/edge-probe');
  const prefix = join(root, 'consumer');
  const install = async (destination, registryEnv) => {
    const result = await run('npm', ['install', '--loglevel=http', '-g', '--prefix', destination, '--no-audit',
      '--no-fund', '--ignore-scripts', '--cache', join(destination, 'cold'), '@origintrail-official/edge-probe@1.0.0'],
    { cwd: root, env: registryEnv, timeout: 20_000 });
    return result.stderr;
  };
  const requested = (log, registryUrl) => log.includes('GET 200 ' + registryUrl + 'edge-fixture ');
  const log = await install(prefix, env);
  assert.ok(requested(log, url), log);
  const cli = await run(join(prefix, 'bin/edge-probe'), [], { cwd: root, env, timeout: 5000 });
  assert.equal(cli.stdout.trim(), '1.0.0');
  assert.ok(calls.includes('/edge-fixture'));
  assert.ok(calls.includes('/dependency.tgz'));
  const bypass = await install(join(root, 'direct'), { ...env, NPM_CONFIG_REGISTRY: uplink });
  assert.ok(requested(bypass, uplink), bypass);
  assert.ok(!requested(bypass, url), bypass);
  assert.ok(calls.every(path => !path.includes('@origintrail-official')));
  await assert.rejects(publish('edge-unrelated-probe'), /E40[13]|40[13] (Unauthorized|Forbidden)/);
  assert.equal((await fetch(url + 'edge-unrelated-probe')).status, 404);
});

test('cancelling a proxied download releases upstream and allows a full retry', { timeout: 25_000 }, async t => {
  const name = 'edge-stream';
  const path = name + '/-/' + name + '-1.0.0.tgz';
  const bytes = Buffer.alloc(128 * 1024, 42);
  const disconnected = Promise.withResolvers();
  let attempts = 0;
  const upstream = createServer((req, res) => {
    if (req.url === '/' + path) {
      res.setHeader('content-length', bytes.length);
      if (++attempts > 1) return res.end(bytes);
      res.once('close', () => disconnected.resolve());
      res.write(bytes.subarray(0, 8192));
      return;
    }
    if (req.url !== '/' + name) return res.writeHead(404).end();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name, 'dist-tags': { latest: '1.0.0' }, versions: {
      '1.0.0': { name, version: '1.0.0', dist: { tarball: uplink + path } },
    } }));
  });
  const uplink = 'http://127.0.0.1:' + await listen(upstream) + '/';
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const { url } = await registry(t, uplink);
  const metadata = await (await fetch(url + name)).json();
  const tarball = metadata.versions['1.0.0'].dist.tarball;
  assert.equal(tarball, url + path);
  const download = await fetch(tarball);
  const reader = download.body.getReader();
  assert.equal((await reader.read()).done, false);
  await reader.cancel();
  await disconnected.promise;
  const retry = await fetch(tarball);
  assert.equal(retry.status, 200);
  assert.deepEqual(Buffer.from(await retry.arrayBuffer()), bytes);
  assert.equal(attempts, 2);
});

test('stage stdin reaches EOF and both output streams are captured', async () => {
  const result = await runStage(process.execPath, ['-e', `process.stdin.on('end', () => {
    console.log('finished');
    console.error('diagnostic');
  }).resume()`], { signal: new AbortController().signal, timeoutMs: 3000 });
  assert.equal(result.stdout.trim(), 'finished');
  assert.equal(result.stderr.trim(), 'diagnostic');
});
});
