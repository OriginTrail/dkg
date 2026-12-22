// SPDX-License-Identifier: Apache-2.0
import { execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { accessSync, constants, realpathSync, createWriteStream, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { finished } from 'node:stream/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { ownProcess } from '../testing/owned-process.mjs';

export const workspaceBinary = fileURLToPath(new URL('../../node_modules/.bin/verdaccio', import.meta.url));

export function prepareBinary(root, env) {
  let binary = env.EDGE_VERDACCIO_BIN ? resolve(env.EDGE_VERDACCIO_BIN) : workspaceBinary;
  if (!env.EDGE_VERDACCIO_BIN && env.VERDACCIO_VERSION) {
    const prefix = resolve(root, 'registry-override');
    const rc = resolve(root, 'override.npmrc');
    writeFileSync(rc, 'bin-links=true\n');
    execFileSync('npm', ['install', '--registry=https://registry.npmjs.org/', '--prefix', prefix,
      '--ignore-scripts', '--no-fund', '--no-audit', 'verdaccio@' + env.VERDACCIO_VERSION],
    { cwd: root, env: { ...env, NPM_CONFIG_USERCONFIG: rc, npm_config_userconfig: rc },
      timeout: 60_000, killSignal: 'SIGKILL', stdio: ['ignore', 2, 2] });
    binary = join(prefix, 'node_modules/.bin/verdaccio');
  }
  accessSync(binary, constants.X_OK);
  return binary;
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

export async function startRegistry({ root, env, uplink, binary = workspaceBinary, port, signal, log }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid VERDACCIO_PORT');
  signal?.throwIfAborted();
  const settings = configureRegistry(root, port, uplink);
  const child = spawn(binary, ['--listen', settings.bind, '--config', settings.file],
    { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const owner = ownProcess(child, { label: 'Edge registry' });
  let listening = false;
  // Verdaccio sends this on its own IPC channel only after listen succeeds.
  child.on('message', message => { if (message?.verdaccio_started === true) listening = true; });
  if (log) {
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
  }
  await owner.ready(async ({ signal }) => {
    if (!listening) return;
    try {
      const res = await fetch(settings.url + '-/ping', { signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) });
      await res.body?.cancel();
      if (res.ok) return true;
    } catch { /* Probe again until the owned listener serves HTTP. */ }
  }, { timeoutMs: 60_000, signal });
  return { ...settings, root, env, owner };
}

async function runGate(repo) {
  const controller = new AbortController();
  const { signal } = controller;
  for (const event of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(event, () => controller.abort());
  const custom = process.env.EDGE_UPDATE_SCRATCH;
  const root = custom ? resolve(custom) : mkdtempSync(join(tmpdir(), 'dkg-edge-update-'));
  mkdirSync(root, { recursive: true });
  const log = createWriteStream(join(root, 'verdaccio.log'));
  log.on('error', error => controller.abort(error));
  let registry, stages;
  try {
    const binary = prepareBinary(root, process.env);
    registry = await startRegistry({ root, port: Number(process.env.VERDACCIO_PORT || 4873), binary,
      env: process.env, uplink: process.env.EDGE_REGISTRY_UPLINK || undefined, signal, log });
    signal.throwIfAborted();
    const env = { ...process.env, EDGE_UPDATE_SCRATCH: root, EDGE_REGISTRY_URL: registry.url,
      NPM_CONFIG_REGISTRY: registry.url, NPM_CONFIG_USERCONFIG: registry.rc };
    for (const key of ['npm_config_registry', 'npm_config_userconfig', 'npm_config_prefix']) delete env[key];
    const child = spawn('bash', [join(repo, 'scripts/lib/edge-update-stages.sh')], {
      cwd: repo, env, detached: true, stdio: 'inherit',
    });
    stages = ownProcess(child, { label: 'Edge stages', kill: sig => {
      if (child.pid) try { process.kill(-child.pid, sig); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    } });
    signal.addEventListener('abort', () => { void stages.stop(); }, { once: true });
    await Promise.race([stages.waitForExit(1_200_000), registry.owner.closed.then(() => {
      throw new Error('Verdaccio quit during the edge update');
    })]);
    signal.throwIfAborted();
  } finally {
    try { await stages?.stop(); }
    finally {
      await registry?.owner.stop();
      log.end();
      await finished(log);
      if (!custom && process.env.EDGE_UPDATE_KEEP_SCRATCH !== '1') rmSync(root, { recursive: true, force: true });
      else console.log('Kept edge scratch at ' + root);
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await runGate(resolve(process.argv[2]));
