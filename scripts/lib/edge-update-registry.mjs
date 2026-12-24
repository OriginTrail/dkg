// SPDX-License-Identifier: Apache-2.0
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { accessSync, constants, realpathSync, createWriteStream, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { finished } from 'node:stream/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { exerciseEdgeUpdate } from './edge-update-stages.mjs';
import { ShutdownError, spawnProcessGroup } from '../testing/owned-process.mjs';

export const workspaceBinary = fileURLToPath(new URL('../../node_modules/.bin/verdaccio', import.meta.url));

function clientEnv(env, root, rc, url) {
  const client = { ...env };
  for (const key of Object.keys(client)) {
    if (/^npm_config_(registry|userconfig|prefix|cache|globalconfig|global|location)$/i.test(key)) delete client[key];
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
    signal?.throwIfAborted();
    const installer = spawnProcessGroup('npm', ['install', '--global=false', '--registry=https://registry.npmjs.org/', '--prefix', prefix,
      '--ignore-scripts', '--no-fund', '--no-audit', 'verdaccio@' + env.VERDACCIO_VERSION],
    { cwd: prefix, env: clientEnv(env, root, rc, 'https://registry.npmjs.org/'), stdio: ['ignore', 2, 2] },
    { label: 'Verdaccio install' });
    await installer.waitForExit(60_000, signal);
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
  return { bind, url, file, config };
}

export function edgeClient(root, env, url) {
  const rc = join(root, '.npmrc');
  const home = join(root, 'dkg-home');
  mkdirSync(home, { recursive: true });
  writeFileSync(rc, 'registry=' + url + '\n//' + new URL(url).host + '/:_authToken=anon-token-for-verdaccio\n@origintrail-official:registry=' + url + '\n');
  const client = clientEnv(env, root, rc, url);
  const bin = join(client.NPM_CONFIG_PREFIX, 'bin');
  return { home, binary: join(bin, 'dkg'), env: { ...client, DKG_HOME: home, PATH: bin + ':' + env.PATH } };
}

export async function startRegistry({ root, env, uplink, binary = workspaceBinary, port, signal, log, timeoutMs = 60_000 }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid VERDACCIO_PORT');
  signal?.throwIfAborted();
  const settings = configureRegistry(root, port, uplink);
  const owner = spawnProcessGroup(binary, ['--listen', settings.bind, '--config', settings.file],
    { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }, { label: 'Edge registry' });
  const { child } = owner;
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
    if (!(error instanceof ShutdownError) && !listening && !signal?.aborted) {
      throw new Error('Verdaccio did not send verdaccio_started=true over IPC. Check EDGE_VERDACCIO_BIN or VERDACCIO_VERSION. ' + error.message, { cause: error });
    }
    throw error;
  });
  return { url: settings.url, owner };
}

async function runGate(repo) {
  const controller = new AbortController();
  const events = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  const cancel = () => controller.abort();
  for (const event of events) process.on(event, cancel);
  try { await runStages(repo, controller); }
  finally {
    for (const event of events) process.off(event, cancel);
  }
}

async function exerciseWithRegistry(owner, signal, exercise, options) {
  const stopped = new AbortController();
  owner.closed.then(
    () => stopped.abort(new Error('Verdaccio quit during the edge update')),
    error => stopped.abort(error),
  );
  const lifetime = AbortSignal.any([signal, stopped.signal]);
  const versions = await exercise({ ...options, signal: lifetime });
  lifetime.throwIfAborted();
  return versions;
}

/** Own the registry and its log until both have drained, even if startup fails. */
async function withRegistryLog({ repo, root, env, controller, openLog, start, exercise, record }) {
  const { signal } = controller;
  let owner, log;
  try {
    signal.throwIfAborted();
    log = openLog(join(root, 'verdaccio.log'));
    log.on('error', error => controller.abort(error));
    const binary = await prepareBinary(root, env, signal);
    const registry = await start({ root, port: Number(env.VERDACCIO_PORT || 4873), binary,
      env, uplink: env.EDGE_REGISTRY_UPLINK || undefined, signal, log });
    owner = registry.owner;
    const url = registry.url;
    return await exerciseWithRegistry(owner, signal, exercise, { repo, root, url, ...edgeClient(root, env, url) });
  } catch (error) { record(error); }
  finally {
    // Stop the log producer before draining its output and removing its files.
    try { await owner?.stop(); }
    catch (error) {
      record(error instanceof ShutdownError ? error : new ShutdownError(error?.message, { cause: error }));
    }
    if (log) {
      try { log.end(); await finished(log); }
      catch (error) { record(error); }
    }
  }
}

export async function runStages(repo, controller, {
  env = process.env, openLog = createWriteStream, start = startRegistry, exercise = exerciseEdgeUpdate,
  remove = rmSync, now = () => performance.now(),
} = {}) {
  const { signal } = controller;
  const budget = Number(env.EDGE_UPDATE_TIMEOUT_MS ?? 1_200_000);
  if (!Number.isInteger(budget) || budget < 1 || budget > 2_147_483_647) throw new Error('Invalid EDGE_UPDATE_TIMEOUT_MS');
  const deadline = now() + budget;
  const timeout = () => controller.abort(new Error('Edge gate timed out after ' + budget + ' ms'));
  const errors = new Set();
  const parent = resolve(env.EDGE_UPDATE_SCRATCH || tmpdir());
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'dkg-edge-update-'));
  const timer = setTimeout(timeout, Math.max(1, deadline - now()));
  let versions;
  const record = error => {
    if (error instanceof AggregateError && error.errors.length) error.errors.forEach(record);
    else errors.add(error);
  };
  try {
    versions = await withRegistryLog({ repo, root, env, controller, openLog, start, exercise, record });
  } finally {
    const retain = env.EDGE_UPDATE_KEEP_SCRATCH === '1' || [...errors].some(error => error instanceof ShutdownError);
    try {
      if (retain) console.log('Kept edge scratch at ' + root);
      else await remove(root, { recursive: true, force: true });
    } catch (error) { errors.add(error); }
    // The first immediate may run in the current check phase. Cross a poll
    // phase so queued signals reach the handlers before reporting success.
    await yieldToLoop();
    await yieldToLoop();
    // Synchronous filesystem work may starve the timer past the deadline.
    clearTimeout(timer);
    if (now() >= deadline) timeout();
  }
  if (signal.aborted) errors.add(signal.reason);
  if (errors.size > 1) throw new AggregateError(errors, 'Edge update and cleanup failed');
  if (errors.size) throw [...errors][0];
  console.log('[edge-result] ' + JSON.stringify(versions));
  console.log('[edge-update] PASS — Edge npm-only update + rollback round-trip');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runGate(resolve(process.argv[2])); }
  catch (error) {
    console.error('[edge-update] FAIL: ' + (error?.message ?? String(error)));
    if (error instanceof AggregateError) for (const cause of error.errors) console.error(cause);
    process.exitCode = 1;
  }
}
