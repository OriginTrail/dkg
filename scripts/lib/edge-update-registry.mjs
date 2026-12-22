// SPDX-License-Identifier: Apache-2.0
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { ownProcess } from '../testing/owned-process.mjs';

export const workspaceBinary = fileURLToPath(new URL('../../node_modules/.bin/verdaccio', import.meta.url));

export function prepareBinary(root, env) {
  if (env.EDGE_VERDACCIO_BIN) return resolve(env.EDGE_VERDACCIO_BIN);
  if (!env.VERDACCIO_VERSION) return workspaceBinary;
  const prefix = resolve(root, 'registry-override');
  execFileSync('npm', ['install', '--registry=https://registry.npmjs.org/', '--prefix', prefix,
    '--ignore-scripts', '--no-fund', '--no-audit', 'verdaccio@' + env.VERDACCIO_VERSION],
  { env, timeout: 60_000, killSignal: 'SIGKILL', stdio: ['ignore', 2, 2] });
  return join(prefix, 'node_modules/.bin/verdaccio');
}

export function configureRegistry(root, port, uplink = 'https://registry.npmjs.org/') {
  const bind = '127.0.0.1:' + port;
  const url = 'http://' + bind + '/';
  const file = join(root, 'verdaccio-config.yaml');
  const rc = join(root, '.npmrc');
  const storage = join(root, 'verdaccio-storage');
  mkdirSync(storage, { recursive: true });
  const config = {
    storage,
    auth: { htpasswd: { file: join(root, 'htpasswd'), max_users: -1 } },
    uplinks: { npmjs: { url: uplink } },
    packages: {
      '@origintrail-official/*': { access: '$anonymous', publish: '$anonymous', unpublish: '$anonymous' },
      '**': { proxy: 'npmjs', access: '$anonymous', publish: '$authenticated' },
    },
    log: { type: 'stdout', format: 'pretty', level: 'warn' },
  };
  writeFileSync(file, stringify(config));
  writeFileSync(rc, 'registry=' + url + '\n//' + bind + '/:_authToken=anon-token-for-verdaccio\n@origintrail-official:registry=' + url + '\n');
  return { bind, url, file, rc, config };
}

async function bindPort(port) {
  const probe = createServer();
  probe.listen(port, '127.0.0.1');
  await once(probe, 'listening');
  const chosen = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return chosen;
}

export async function startRegistry({ root, env, uplink, binary = workspaceBinary, port = 0, firstPort, signal, log }) {
  for (let i = 0; i < 5; i++) {
    signal?.throwIfAborted();
    try {
      const chosen = await bindPort(port || (!i && firstPort) || 0);
      const settings = configureRegistry(root, chosen, uplink);
      signal?.throwIfAborted();
      const child = spawn(binary, ['--listen', settings.bind, '--config', settings.file],
        { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
      const owner = ownProcess(child, { label: 'Edge registry' });
      if (log) {
        child.stdout.pipe(log, { end: false });
        child.stderr.pipe(log, { end: false });
      }
      await owner.ready(async ({ signal }) => {
        try {
          const res = await fetch(settings.url + '-/ping', { signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) });
          await res.body?.cancel();
          if (res.ok) return true;
        } catch { /* The child is still starting. */ }
      }, { timeoutMs: 60_000, signal });
      return { ...settings, root, env, owner };
    } catch (error) {
      if (port || !/EADDRINUSE|address already in use/i.test(error.message)) throw error;
    }
  }
  throw new Error('Could not bind the test registry after five attempts');
}

async function runGate(root, binary, ready) {
  const controller = new AbortController();
  for (const event of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(event, () => controller.abort());
  const port = Number(process.env.VERDACCIO_PORT || 4873);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid VERDACCIO_PORT');
  const { owner, url } = await startRegistry({ root: resolve(root), port, binary,
    env: process.env, uplink: process.env.EDGE_REGISTRY_UPLINK || undefined, signal: controller.signal, log: process.stdout });
  try {
    if (controller.signal.aborted) return;
    controller.signal.addEventListener('abort', () => { void owner.stop(); }, { once: true });
    writeFileSync(ready + '.tmp', url + '\n');
    renameSync(ready + '.tmp', ready);
    await owner.closed;
    if (!controller.signal.aborted) throw new Error('Verdaccio quit during the edge update');
  } finally { await owner.stop(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , command, root, binary, ready] = process.argv;
  if (command === 'prepare') process.stdout.write(prepareBinary(root, process.env));
  else if (command === 'serve') await runGate(root, binary, ready);
  else throw new Error('Expected prepare or serve');
}
