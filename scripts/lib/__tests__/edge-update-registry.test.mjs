import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { parse } from 'yaml';

const helper = fileURLToPath(new URL('../edge-update-registry.sh', import.meta.url));
const run = promisify(execFile);

function render(t, port, uplink = '') {
  const root = mkdtempSync(join(tmpdir(), 'edge-registry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [bind, url, version, file, rc] = execFileSync('bash', ['-ec', `
    source "$1"
    render_edge_registry "$2" "$3"
    printf '%s\\n' "$EDGE_REGISTRY_BIND" "$EDGE_REGISTRY_URL" "$VERDACCIO_VERSION" "$VERDACCIO_CONFIG" "$NPMRC"
  `, 'test', helper, root, uplink], {
    env: { PATH: process.env.PATH, VERDACCIO_PORT: String(port) }, encoding: 'utf8',
  }).trim().split('\n');
  return { root, bind, url, version, file, rc, config: parse(readFileSync(file, 'utf8')) };
}

test('the local scope has no uplink and unrelated publishing requires login', t => {
  const { config, rc, bind, url } = render(t, 54873);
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
  assert.match(config.packages['**'].publish, /\$authenticated$/);
});

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('anonymous cold install fetches only the third-party tarball from the local upstream', { timeout: 120_000 }, async t => {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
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
  const { root, bind, url, version, file, rc } = render(t, port, uplink);
  const env = { PATH: process.env.PATH, HOME: root, NO_PROXY: '*', npm_config_userconfig: rc,
    npm_config_cache: join(root, 'cache'), npm_config_fetch_retries: '0' };
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'edge-fixture', version: '1.0.0' }));
  await run('npm', ['pack', '--ignore-scripts'], { cwd: root, env });
  const tarball = readFileSync(join(root, 'edge-fixture-1.0.0.tgz'));
  const { stdout } = await run('npx', ['-y', '--package', `verdaccio@${version}`, '-c', 'command -v verdaccio'], { timeout: 80_000 });
  const child = spawn(stdout.trim(), ['--listen', bind, '--config', file], { cwd: root, env, stdio: 'ignore' });
  const stopped = once(child, 'exit');
  t.after(async () => { child.kill(); await stopped; });
  let ready = false;
  for (let i = 0; i < 100; i++) {
    assert.equal(child.exitCode, null, 'Verdaccio stopped before becoming ready');
    const ping = await fetch(url + '-/ping', { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (ping?.ok) { ready = true; break; }
    await delay(100);
  }
  assert.ok(ready, 'Registry did not become ready');
  const missing = await fetch(url + '@origintrail-official%2Fdkg');
  assert.equal(missing.status, 404);
  assert.deepEqual(calls, []);
  await run('npm', ['install', '--prefix', join(root, 'consumer'), '--no-audit', '--no-fund', '--ignore-scripts',
    '--cache', join(root, 'cold'), 'edge-fixture@1.0.0'], { cwd: root, env, timeout: 20_000 });
  assert.equal(JSON.parse(readFileSync(join(root, 'consumer/node_modules/edge-fixture/package.json'))).version, '1.0.0');
  assert.ok(calls.includes('/edge-fixture'));
  assert.ok(calls.includes('/dependency.tgz'));
  assert.ok(calls.every(path => !path.includes('@origintrail-official')));
});
