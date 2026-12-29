// Usage: node smoke-rehearsal.mjs <server.json>
// Runs the release's npm checks (promotion.mjs check, then smoke.mjs with the
// real npx) for a listing whose version is not on npm. A stub npm registry on
// localhost serves a small MCP server, the tests' raw-reply.mjs, under the
// listed name and version. The checks run in a folder that holds that package
// unbuilt, as the release job's checkout does. Pull requests run this, so the
// release job is not the first to use npx on a clean runner.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readReleaseTarget } from './manifest.mjs';

const [file] = process.argv.slice(2);
if (!file) {
  console.error('usage: node smoke-rehearsal.mjs <server.json>');
  process.exit(2);
}
const { identifier, version } = readReleaseTarget(file);
const promotion = fileURLToPath(new URL('./promotion.mjs', import.meta.url));
const smoke = fileURLToPath(new URL('./smoke.mjs', import.meta.url));

const scratch = mkdtempSync(join(tmpdir(), 'dkg-mcp-rehearsal-'));
const stub = createServer();
try {
  const source = join(scratch, 'package');
  mkdirSync(source);
  const manifest = { name: identifier, version, type: 'module', bin: { 'dkg-mcp': 'server.mjs' } };
  writeFileSync(join(source, 'package.json'), JSON.stringify(manifest));
  const server = readFileSync(new URL('../../test/fixtures/mcp-registry/raw-reply.mjs', import.meta.url), 'utf8');
  writeFileSync(join(source, 'server.mjs'), `#!/usr/bin/env node\n${server}`);
  const pack = spawnSync('npm pack', { cwd: source, shell: true, encoding: 'utf8' });
  const packed = readdirSync(source).find((name) => name.endsWith('.tgz'));
  if (pack.status !== 0 || !packed) throw new Error(`npm pack failed: ${pack.stderr}`);
  const tarball = readFileSync(join(source, packed));

  // What a checkout of the released version holds: the same name and version,
  // without the built program.
  const checkout = join(scratch, 'checkout');
  mkdirSync(checkout);
  writeFileSync(join(checkout, 'package.json'), JSON.stringify({ ...manifest, bin: { 'dkg-mcp': 'dist/index.js' } }));

  /** @type {string[]} */
  const served = [];
  stub.on('request', (req, res) => {
    const base = `http://${req.headers.host}`;
    const path = decodeURIComponent(req.url ?? '');
    served.push(path);
    if (path === '/package.tgz') return res.end(tarball);
    res.setHeader('content-type', 'application/json');
    if (path === `/-/package/${identifier}/dist-tags`) return res.end(JSON.stringify({ latest: version }));
    if (path === `/${identifier}`) {
      const dist = { tarball: `${base}/package.tgz`, integrity: `sha512-${createHash('sha512').update(tarball).digest('base64')}` };
      return res.end(JSON.stringify({ name: identifier, 'dist-tags': { latest: version }, versions: { [version]: { ...manifest, dist } } }));
    }
    res.statusCode = 404;
    return res.end('{}');
  });
  stub.listen(0, '127.0.0.1');
  await once(stub, 'listening');
  const { port } = /** @type {import('node:net').AddressInfo} */ (stub.address());

  for (const [script, ...args] of [[promotion, 'check', resolve(file)], [smoke, resolve(file)]]) {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: checkout,
      env: { ...process.env, npm_config_registry: `http://127.0.0.1:${port}/`, npm_config_cache: join(scratch, 'cache') },
      stdio: 'inherit',
      timeout: 120_000,
    });
    const [status] = await once(child, 'close');
    if (status !== 0) throw new Error(`${script} failed (${status})`);
  }
  if (!served.includes('/package.tgz')) throw new Error('npx did not install the package from the stub registry');
  console.log('OK the release npm checks work on this machine');
} finally {
  stub.close();
  rmSync(scratch, { recursive: true, force: true });
}
