import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ownProcess } from '../../testing/owned-process.mjs';
import test from 'node:test';
import { parse } from 'yaml';

const helper = fileURLToPath(new URL('../edge-update-registry.sh', import.meta.url));
const run = promisify(execFile);

function render(port, uplink = '') {
  const root = mkdtempSync(join(tmpdir(), 'edge-registry-'));
  const [bind, url, file, rc, binary] = execFileSync('bash', ['-ec', `
    source "$1"
    render_edge_registry "$2" "$3" "$4"
    printf '%s\\n' "$EDGE_REGISTRY_BIND" "$EDGE_REGISTRY_URL" "$VERDACCIO_CONFIG" "$NPMRC" "$(edge_registry_bin "$2")"
  `, 'test', helper, root, String(port), uplink], { encoding: 'utf8', env: { PATH: process.env.PATH } }).trimEnd().split('\n');
  return { root, bind, url, file, rc, binary, config: parse(readFileSync(file, 'utf8')) };
}

function launch({ root, bind, file, url }, env) {
  const child = spawn('bash', ['-ec', 'source "$1"; launch_edge_registry "$2" "$3" "$4"',
    'test', helper, root, bind, file], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const owner = ownProcess(child, { label: 'Edge registry' });
  return { owner, ready: () => owner.ready(async ({ signal }) => {
    try {
      await run('bash', ['-ec', 'source "$1"; edge_registry_ready "$2"', 'test', helper, url], { signal });
      return true;
    } catch { return undefined; }
  }, { timeoutMs: 15_000 }) };
}

test('an early registry exit includes stderr', async t => {
  const fixture = render(0);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  await assert.rejects(launch(fixture, { PATH: process.env.PATH, EDGE_VERDACCIO_BIN: '/no/such/verdaccio' }).ready(), /no\/such\/verdaccio/);
});

test('the local scope has no uplink and unrelated publishing requires login', t => {
  const { root, config, rc, bind, url } = render(54873);
  t.after(() => rmSync(root, { recursive: true, force: true }));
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

async function startRegistry(t, uplink, firstPort) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const probe = createServer();
    let port;
    try {
      port = await listen(probe, attempt === 0 ? firstPort : 0);
    } catch (error) {
      if (error.code === 'EADDRINUSE') continue;
      throw error;
    }
    const fixture = render(port, uplink);
    const { root, rc, binary } = fixture;
    const remove = () => rmSync(root, { recursive: true, force: true });
    const env = { PATH: process.env.PATH, HOME: root, NO_PROXY: '*', npm_config_update_notifier: 'false', npm_config_userconfig: rc,
      npm_config_cache: join(root, 'cache'), npm_config_fetch_retries: '0' };
    await new Promise(resolve => probe.close(resolve));
    const registry = launch(fixture, env);
    try {
      await registry.ready();
    } catch (error) {
      await registry.owner.stop();
      remove();
      if (/EADDRINUSE|address already in use/i.test(error.message)) continue;
      throw error;
    }
    t.after(async () => { try { await registry.owner.stop(); } finally { remove(); } });
    assert.equal(binary, fileURLToPath(new URL('../../../node_modules/.bin/verdaccio', import.meta.url)));
    assert.notEqual(port, firstPort);
    return { ...fixture, env };
  }
  throw new Error('Could not bind the test registry after five attempts');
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
  const { root, url, env } = await startRegistry(t, uplink, upstream.address().port);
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
  await run('npm', ['install', '-g', '--prefix', prefix, '--no-audit', '--no-fund', '--ignore-scripts',
    '--cache', join(root, 'cold'), '@origintrail-official/edge-probe@1.0.0'], { cwd: root, env, timeout: 20_000 });
  const cli = await run(join(prefix, 'bin/edge-probe'), [], { cwd: root, env, timeout: 5000 });
  assert.equal(cli.stdout.trim(), '1.0.0');
  assert.ok(calls.includes('/edge-fixture'));
  assert.ok(calls.includes('/dependency.tgz'));
  assert.ok(calls.every(path => !path.includes('@origintrail-official')));
  await assert.rejects(publish('edge-unrelated-probe'), /E40[13]|40[13] (Unauthorized|Forbidden)/);
  assert.equal((await fetch(url + 'edge-unrelated-probe')).status, 404);
});
