import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  const file = join(root, 'registry.yaml');
  const rc = join(root, '.npmrc');
  const bind = execFileSync('bash', ['-ec', `
    source "$1"
    bind="$(edge_registry_bind "$3")"
    render_edge_registry "$2" "$bind" "$4" "$5" "$6"
    printf '%s' "$bind"
  `, 'test', helper, root, String(port), file, rc, uplink], { encoding: 'utf8' });
  return { root, bind, url: 'http://' + bind + '/', file, rc, config: parse(readFileSync(file, 'utf8')) };
}

function launch(binary, { root, bind, file, url }, env) {
  const child = spawn('bash', ['-ec', 'source "$1"; launch_edge_registry "$2" "$3" "$4"',
    'test', helper, binary, bind, file], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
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
  await assert.rejects(launch('/no/such/verdaccio', fixture, { PATH: process.env.PATH }).ready(), /no\/such\/verdaccio/);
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

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('anonymous cold install fetches only the third-party tarball from the local upstream', { timeout: 90_000, skip: !process.env.EDGE_VERDACCIO_BIN && 'Set EDGE_VERDACCIO_BIN to run the pinned integration fixture' }, async t => {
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
  const fixture = render(port, uplink);
  const { root, url, rc } = fixture;
  let registry;
  t.after(async () => {
    await registry?.owner.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const env = { PATH: process.env.PATH, HOME: root, NO_PROXY: '*', npm_config_userconfig: rc,
    npm_config_cache: join(root, 'cache'), npm_config_fetch_retries: '0' };
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'edge-fixture', version: '1.0.0' }));
  await run('npm', ['pack', '--ignore-scripts'], { cwd: root, env });
  const tarball = readFileSync(join(root, 'edge-fixture-1.0.0.tgz'));
  registry = launch(process.env.EDGE_VERDACCIO_BIN, fixture, env);
  await registry.ready();
  const missing = await fetch(url + '@origintrail-official%2Fdkg');
  assert.equal(missing.status, 404);
  assert.deepEqual(calls, []);
  await run('npm', ['install', '--prefix', join(root, 'consumer'), '--no-audit', '--no-fund', '--ignore-scripts',
    '--cache', join(root, 'cold'), 'edge-fixture@1.0.0'], { cwd: root, env, timeout: 20_000 });
  assert.equal(JSON.parse(readFileSync(join(root, 'consumer/node_modules/edge-fixture/package.json'))).version, '1.0.0');
  assert.ok(calls.includes('/edge-fixture'));
  assert.ok(calls.includes('/dependency.tgz'));
  assert.ok(calls.every(path => !path.includes('@origintrail-official')));
  const publish = async name => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name, version: '1.0.0', files: [] }));
    return run('npm', ['publish', '--registry', url, '--access', 'public', '--ignore-scripts'],
      { cwd: root, env, timeout: 15_000 });
  };
  await publish('@origintrail-official/edge-probe');
  assert.equal((await fetch(url + '@origintrail-official%2Fedge-probe')).status, 200);
  await assert.rejects(publish('edge-unrelated-probe'), /E40[13]|40[13] (Unauthorized|Forbidden)/);
  assert.equal((await fetch(url + 'edge-unrelated-probe')).status, 404);
});
