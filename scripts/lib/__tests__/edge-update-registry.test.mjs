import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { copyFileSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Writable } from 'node:stream';
import { runOwnedCommand } from '../../testing/owned-process.mjs';
import { runStages, startRegistry, configureRegistry, prepareBinary, workspaceBinary } from '../edge-update-registry.mjs';
import test from 'node:test';
import { parse } from 'yaml';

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
while [ "$1" != "--prefix" ]; do shift; done
prefix="$2"
shift 2
[ "$4" = "verdaccio@6.11.5" ]
mkdir -p "$prefix/node_modules/.bin"
printf '#!/bin/sh\\necho prepared\\n' > "$prefix/node_modules/.bin/verdaccio"
chmod +x "$prefix/node_modules/.bin/verdaccio"
`, { mode: 0o755 });
  const binary = await prepare({ VERDACCIO_VERSION: '6.11.5' });
  assert.equal(binary, join(root, 'registry-override/node_modules/.bin/verdaccio'));
  assert.equal((await run(binary)).stdout.trim(), 'prepared');
  assert.equal(await prepare({ EDGE_VERDACCIO_BIN: binary, VERDACCIO_VERSION: 'unused' }), binary);
});

test('the local scope has no uplink and unrelated publishing requires login', t => {
  const root = scratch(t);
  const { rc, bind, url, file } = configureRegistry(root, 54873);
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
  return fixture;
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
const server = createServer((req,res) => res.end('{}'));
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

function running(pid) {
  // kill(pid, 0) succeeds for exited grandchildren waiting to be reaped by PID 1.
  const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  if (ps.error) throw ps.error;
  if (ps.status === 1 && !ps.stdout.trim() && !ps.stderr.trim()) return false;
  assert.equal(ps.status, 0, ps.stderr);
  return !ps.stdout.trim().startsWith('Z');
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
  const command = runOwnedCommand('slow', 'sh', ['-c', 'trap "" TERM; echo $$ > "$1"; exec sleep 30', 'sh', marker],
    {}, undefined, 1000);
  const rejection = assert.rejects(command, /timed out/);
  for (let i = 0; i < 60 && !readdirSync(root).includes('running'); i++) await delay(10);
  const pid = Number(readFileSync(marker, 'utf8'));
  assert.ok(running(pid));
  await rejection;
  await assertGone(pid);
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
      start: async () => ({ owner }), exercise: async () => { log.write('entry'); },
    }), failStop ? /stop failed/ : /log unavailable/);
    assert.equal(stopped, true);
    assert.equal(log.closed, true);
    assert.equal(readdirSync(parent).length, failStop ? 1 : 0);
  });
}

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

async function interruptWorker(t, task, marker, interrupt = () => task.child.kill('SIGTERM')) {
  let pid;
  for (let i = 0; i < 200 && task.child.exitCode === null; i++) {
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

// Publish both versions from a tiny fake workspace, then stop before the global install.
for (const interrupt of [false, 'v1', 'v2', 'registry-exit']) {
  test(`shell registry handoff and cleanup (interrupt during pack: ${interrupt})`, { timeout: 45_000 }, async t => {
    const repo = scratch(t);
    const scripts = join(repo, 'scripts');
    const pkg = join(repo, 'packages/cli');
    mkdirSync(join(scripts, 'lib'), { recursive: true });
    mkdirSync(join(pkg, 'dist'), { recursive: true });
    for (const file of ['devnet-test-edge-update.sh', 'lib/edge-update-stages.mjs', 'lib/edge-update-registry.mjs']) {
      copyFileSync(resolve(dirname(shell), file), join(scripts, file));
    }
    writeFileSync(join(repo, 'package.json'), '{"private": true}');
    symlinkSync(resolve(dirname(shell), 'lib/release-policy.mjs'), join(scripts, 'lib/release-policy.mjs'));
    for (const [dir, manifest] of [
      ['private', { name: '@origintrail-official/internal', private: true }],
      ['outside', { name: 'not-our-package' }],
    ]) {
      mkdirSync(join(repo, 'packages', dir));
      writeFileSync(join(repo, 'packages', dir, 'package.json'), JSON.stringify(manifest));
    }
    symlinkSync(resolve(dirname(shell), 'testing'), join(scripts, 'testing'), 'dir');
    symlinkSync(resolve(dirname(shell), '../node_modules'), join(repo, 'node_modules'), 'dir');
    const manifest = JSON.stringify({ name: '@origintrail-official/dkg', version: '1.0.0', dependencies: { fixture: '1.2.3' } });
    writeFileSync(join(pkg, 'package.json'), manifest);
    writeFileSync(join(pkg, 'dist/cli.js'), '');
    const marker = join(repo, 'pack-started');
    const receipt = join(repo, 'npm-observed');
    writeFileSync(join(repo, 'pnpm'), `#!/bin/sh
set -eu
version=$(node -p 'require("./package.json").version')
[ "$PWD" -ef "$CLI_DIR" ] || exit 88
if [ "$INTERRUPT" = v1 ] || [ "$INTERRUPT" = registry-exit ]; then
  trap '' TERM
  echo $$ > "$MARKER"
  exec sleep 30
fi
EDGE_UPDATE_SCRATCH=$(dirname "$3")
mkdir -p "$EDGE_UPDATE_SCRATCH/v1/package"
cp -R package.json dist "$EDGE_UPDATE_SCRATCH/v1/package/"
tar -czf "$3" -C "$EDGE_UPDATE_SCRATCH/v1" package
`, { mode: 0o755 });
    writeFileSync(join(repo, 'tar'), `#!/bin/sh
set -eu
if [ "$INTERRUPT" = v2 ] && [ "$1" = -czf ] && [ "$4" -ef "$PWD/cli-v2" ]; then
  trap '' TERM
  echo $$ > "$MARKER"
  exec sleep 30
fi
exec "$REAL_TAR" "$@"
`, { mode: 0o755 });
    writeFileSync(join(repo, 'npm'), `#!/bin/sh
set -eu
EDGE_UPDATE_SCRATCH=$(dirname "$NPM_CONFIG_CACHE")
EDGE_REGISTRY_URL=$NPM_CONFIG_REGISTRY
if [ "$1" = publish ]; then
  [ "$3" = "$NPM_CONFIG_REGISTRY" ]
  [ "$("$REAL_NPM" config get registry)" = "$EDGE_REGISTRY_URL" ]
  [ "$("$REAL_NPM" config get prefix)" = "$EDGE_UPDATE_SCRATCH/npm-global" ]
  [ "$("$REAL_NPM" config get userconfig)" = "$EDGE_UPDATE_SCRATCH/.npmrc" ]
  [ "$("$REAL_NPM" config get cache)" = "$EDGE_UPDATE_SCRATCH/cache" ]
  cmp "$CHECKOUT" "$SNAPSHOT"
  tar -xOf "$4" package/package.json | node -e 'const p = JSON.parse(require("fs").readFileSync(0)); if (p.dependencies.fixture !== "1.2.3") process.exit(1)'
  tar -tzf "$4" | grep -q package/dist/cli.js
  exec "$REAL_NPM" "$@"
fi
[ "$1" = install ]
curl -fsS "$EDGE_REGISTRY_URL"@origintrail-official%2Fdkg > "$RECEIPT"
exit 42
`, { mode: 0o755 });
    const port = await freePort();
    const url = 'http://127.0.0.1:' + port + '/';
    const snapshot = join(repo, 'manifest-snapshot');
    writeFileSync(snapshot, manifest);
    const env = { PATH: repo + ':' + process.env.PATH, HOME: repo, VERDACCIO_PORT: String(port), NO_PROXY: '*',
      CLI_DIR: pkg, REAL_TAR: (await run('sh', ['-c', 'command -v tar'])).stdout.trim(),
      REAL_NPM: (await run('sh', ['-c', 'command -v npm'])).stdout.trim(), CHECKOUT: join(pkg, 'package.json'),
      SNAPSHOT: snapshot, npm_config_registry: 'http://127.0.0.1:1/', npm_config_prefix: join(repo, 'wrong-prefix'),
      npm_config_userconfig: join(repo, 'wrong-userconfig'), npm_config_cache: join(repo, 'wrong-cache'),
      EDGE_UPDATE_SCRATCH: join(repo, 'work'), MARKER: marker, RECEIPT: receipt, INTERRUPT: String(interrupt) };
    if (interrupt) {
      Object.assign(env, { EDGE_VERDACCIO_BIN: registryWrapper(repo), PIDS: join(repo, 'pids'),
        QUIT: join(repo, 'quit'), RETIRING: join(repo, 'retiring') });
    }
    for (let attempt = 0; attempt < (interrupt ? 1 : 2); attempt++) {
      rmSync(receipt, { force: true });
      const task = run('bash', [join(scripts, 'devnet-test-edge-update.sh')], { env, timeout: 18_000 });
      const result = task.catch(error => error);
      if (interrupt) await interruptWorker(t, task, marker, async () => {
        assert.equal(readFileSync(env.CHECKOUT, 'utf8'), manifest);
        if (interrupt === 'registry-exit') {
          writeFileSync(env.QUIT, 'stop');
          return;
        }
        task.child.kill('SIGTERM');
        for (let i = 0; i < 200 && !readdirSync(repo).includes('retiring'); i++) await delay(10);
        assert.equal(readFileSync(env.RETIRING, 'utf8'), 'received');
        assert.ok(task.child.kill('SIGTERM'));
      });
      const failure = await result;
      assert.ok(Number.isInteger(failure.code) && failure.code !== 0, failure.stderr || failure.stdout);
      if (!interrupt) {
        assert.match(failure.stdout, /verdaccio knows CLI v1 \+ v2/, failure.stderr);
        const tags = JSON.parse(readFileSync(receipt, 'utf8'))['dist-tags'];
        assert.equal(tags.latest, '1.0.0');
        assert.equal(tags['edge-update-test'], '1.0.0-edge-update-test.1');
      } else if (interrupt === 'registry-exit') {
        assert.match(failure.stderr, /Verdaccio quit during the edge update/);
        for (const pid of JSON.parse(readFileSync(env.PIDS))) await assertGone(pid);
      }
      assert.equal(readFileSync(env.CHECKOUT, 'utf8'), manifest);
      assert.deepEqual(readdirSync(env.EDGE_UPDATE_SCRATCH), []);
      await assert.rejects(fetch(url + '-/ping', { signal: AbortSignal.timeout(1000) }),
        error => error.cause?.code === 'ECONNREFUSED');
    }
  });
}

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
