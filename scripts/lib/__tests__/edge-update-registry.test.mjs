import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { startRegistry, configureRegistry, prepareBinary, workspaceBinary } from '../edge-update-registry.mjs';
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
  assert.equal(prepare({}), workspaceBinary);
  writeFileSync(join(root, 'npm'), `#!/bin/sh
set -eu
grep -qx 'bin-links=true' "$npm_config_userconfig"
while [ "$1" != "--prefix" ]; do shift; done
prefix="$2"
shift 2
[ "$4" = "verdaccio@6.11.5" ]
mkdir -p "$prefix/node_modules/.bin"
printf '#!/bin/sh\\necho prepared\\n' > "$prefix/node_modules/.bin/verdaccio"
chmod +x "$prefix/node_modules/.bin/verdaccio"
`, { mode: 0o755 });
  const binary = prepare({ VERDACCIO_VERSION: '6.11.5' });
  assert.equal(binary, join(root, 'registry-override/node_modules/.bin/verdaccio'));
  assert.equal((await run(binary)).stdout.trim(), 'prepared');
  assert.equal(prepare({ EDGE_VERDACCIO_BIN: binary, VERDACCIO_VERSION: 'unused' }), binary);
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
    npm_config_userconfig: join(root, '.npmrc'), npm_config_cache: join(root, 'cache'), npm_config_fetch_retries: '0' };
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

// Exercise the actual entry point without modifying the checkout's CLI manifest.
// Stop at the first publish and inspect the environment inherited by npm.
for (const interrupt of [false, true]) {
  test(`shell registry handoff and cleanup (interrupt during pack: ${interrupt})`, { timeout: 25_000 }, async t => {
    const repo = scratch(t);
    const scripts = join(repo, 'scripts');
    const pkg = join(repo, 'packages/cli');
    mkdirSync(join(scripts, 'lib'), { recursive: true });
    mkdirSync(join(pkg, 'dist'), { recursive: true });
    for (const file of ['devnet-test-edge-update.sh', 'lib/edge-update-stages.sh', 'lib/edge-update-registry.mjs']) {
      copyFileSync(resolve(dirname(shell), file), join(scripts, file));
    }
    symlinkSync(resolve(dirname(shell), 'testing'), join(scripts, 'testing'), 'dir');
    symlinkSync(resolve(dirname(shell), '../node_modules'), join(repo, 'node_modules'), 'dir');
    const manifest = JSON.stringify({ name: '@origintrail-official/dkg', version: '1.0.0' });
    writeFileSync(join(pkg, 'package.json'), manifest);
    writeFileSync(join(pkg, 'dist/cli.js'), '');
    const marker = join(repo, 'pack-started');
    const receipt = join(repo, 'npm-observed');
    writeFileSync(join(repo, 'pnpm'), `#!/bin/sh
set -eu
version=$(node -p 'require("./package.json").version')
if [ "$INTERRUPT" = true ] && [ "$version" != 1.0.0 ]; then
  touch "$MARKER"
  exec sleep 30
fi
mkdir -p package
cp package.json package/
tar -czf "$3/origintrail-official-dkg-$version.tgz" package
`, { mode: 0o755 });
    writeFileSync(join(repo, 'npm'), `#!/bin/sh
set -eu
[ "$1" = publish ] && [ "$3" = "$NPM_CONFIG_REGISTRY" ] || exit 10
grep -Fx "registry=$NPM_CONFIG_REGISTRY" "$NPM_CONFIG_USERCONFIG"
curl -fsS "$NPM_CONFIG_REGISTRY-/ping"
printf %s "$NPM_CONFIG_REGISTRY" > "$RECEIPT"
exit 42
`, { mode: 0o755 });
    const port = await freePort();
    const url = 'http://127.0.0.1:' + port + '/';
    const env = { PATH: repo + ':' + process.env.PATH, HOME: repo, VERDACCIO_PORT: String(port), NO_PROXY: '*',
      EDGE_UPDATE_SCRATCH: join(repo, 'work'), MARKER: marker, RECEIPT: receipt, INTERRUPT: String(interrupt) };
    const task = run('bash', [join(scripts, 'devnet-test-edge-update.sh')], { env, timeout: 18_000 });
    const result = task.catch(error => error);
    if (interrupt) {
      for (let i = 0; i < 200 && task.child.exitCode === null; i++) {
        try { readFileSync(marker); break; } catch { await delay(50); }
      }
      task.child.kill('SIGTERM');
    }
    const failure = await result;
    assert.ok(Number.isInteger(failure.code) && failure.code !== 0, failure.stderr || failure.stdout);
    if (interrupt) readFileSync(marker);
    else assert.equal(readFileSync(receipt, 'utf8'), url);
    assert.equal(readFileSync(join(pkg, 'package.json'), 'utf8'), manifest);
    await assert.rejects(fetch(url + '-/ping', { signal: AbortSignal.timeout(1000) }),
      error => error.cause?.code === 'ECONNREFUSED');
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
  const bypass = await install(join(root, 'direct'), { ...env, npm_config_registry: uplink });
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
