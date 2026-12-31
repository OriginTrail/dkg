// The way nodes really update: the daemon looks for a newer version by itself.
// Stage 8 of scripts/devnet-test-edge-update.sh starts this with version 1 of the
// CLI installed from its local registry. The newer versions are copies of the
// CLI's package with another version number, two of them broken on purpose, and
// they are published only to that registry.
//
// The node has a home of its own, an in-memory chain, no relay and no bootstrap
// peers. Such a node looks for others with mDNS, which has no setting, so it can
// connect to a node beside it that does the same, such as node 1 of a devnet. It
// has no graph in common with it.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { checkRun, until } from '../devnet-check-run.mjs';
import { nodeProcesses } from './node-processes.mjs';

const { AUTO_UPDATE_SCRATCH: scratch, AUTO_UPDATE_TARBALL: tarball, AUTO_UPDATE_V1: v1, AUTO_UPDATE_NEWER: newer,
  AUTO_UPDATE_REGISTRY: registry, NPM_CONFIG_PREFIX: prefix } = process.env;
if (!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(registry ?? '')) throw new Error(`"${registry}" is not a local registry`);
// npm reads these names in any case, and a node of this check installs with them.
for (const name of ['npm_config_prefix', 'npm_config_userconfig']) {
  const values = Object.entries(process.env).filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);
  const inside = (file) => existsSync(file) && `${realpathSync(dirname(file))}${sep}`.startsWith(`${realpathSync(scratch)}${sep}`);
  if (values.length === 0 || !values.every(inside)) throw new Error(`${name} is ${JSON.stringify(values)}, not in ${scratch}`);
}
const PACKAGE = '@origintrail-official/dkg';
const TAG = 'testnet'; // What a testnet node follows without a setting.
const INTERVAL_S = 15;
const home = join(scratch, 'auto-update-home');
const requests = join(scratch, 'update-requests.log');
const dkgBin = join(prefix, 'bin/dkg');
mkdirSync(home, { recursive: true });
writeFileSync(requests, '');

// Nothing of the shell's own DKG settings reaches the node.
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('DKG_'))),
  DKG_HOME: home, DKG_DISABLE_TELEMETRY: '1', DKG_UPDATE_JITTER_MINUTES: '0', AUTO_UPDATE_REQUESTS: requests,
  NODE_OPTIONS: `--import=${new URL('./ask-local-registry.mjs', import.meta.url).href}` };

function command(program, args, { cwd = scratch, seconds = 300, environment = env } = {}) {
  const ended = spawnSync(program, args, { cwd, env: environment, encoding: 'utf8', timeout: seconds * 1000 });
  const said = `${ended.stdout ?? ''}${ended.stderr ?? ''}`.trim();
  if (ended.status !== 0) throw new Error(`${program} ${args.join(' ')} ended with ${ended.status ?? ended.signal ?? ended.error}: ${said.slice(-1500)}`);
  return said;
}
const dkg = (...args) => command(dkgBin, args);
const installed = () => dkg('--version').split('\n').at(-1).trim();
const same = (what, seen, wanted) => { if (seen !== wanted) throw new Error(`${what} is ${JSON.stringify(seen)}, not ${JSON.stringify(wanted)}`); };
const read = (name) => existsSync(join(home, name)) ? readFileSync(join(home, name), 'utf8') : '';

// ── The registry ────────────────────────────────────────────────────────────
/** The number of a newer version: the script's second version, counted on. */
const version = (number) => newer.replace(/\d+$/, String(number));
const follow = (target) => command('npm', ['dist-tag', 'add', `${PACKAGE}@${target}`, TAG, '--registry', registry]);
/** Publishes version `number` under the followed tag; `broken` is code that its CLI runs first. */
function release(number, broken) {
  const folder = join(scratch, `release-${number}`);
  mkdirSync(folder);
  command('tar', ['-xzf', tarball, '-C', folder]);
  const manifest = join(folder, 'package/package.json');
  const content = { ...JSON.parse(readFileSync(manifest, 'utf8')), version: version(number) };
  writeFileSync(manifest, JSON.stringify(content, null, 2));
  if (broken) {
    const cli = join(folder, 'package/dist/cli.js');
    const [shebang, ...code] = readFileSync(cli, 'utf8').split('\n');
    writeFileSync(cli, [shebang, broken, ...code].join('\n'));
  }
  command('npm', ['publish', join(folder, 'package'), '--ignore-scripts', '--tag', TAG, '--registry', registry]);
  return version(number);
}

// ── The node ────────────────────────────────────────────────────────────────
async function api(route, body) {
  const response = await fetch(`http://127.0.0.1:${read('api.port').trim()}${route}`, { signal: AbortSignal.timeout(10_000),
    ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${route}: HTTP ${response.status} ${text.slice(0, 500)}`);
  return JSON.parse(text);
}
const status = () => api('/api/status');
const tail = (text) => `; the log ends with: ${text.trim().split('\n').slice(-12).join('\n')}`;
let logFrom = 0;
/** What the node logged since the last start or `mark()`. */
const logged = () => read('daemon.log').slice(logFrom);
const mark = () => { logFrom = read('daemon.log').length; };
const line = (text, seconds, everyMs) => until(() => ({ ok: logged().includes(text), why: `no line "${text}"${tail(logged())}` }), seconds, everyMs);
const requestsAfter = (time) => readFileSync(requests, 'utf8').split('\n').filter((at) => Number(at) > time).length;

function start(autoUpdate) {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ name: 'edge-auto-update-check', networkConfig: 'testnet', nodeRole: 'edge',
    apiHost: '127.0.0.1', apiPort: 0, listenPort: 0, relay: 'none', bootstrapPeers: [], contextGraphs: [],
    chain: { type: 'mock' }, auth: { enabled: false }, autoUpdate }, null, 2));
  mark();
  dkg('start');
}
/** Nothing of the node may run, its supervisor included. */
const nothingRuns = (seconds) => until(() => {
  const left = nodeProcesses(prefix);
  return { ok: left.length === 0, why: left.map(({ pid, command: text }) => `${pid} ${text}`).join('; ') };
}, seconds, 500);
/** Stops the running node the way its owner does. What a failed step leaves running, the script ends. */
async function stop() {
  if (!nodeProcesses(prefix).some(({ command: text }) => text.includes('daemon-supervisor'))) throw new Error('no supervisor runs');
  dkg('stop');
  await nothingRuns(30);
}

// ── What has to survive ─────────────────────────────────────────────────────
const graph = 'edge-auto-update-check';
const value = `written-by-version-1-${Date.now()}`;
let peerId;
async function writeAsset() {
  ({ peerId } = await status());
  if (!peerId) throw new Error('the node has no peer id');
  await api('/api/context-graph/create', { id: graph, name: graph, register: false });
  await api('/api/knowledge-assets', { contextGraphId: graph, name: 'kept', finalize: false,
    quads: [{ subject: 'urn:edge-auto-update:kept', predicate: 'urn:edge-auto-update:value', object: `"${value}"`, graph: '' }] });
  await sameNode();
}
async function sameNode() {
  same('the peer id', (await status()).peerId, peerId);
  const answer = JSON.stringify(await api('/api/query', { contextGraphId: graph, view: 'working-memory',
    sparql: 'SELECT ?value WHERE { <urn:edge-auto-update:kept> <urn:edge-auto-update:value> ?value }' }));
  if (!answer.includes(value)) throw new Error(`the asset of version 1 is not in the answer: ${answer.slice(0, 500)}`);
}
const noLock = () => { if (existsSync(join(home, 'releases/.update.lock'))) throw new Error('releases/.update.lock is still there'); };
const runs = (wanted, seconds) => until(async () => {
  const now = await status().catch((error) => ({ version: `no answer (${error.message})` }));
  return { ok: now.version === wanted, why: `version ${now.version}, not ${wanted}${tail(logged())}` };
}, seconds);

// ── The cases ───────────────────────────────────────────────────────────────
const steps = [];
const good = version(2), silent = version(3), dying = version(4);

// With updates off a node still looks for newer versions, to show them in its
// status: once 15 seconds after the start and then every 30 minutes, whatever
// interval is set. So the proof that it had the chance to update is that it has
// seen the newer version; after that it gets three of the set intervals.
for (const [name, autoUpdate] of [['autoUpdate: false', false],
  ['autoUpdate.enabled: false', { enabled: false, checkIntervalMinutes: INTERVAL_S / 60 }]]) {
  steps.push([`${name} keeps the node on its version`, async () => {
    if (autoUpdate === false) release(2);
    const began = Date.now();
    start(autoUpdate);
    if (autoUpdate === false) await writeAsset();
    await until(async () => {
      const { latestVersion, updateAvailable } = await status();
      return { ok: requestsAfter(began) > 0 && latestVersion === good && updateAvailable === true,
        why: `${requestsAfter(began)} requests, latest version ${latestVersion}, update available: ${updateAvailable}` };
    }, 90);
    const seen = Date.now();
    while (Date.now() < seen + 3 * INTERVAL_S * 1000) {
      const now = await status();
      same('the running version', now.version, v1);
      same('autoUpdate in the status', now.autoUpdate, false);
      if (logged().includes("running 'npm install")) throw new Error(`the node installs something${tail(logged())}`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    same('the installed version', installed(), v1);
    await stop();
    return `it saw ${good} and stayed on ${v1} for ${3 * INTERVAL_S}s more`;
  }]);
}

steps.push(['autoUpdate on: the node updates itself and stays the same node', async () => {
  start({ enabled: true, checkIntervalMinutes: INTERVAL_S / 60 });
  await runs(good, 420);
  await line('restart requested, starting a new worker', 10);
  await sameNode();
  noLock();
  same('the installed version', installed(), good);
  same('previous-version', read('previous-version').trim(), v1);
  return `${v1} to ${good}`;
}]);

// The node of the step before goes on; from here it finds the versions at its interval.
steps.push(['a newer version whose CLI does not answer is taken back', async () => {
  const running = Date.now();
  await until(() => ({ ok: requestsAfter(running) > 1, why: `${requestsAfter(running)} requests of the updated node` }), 90);
  same('the running version', (await status()).version, good);
  mark();
  release(3, `if (process.argv.includes('--version')) { console.error('broken on purpose'); process.exit(1); }`);
  await line(`running 'npm install -g ${PACKAGE}@${silent}'`, 120, 500);
  // Withdrawn while it is being installed. Otherwise the node tries it again at every interval.
  follow(good);
  await line(`rollback restored ${good}`, 600);
  if (!logged().includes('post-install self-check failed')) throw new Error(`the log doesn't say why${tail(logged())}`);
  await until(() => ({ ok: !existsSync(join(home, 'releases/.update.lock')), why: 'releases/.update.lock is still there' }), 10, 500);
  same('the installed version', installed(), good);
  same('the running version', (await status()).version, good);
  if (logged().includes('[supervisor] worker')) throw new Error(`the node was restarted${tail(logged())}`);
  await sameNode();
  return `${silent} was installed, failed its self-check and was replaced by ${good}`;
}]);

// Such a version passes the self-check. For it the documented way back is
// `dkg rollback` and `dkg start`: the node stays down until somebody does that.
steps.push(['a newer version whose daemon does not start: the node stops trying, and dkg rollback brings it back', async () => {
  mark();
  release(4, `if (process.argv.includes('daemon-worker')) { console.error('broken on purpose'); process.exit(1); }`);
  await line('giving up after 5 crashes', 600);
  same('the installed version', installed(), dying);
  same('previous-version', read('previous-version').trim(), good);
  await nothingRuns(10);
  dkg('rollback');
  same('the installed version', installed(), good);
  // Off, because the tag still names the broken version, and the node would take it again.
  start(false);
  await runs(good, 60);
  await sameNode();
  noLock();
  return `${dying} crashed 5 times, back on ${good}`;
}]);

const run = checkRun((text) => console.log(`[edge-update] ${text.trim()}`));
let going = true;
for (const [name, work] of steps) {
  // Every step starts from what the one before left behind.
  if (going) going = await run.check(name, work);
  else console.log(`[edge-update] NOT RUN: ${name}`);
}
if (going) await run.check('the node stops at the end, its supervisor too', stop);
else console.log(`[edge-update] the node's log ends with:\n${read('daemon.log').split('\n').slice(-60).join('\n')}`);
process.exitCode = run.finish();
