// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { accessSync, constants, realpathSync, createWriteStream, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { finished } from 'node:stream/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { ownProcessGroup } from '../testing/owned-process.mjs';

export const workspaceBinary = fileURLToPath(new URL('../../node_modules/.bin/verdaccio', import.meta.url));

// Both stages and override installation can fork. A closed leader alone
// cannot tell us that its detached process group is empty.
function runGroup(label, cmd, args, options, signal, timeoutMs) {
  signal?.throwIfAborted();
  const child = spawn(cmd, args, { ...options, detached: true });
  const owner = ownProcessGroup(child, { label });
  const stop = () => owner.stop();
  const abort = () => { void stop().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  const done = owner.waitForExit(timeoutMs).finally(async () => {
    signal?.removeEventListener('abort', abort);
    await stop();
  });
  return { done, stop };
}

function clientEnv(env, root, rc, url) {
  const client = { ...env };
  for (const key of Object.keys(client)) {
    if (/^npm_config_(registry|userconfig|prefix|cache|globalconfig)$/i.test(key)) delete client[key];
  }
  return { ...client, NPM_CONFIG_USERCONFIG: rc, NPM_CONFIG_REGISTRY: url,
    NPM_CONFIG_PREFIX: join(root, 'npm-global'), NPM_CONFIG_CACHE: join(root, 'cache') };
}

export async function prepareBinary(root, env, signal) {
  let binary = env.EDGE_VERDACCIO_BIN ? resolve(env.EDGE_VERDACCIO_BIN) : workspaceBinary;
  if (!env.EDGE_VERDACCIO_BIN && env.VERDACCIO_VERSION) {
    const prefix = resolve(root, 'registry-override');
    mkdirSync(prefix, { recursive: true });
    const rc = resolve(root, 'override.npmrc');
    writeFileSync(rc, 'bin-links=true\n');
    await runGroup('Verdaccio install', 'npm', ['install', '--registry=https://registry.npmjs.org/', '--prefix', prefix,
      '--ignore-scripts', '--no-fund', '--no-audit', 'verdaccio@' + env.VERDACCIO_VERSION],
    { cwd: prefix, env: clientEnv(env, root, rc, 'https://registry.npmjs.org/'), stdio: ['ignore', 2, 2] }, signal, 60_000).done;
    signal?.throwIfAborted();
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

export async function startRegistry({ root, env, uplink, binary = workspaceBinary, port, signal, log, timeoutMs = 60_000 }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid VERDACCIO_PORT');
  signal?.throwIfAborted();
  const settings = configureRegistry(root, port, uplink);
  const child = spawn(binary, ['--listen', settings.bind, '--config', settings.file],
    { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const owner = ownProcessGroup(child, { label: 'Edge registry' });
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
  }, { timeoutMs, signal }).catch(error => {
    if (!listening && !signal?.aborted) {
      throw new Error('Verdaccio did not send verdaccio_started=true over IPC. Check EDGE_VERDACCIO_BIN or VERDACCIO_VERSION. ' + error.message, { cause: error });
    }
    throw error;
  });
  return { ...settings, root, env: clientEnv(env, root, settings.rc, settings.url), owner };
}

async function runGate(repo) {
  const controller = new AbortController();
  const events = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  const cancel = () => controller.abort();
  for (const event of events) process.on(event, cancel);
  try { await runStages(repo, controller); }
  finally { for (const event of events) process.off(event, cancel); }
}

async function runStages(repo, controller) {
  const { signal } = controller;
  const parent = resolve(process.env.EDGE_UPDATE_SCRATCH || tmpdir());
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'dkg-edge-update-'));
  const log = createWriteStream(join(root, 'verdaccio.log'));
  log.on('error', error => controller.abort(error));
  let registry, stages;
  try {
    const binary = await prepareBinary(root, process.env, signal);
    registry = await startRegistry({ root, port: Number(process.env.VERDACCIO_PORT || 4873), binary,
      env: process.env, uplink: process.env.EDGE_REGISTRY_UPLINK || undefined, signal, log });
    signal.throwIfAborted();
    const env = { ...registry.env, EDGE_UPDATE_SCRATCH: root, EDGE_REGISTRY_URL: registry.url };
    stages = runGroup('Edge stages', 'bash', [join(repo, 'scripts/lib/edge-update-stages.sh')],
      { cwd: repo, env, stdio: 'inherit' }, signal, 1_200_000);
    await Promise.race([stages.done, registry.owner.closed.then(() => {
      throw new Error('Verdaccio quit during the edge update');
    })]);
    signal.throwIfAborted();
  } finally {
    try { await stages?.stop(); }
    finally {
      await registry?.owner.stop();
      log.end();
      await finished(log);
      if (process.env.EDGE_UPDATE_KEEP_SCRATCH !== '1') rmSync(root, { recursive: true, force: true });
      else console.log('Kept edge scratch at ' + root);
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await runGate(resolve(process.argv[2]));
