// starts-live.mjs --devnet <tree>/.devnet --tree <tree> [--only 1,2,3,4,5] [--expect fixed|old]
// Local devnet only (#4455, #4293, #4433, #4435, #4459): how a node starts when its store is slow, when it was killed in the middle of a longer
// job, and after its config file or its contracts changed.
//   1  Node 3 starts while its store holds back the first reads of the start for about 125 s (a small proxy in this script, only for node 3).
//   2  A temporary Edge is killed (kill -9, the worker) while it builds a read graph of 150 graphs with 1.5 million triples; the build must go on.
//   3  A temporary Edge has more saved graphs than it may load at once (limit set to 2): the waiting ones must say so, never "no data".
//   4  A temporary Edge is killed (kill -9, worker and supervisor) again and again while it saves its config.json.
//   5  The contract KnowledgeAssetsLifecycle gets a new address in the Hub and later its old one back; node 1 publishes through both.
// Cases 1 and 5 touch the shared network: node 3 is away for about 3 minutes, and publishes of others can fail for about 2 minutes in case 5.
// Everything is put back at the end, also after an error, Ctrl-C or the time limit. A kill -9 of this script itself can't be cleaned up after:
// then stop and remove the node folder that holds the file starts-live.mark, and copy node3/config.json.starts-live-saved over its config.json.
// --expect old (10.2.5) passes when each case shows what the code before did. About 20 minutes for all five, at most 45 (plus the cleaning up).
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
const expect = arg('expect', 'fixed'), OLD = expect === 'old';
const only = arg('only', '1,2,3,4,5').split(',').map(Number);
const T0 = Date.now(), run = T0.toString(36), MARK = 'starts-live.mark', SAVED = 'config.json.starts-live-saved';
// Smaller numbers for a run against a stand-in only; a real run leaves this unset.
const K = {
  limitMs: 45 * 60_000,
  startWaitS: 120,            // DEFAULT_STARTUP_TIMEOUT_MS, packages/cli/src/daemon/startup-wait.ts
  holdTag: 5,                 // asks for the ownership tag held back: 5 s each (DEFAULT_TIMEOUT_MS, store-health-check.ts), pauses 2+4+8+10+10 s = 59 s
  holdMarkers: 2,             // asks for the legacy markers held back: 30 s each (DEFAULT_BLAZEGRAPH_OPERATION_TIMEOUT_MS), pauses 2+4 s = 66 s
  readyS: 300, giveUpS: 90,   // how long devnet.sh waits for a node; and, for the old code, for the supervisor to give up
  graphs: 150, triplesPerGraph: 10_000, // the size #4293 was measured with (45-73 s for a build)
  buildMs: 600_000,           // the rest of the build after the kill; measured 45-73 s for a whole one
  waitingGraphs: 7, cap: 2, afterMs: 10_000,
  loadMs: 420_000,            // waiting graphs are taken up every 30 s (REHYDRATION_ROLLING_RETRY_MS), 2 at a time at the slowest
  kills: 6, padBytes: 16 * 1024 * 1024,
  // HUB_ROTATION_POLL_INTERVAL_MS (30 s, evm-adapter-base.ts) + one chain.indexTickMs (6 s) = 36 s, and some room
  rotationMs: 45_000,
  ...JSON.parse(process.env.STARTS_LIVE_STANDIN ?? '{}'),
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secs = () => `${((Date.now() - T0) / 1000).toFixed(0).padStart(5)} s`;
const tokens = new Set();
const clean = (text) => { let t = String(text); for (const k of tokens) t = t.split(k).join('<token>'); return t.replace(/\b(0x)?[0-9a-fA-F]{64}\b/g, '<64 hex>'); };
const say = (text) => console.log(`${secs()}  ${clean(text)}`);
const short = (v, n = 300) => { const s = typeof v === 'string' ? v : JSON.stringify(v) ?? String(v); return s.replace(/\s+/g, ' ').slice(0, n); };
let wrong = 0, checks = 0;
/** One line per check. `why` is only shown when it is wrong. */
const check = (name, ok, wanted, came, why) => {
  checks += 1; if (!ok) wrong += 1;
  say(`${ok ? 'ok   ' : 'WRONG'}  ${name}: expected ${wanted}; came ${came}${!ok && why ? `  | ${short(why, 600)}` : ''}`);
  return ok;
};
class Stop extends Error {}
const need = (ok, text) => { if (!ok) throw new Stop(text); };

// ---- What has to be undone, newest first ----
const undo = [], puttingBack = new AsyncLocalStorage(); let undoing = Promise.resolve(), busy = 0;
/** Once the run is ending, only the putting back goes on; a case that is still under way stops at its next step. */
const guard = () => need(!stopping || puttingBack.getStore(), 'the run is ending');
const later = (name, fn) => { guard(); undo.push({ name, fn }); };
/** Puts back everything above `length`, one thing at a time, whoever asks. */
function undoTo(length) {
  busy += 1;
  undoing = undoing.then(() => puttingBack.run(true, async () => {
    while (undo.length > length) {
      const { name, fn } = undo.pop();
      try { await fn(); } catch (e) { wrong += 1; say(`WRONG  putting back (${name}) failed: ${short(e?.message ?? e)}`); }
    }
  })).finally(() => { busy -= 1; });
  return undoing;
}
let ending, stopping = false;
/** Ends the run once, whoever asks first. */
function finish(why) {
  ending ??= (async () => {
    stopping = true;
    if (why) { wrong += 1; say(`WRONG  stopped: ${why}; putting everything back`); }
    if (busy > 0) await undoing; // a case was putting its things back just now
    // Only what this script started itself; a devnet.sh with the commands it is waiting for.
    for (const c of children) { try { if (c.group) process.kill(-c.pid, 'SIGTERM'); else c.kill('SIGTERM'); } catch { /* it has ended */ } }
    await Promise.all([...children].map((c) => Promise.race([new Promise((r) => c.once('close', r)), sleep(10_000)])));
    await undoTo(0);
    say(`RESULT ${wrong ? 'FAIL' : 'PASS'}  --expect ${expect}, cases ${only.join(',')}: ${checks} checks, ${wrong} wrong`);
    process.exit(wrong ? 1 : 0);
  })();
  return ending;
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { if (stopping) say('already putting everything back, please wait'); else finish(signal); });
process.on('uncaughtException', (e) => finish(e?.message ?? e));
process.on('unhandledRejection', (e) => finish(e?.message ?? e));

// ---- The network ----
const children = new Set();
need(['old', 'fixed'].includes(expect) && only.length > 0 && only.every((n) => n >= 1 && n <= 5), 'usage: --devnet <dir> --tree <dir> [--only 1,2,3,4,5] [--expect fixed|old]');
need(arg('devnet') && arg('tree'), 'usage: --devnet <dir> --tree <dir> [--only 1,2,3,4,5] [--expect fixed|old]');
const dir = realpathSync(resolve(arg('devnet'))), tree = realpathSync(resolve(arg('tree')));
const home = (n) => join(dir, `node${n}`);
const config = (n) => JSON.parse(readFileSync(join(home(n), 'config.json'), 'utf8'));
const token = (n) => {
  const t = readFileSync(join(home(n), 'auth.token'), 'utf8').split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
  if (t) tokens.add(t); return t;
};
const isLocal = (url) => { try { return new URL(url).hostname === '127.0.0.1'; } catch { return false; } };
/** A request to a node. Status 0: no answer. */
async function call(n, method, route, body, ms = 60_000) {
  guard();
  try {
    const res = await fetch(`http://127.0.0.1:${config(n).apiPort}${route}`, {
      method, signal: AbortSignal.timeout(ms),
      headers: { Authorization: `Bearer ${token(n)}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text(); let json; try { json = JSON.parse(text); } catch { /* shown as text */ }
    return { status: res.status, json, text, retryAfter: res.headers.get('retry-after') };
  } catch (e) { return { status: 0, text: String(e?.cause?.code ?? e?.name ?? e) }; }
}
async function until(what, ms, ask, pause = 1_000) {
  const end = Date.now() + ms; let last;
  for (;;) {
    guard();
    last = await ask(); if (last?.done) return last.value ?? true;
    if (Date.now() > end) throw new Stop(`${what} did not happen within ${Math.round(ms / 1000)} s; last: ${short(last?.last ?? last)}`);
    await sleep(pause);
  }
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const up = async (n) => (await call(n, 'GET', '/api/status', undefined, 5_000)).status === 200;
const waitUp = (n, s = K.readyS) => until(`an answer of node ${n}`, s * 1000, async () => ({ done: await up(n) }));

const base = config(1);
const devnetEnv = {
  ...process.env, DEVNET_DIR: dir, API_PORT_BASE: String(base.apiPort), LIBP2P_PORT_BASE: String(base.listenPort),
  HARDHAT_PORT: new URL(base.chain.rpcUrl).port, DEVNET_ENABLE_PUBLISHER: process.env.DEVNET_ENABLE_PUBLISHER ?? '1',
};
delete devnetEnv.STARTS_LIVE_STANDIN;
/** Runs scripts/devnet.sh. It gets its own process group, so a Ctrl-C here does not cut it off in the middle. */
async function devnet(args, env = {}) {
  guard();
  const child = spawn('bash', [join(tree, 'scripts/devnet.sh'), ...args.map(String)], {
    cwd: tree, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...devnetEnv, DEVNET_NODE_READY_TIMEOUT: String(K.readyS), ...env },
  });
  child.group = true; children.add(child); let out = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out = (out + d).slice(-4_000); });
  return new Promise((done) => {
    child.on('error', (e) => { children.delete(child); done({ code: -1, out: String(e.message) }); });
    child.on('close', (code) => { children.delete(child); done({ code, out }); });
  });
}
const stopNode = async (n) => { const r = await devnet(['stop-node', n]); need(r.code === 0, `devnet.sh stop-node ${n} failed: ${short(r.out.slice(-400))}`); };
const startNode = async (n) => { const r = await devnet(['start-node', n]); need(r.code === 0 && await up(n), `node ${n} did not start: ${short(r.out.slice(-600))}`); };

const logFile = (n) => join(home(n), 'daemon.log');
const logSize = (n) => { try { return statSync(logFile(n)).size; } catch { return 0; } };
/** The lines of the node's log since `from` (a size). */
function logSince(n, from) {
  try { const all = readFileSync(logFile(n)); return all.subarray(all.length < from ? 0 : from).toString('utf8').split('\n'); } catch { return []; }
}
const linesWith = (lines, text) => lines.filter((l) => l.includes(text));

/** The PID a file of the node's folder names, if that process is running and is this node's own. Its command line and environment are never printed. */
function ownPid(n, file, roles) {
  let pid; try { pid = Number(readFileSync(join(home(n), file), 'utf8').trim()); } catch { return undefined; }
  if (!Number.isInteger(pid) || pid < 2 || !alive(pid)) return undefined;
  let line; try { line = execFileSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', maxBuffer: 1 << 24 }); } catch { return undefined; }
  const entries = [join(tree, 'packages/cli/dist/cli.js')];
  try { entries.push(readFileSync(join(home(n), '.devnet-cli-entry'), 'utf8').trim()); } catch { /* only the tree's */ }
  const words = line.split(/\s+/);
  const role = words.some((w, i) => entries.some((e) => e && (w === e)) && roles.includes(words[i + 1]));
  return role && words.includes(`DKG_HOME=${home(n)}`) ? pid : undefined;
}
// devnet-node-process-control.ts: daemon.pid names the worker, devnet.pid the supervisor.
const workerPid = (n) => ownPid(n, 'daemon.pid', ['daemon-worker', 'daemon-foreground-worker']);
const supervisorPid = (n) => ownPid(n, 'devnet.pid', ['daemon-supervisor']);

function freePort() {
  return new Promise((done, fail) => {
    const s = createTcpServer(); s.on('error', fail);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); });
  });
}
/** A temporary Edge of this run, which is removed again. */
async function addTemporary(why, overrides) {
  for (let n = 7; n <= 10; n += 1) {
    if (existsSync(home(n))) continue;
    const mine = () => { try { return readFileSync(join(home(n), MARK), 'utf8').trim() === `${run} ${why}`; } catch { return false; } };
    later(`the temporary node ${n}`, async () => {
      if (!mine()) return;
      await stopNode(n);
      need(/\/node(7|8|9|10)$/.test(home(n)) && mine(), 'not this run\'s folder');
      rmSync(home(n), { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      say(`node ${n} stopped, its folder removed`);
    });
    const r = await devnet(['addnode', n, 'edge'], { DEVNET_ADDNODE_MARK_NAME: MARK, DEVNET_ADDNODE_MARK_TEXT: `${run} ${why}`, DEVNET_ADDNODE_CONFIG_OVERRIDES: JSON.stringify(overrides) });
    if (!mine() && r.out.includes('already exists')) { undo.pop(); continue; } // someone else took this number a moment ago
    need(r.code === 0 && await up(n), `the temporary node ${n} did not start: ${short(r.out.slice(-600))}`);
    say(`temporary Edge node ${n} is up`);
    return n;
  }
  throw new Stop('no free node number between 7 and 10');
}

// ---- Graphs and assets of this run ----
const IN = `urn:starts-live:${run}:in`;
async function makeGraph(n, name, register = true) {
  const id = `starts-live-${run}-${name}`;
  const r = await call(n, 'POST', '/api/context-graph/create', { id, name: id, accessPolicy: 0, ...(register ? { publishPolicy: 1, register: true } : {}) }, 180_000);
  need(r.status >= 200 && r.status < 300 && (!register || r.json?.registered !== false), `node ${n} could not make a graph: ${r.status} ${short(r.text)}`);
  return r.json?.created ?? r.json?.contextGraphId ?? r.json?.id ?? id;
}
/** One asset with `rows` things in it, shared; the answer says 207 or 503 while the share has to be asked for again. */
async function shareAsset(n, contextGraphId, name, rows) {
  const quads = Array.from({ length: rows }, (_, i) => ({ subject: `urn:starts-live:${run}:${name}:${i}`, predicate: IN, object: `"${name}"` }));
  let r = await call(n, 'POST', '/api/knowledge-assets', { contextGraphId, name, quads, alsoShareSwm: true }, 180_000);
  await until(`the share of ${name}`, 180_000, async () => {
    if (r.status >= 200 && r.status < 300 && r.status !== 207) return { done: true };
    need(r.status === 207 || r.status === 503, `node ${n} could not share an asset: ${r.status} ${short(r.text)}`);
    await sleep(2_000); r = await call(n, 'POST', `/api/knowledge-assets/${encodeURIComponent(name)}/swm/share`, { contextGraphId }, 180_000);
    return { last: `${r.status} ${short(r.text)}` };
  }, 0);
}
const COUNT = `SELECT (COUNT(DISTINCT ?s) AS ?n) WHERE { ?s <${IN}> ?o }`;
/** How many things of this run a node finds in the shared memory of a graph. `n` is undefined unless it answered 200 with a number. */
async function count(n, contextGraphId, ms = 30_000) {
  const r = await call(n, 'POST', '/api/query', { contextGraphId, sparql: COUNT, view: 'shared-working-memory' }, ms);
  const v = r.status === 200 ? r.json?.result?.bindings?.[0]?.n : undefined;
  const found = v === undefined ? undefined : Number(String(v?.value ?? v).replace(/^"?(\d+).*$/s, '$1'));
  return { ...r, n: Number.isFinite(found) ? found : undefined };
}
const told = (r) => (r.n !== undefined ? `${r.n}` : `${r.status} ${short(r.json?.error ?? r.text, 160)}`);
const waitCount = (n, cg, rows, ms = 180_000) => until(`${rows} things in ${cg} on node ${n}`, ms, async () => { const r = await count(n, cg); return { done: r.n === rows, last: told(r) }; });

// ---- 1: a slow store at the start ----
async function slowStore() {
  const from = undo.length, n = 3, rows = 5;
  const original = readFileSync(join(home(n), 'config.json'), 'utf8'), mode = statSync(join(home(n), 'config.json')).mode & 0o777;
  const store = JSON.parse(original).store, real = store?.options?.url;
  need(store?.backend === 'blazegraph' && isLocal(real), 'node 3 has no Blazegraph on 127.0.0.1, so this case can\'t run here');
  need(!existsSync(join(home(n), SAVED)), `node 3 still has ${SAVED} of a broken run: copy it over its config.json, restart node 3 and remove it`);
  need(await up(n) && await up(4), 'nodes 3 and 4 must be up first');
  const cg = await makeGraph(n, 'slow-3'); await shareAsset(n, cg, 'slow-3-a', rows);
  const cg4 = await makeGraph(4, 'slow-4'); await shareAsset(4, cg4, 'slow-4-a', rows);
  await waitCount(n, cg, rows); await waitCount(4, cg4, rows);

  // The proxy passes everything on, except the first asks of the two reads the change is about. ASK is answered, as a busy Blazegraph does.
  const held = { tag: 0, markers: 0, released: undefined }, sockets = new Set();
  const proxy = createServer((req, res) => {
    const parts = [];
    req.on('error', () => {}); res.on('error', () => {});
    req.on('data', (d) => parts.push(d));
    req.on('end', () => {
      const body = Buffer.concat(parts); let text = body.subarray(0, 4_000).toString('utf8');
      if (text.startsWith('query=')) { try { text = decodeURIComponent(text.slice(6).replace(/\+/g, ' ')); } catch { /* as it is */ } }
      // store-health-check.ts asks for <urn:dkg:storeTaggedFor>; legacy-swm-boundary-v1.ts asks SELECT ?marker ?entry.
      const kind = /\bSELECT\b/.test(text) && text.includes('urn:dkg:storeTaggedFor') ? 'tag' : /SELECT \?marker \?entry\b/.test(text) && text.includes('legacy-swm-boundary') ? 'markers' : undefined;
      const limit = kind === 'tag' ? K.holdTag : K.holdMarkers;
      if (kind && held[kind] < limit) {
        held[kind] += 1; say(`the proxy holds back ${kind === 'tag' ? 'an ask for the ownership tag' : 'an ask for the legacy markers'} (${held[kind]} of ${limit})`);
        return; // no answer at all; the node ends the request itself
      }
      if (kind === 'markers' && held.released === undefined) held.released = Date.now();
      const target = new URL(real);
      const out = httpRequest({ host: '127.0.0.1', port: target.port, method: req.method, path: req.url, headers: { ...req.headers, host: target.host } }, (answer) => {
        res.writeHead(answer.statusCode, answer.headers); answer.pipe(res); answer.on('error', () => res.destroy());
      });
      out.on('error', () => res.destroy()); res.on('close', () => out.destroy()); out.end(body);
    });
  });
  proxy.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((done, fail) => { proxy.on('error', fail); proxy.listen(0, '127.0.0.1', done); });
  later('the proxy', async () => { for (const s of sockets) s.destroy(); await new Promise((r) => proxy.close(r)); });
  writeFileSync(join(home(n), SAVED), original, { mode: 0o600 });
  later('node 3 on its own store address', async () => {
    // The file first: whatever else fails, the next start reads the right address. devnet.sh keeps the store block on every start.
    writeFileSync(join(home(n), 'config.json'), original); chmodSync(join(home(n), 'config.json'), mode);
    await stopNode(n);
    writeFileSync(join(home(n), 'config.json'), original);
    await startNode(n); rmSync(join(home(n), SAVED), { force: true });
    need(config(n).store.options.url === real, 'node 3 still has the proxy\'s address');
    say('node 3 is back on its own store address');
  });
  const url = new URL(real); url.port = String(proxy.address().port);
  await stopNode(n);
  writeFileSync(join(home(n), 'config.json'), JSON.stringify({ ...JSON.parse(original), store: { ...store, options: { ...store.options, url: url.href } } }, null, 2));
  const logFrom = logSize(n), begun = Date.now();
  say(`node 3 starts; its store holds back ${K.holdTag} + ${K.holdMarkers} asks`);
  let started = false;
  const start = devnet(['start-node', n], OLD ? { DEVNET_NODE_READY_TIMEOUT: String(K.giveUpS) } : {}).then((r) => { started = true; return r; });

  // Node 4 has its data in the same container: it must go on answering meanwhile.
  let asked = 0, slowest = 0, upAfter, worker; const bad = [], empty = [], workers = new Set();
  const seeThree = async () => {
    if (!await up(n)) return;
    upAfter ??= (Date.now() - begun) / 1000;
    const three = await count(n, cg); if (three.status === 200 && three.n !== rows) empty.push(told(three));
  };
  while (!started) {
    const t = Date.now(), four = await count(4, cg4, 20_000);
    asked += 1; slowest = Math.max(slowest, Date.now() - t);
    if (four.n !== rows) bad.push(told(four));
    worker = workerPid(n); if (worker) workers.add(worker);
    await seeThree();
    await sleep(1_000);
  }
  const ran = await start; await seeThree();
  const log = logSince(n, logFrom);
  const byAttempt = (lines) => [...new Map(lines.map((l) => [/\(attempt (\d+)\)/.exec(l)?.[1], l])).values()];
  const tagLines = byAttempt(linesWith(log, '[STORE-IDENTITY] the store answers, but did not say in time which node it belongs to; asking again in'));
  const markerLines = byAttempt(linesWith(log, 'when asked for the legacy shared-memory markers; asking again in'));
  const crashes = linesWith(log, '[supervisor] worker'), stuck = linesWith(log, 'The node can\'t start').concat(linesWith(log, 'failed to verify namespace ownership'));
  let consoleText = ''; try { consoleText = readFileSync(join(home(n), 'console.log'), 'utf8'); } catch { /* said below */ }
  check('1 node 4 meanwhile (same container)', asked > 0 && bad.length === 0, `${rows} on every ask`, `${asked - bad.length} of ${asked} right, slowest ${slowest} ms`, bad[0]);
  if (OLD) {
    check('1 old: the supervisor gives up', linesWith(log, 'giving up after').length === 1, '1 line "giving up after 5 crashes"', `${linesWith(log, 'giving up after').length}, workers ended ${crashes.length}`, crashes.at(-1) ?? log.slice(-3).join(' '));
    check('1 old: the node stays down', upAfter === undefined, 'no answer', upAfter === undefined ? 'no answer' : `up after ${upAfter.toFixed(0)} s`);
    check('1 old: the start command', consoleText.includes('exited before API readiness'), '"… exited before API readiness"', short(consoleText.trim().split('\n').at(-1) ?? '', 200));
  } else {
    check('1 the start command meanwhile', consoleText.includes(`Daemon is still starting after ${K.startWaitS}s`), `"Daemon is still starting after ${K.startWaitS}s"`, short(consoleText.trim().split('\n').at(-1) ?? 'nothing', 220));
    check('1 the log about the ownership tag', tagLines.length === K.holdTag, `${K.holdTag} lines "asking again in …"`, `${tagLines.length}`, stuck[0] ?? log.slice(-3).join(' '));
    check('1 the log about the legacy markers', markerLines.length === K.holdMarkers, `${K.holdMarkers} lines "asking again in …"`, `${markerLines.length}`, stuck[0] ?? log.slice(-3).join(' '));
    if (tagLines[0]) say(`       ${short(tagLines[0], 220)}`);
    if (markerLines[0]) say(`       ${short(markerLines[0], 220)}`);
    check('1 the node comes up by itself', upAfter !== undefined && upAfter >= K.startWaitS, `up, later than ${K.startWaitS} s after the start`, upAfter === undefined ? 'no answer' : `up after ${upAfter.toFixed(0)} s, ${held.released ? ((begun + upAfter * 1000 - held.released) / 1000).toFixed(0) : '?'} s after the store answered`, stuck[0] ?? ran.out.slice(-300));
    check('1 no worker ended meanwhile', crashes.length === 0 && workers.size === 1, 'one worker, no line "[supervisor] worker … ended"', `${workers.size} worker(s), ${crashes.length} line(s)`, crashes[0]);
    if (upAfter !== undefined) {
      const after = await waitCount(n, cg, rows, 120_000).then(() => rows, (e) => e.message);
      check('1 the data of node 3', after === rows && empty.length === 0, `${rows}, never another number`, `${after}${empty.length ? `, before that ${empty.length} time(s) ${empty[0]}` : ''}`);
    }
  }
  await undoTo(from);
  const back = await waitCount(n, cg, rows, 120_000).then(() => rows, (e) => e.message);
  check('1 node 3 with its own config again', back === rows && config(n).store.options.url === real, `${rows}, its own store address`, `${back}`);
}

// ---- 2: killed while a read graph is built ----
async function killedBuild() {
  const from = undo.length, port = await freePort();
  const n = await addTemporary('build', { store: { backend: 'oxigraph-server', options: { port } } });
  const store = `http://127.0.0.1:${port}`;
  const ask = async (sparql, ms = 300_000) => {
    const r = await fetch(`${store}/query`, { method: 'POST', headers: { 'Content-Type': 'application/sparql-query', Accept: 'application/sparql-results+json' }, body: sparql, signal: AbortSignal.timeout(ms) });
    need(r.ok, `the store of node ${n} answered ${r.status}`); return (await r.json()).results.bindings;
  };
  // Not registered on the chain, so no other node asks for this data.
  const cg = await makeGraph(n, 'build', false), root = `did:dkg:context-graph:${cg}`;
  // Names as a shared asset has them, {address}/{number} (contextGraphSharedMemoryUri, packages/core/src/constants.ts), written straight into the store
  // while read graphs are off: through the API this much data would take far longer. #4293 measured with the same numbers.
  const member = (i) => `${root}/_shared_memory/0x${'57a7'.repeat(10)}/${1000 + i}`;
  let t = Date.now();
  for (let i = 0; i < K.graphs; i += 1) {
    guard();
    let text = ''; for (let j = 0; j < K.triplesPerGraph; j += 1) text += `<urn:sl:${run}:${i}:${j}> <${IN}> "${i}" .\n`;
    const r = await fetch(`${store}/store?graph=${encodeURIComponent(member(i))}`, { method: 'POST', headers: { 'Content-Type': 'application/n-triples' }, body: text, signal: AbortSignal.timeout(120_000) });
    need(r.ok, `the store of node ${n} took no data: ${r.status} ${short(await r.text())}`);
  }
  const total = K.graphs * K.triplesPerGraph;
  say(`${K.graphs} graphs with ${total} triples written into the store of node ${n} in ${((Date.now() - t) / 1000).toFixed(0)} s`);
  await stopNode(n);
  const c = config(n); c.query = { ...c.query, readGraphs: 'build' }; writeFileSync(join(home(n), 'config.json'), JSON.stringify(c, null, 2));
  await startNode(n);
  // read-graph-names.ts: {cg}/_~read/cg/{layer}, state in {cg}/_~read/state; build-progress.ts: the record's predicate, whose last part names the last graph copied.
  const readGraph = `${root}/_~read/cg/_shared_memory`, PROGRESS = 'http://dkg.io/ontology/readGraphBuildProgress';
  const state = async () => { const r = await call(n, 'GET', `/api/store/read-graphs?contextGraphId=${encodeURIComponent(cg)}&layer=swm`); return { r, row: r.json?.readGraphs?.find((x) => x.readGraph === readGraph) }; };
  const copied = await until('the record of a build that has copied some graphs', 240_000, async () => {
    const rows = await ask(`SELECT ?p WHERE { GRAPH <${root}/_~read/state> { <${readGraph}> <${PROGRESS}> ?p } }`);
    const last = rows[0]?.p?.value?.split(' ').at(-1);
    if (last?.startsWith(root)) return { done: true, value: last };
    const s = await state(); need(s.row?.state !== 'ready', 'the build was over before it could be interrupted; it needs more data');
    return { last: `${s.row?.state ?? s.r.status} ${short(rows[0]?.p?.value ?? 'no record')}` };
  }, 300);
  const pid = workerPid(n); need(pid, 'daemon.pid names no worker of this node');
  const logFrom = logSize(n); process.kill(pid, 'SIGKILL');
  say(`kill -9 of the worker of node ${n} in the middle of the build (record: copied up to graph ${Number(copied.split('/').at(-1)) - 999} of ${K.graphs})`);
  await until('another worker', 60_000, async () => ({ done: workerPid(n) !== undefined && workerPid(n) !== pid }), 500);
  await waitUp(n);
  const ready = await until('the read graph is ready', K.buildMs, async () => { const s = await state(); return { done: s.row?.state === 'ready', last: s.row?.state ?? `${s.r.status} ${short(s.r.text)}` }; })
    .then(() => 'ready', (e) => e.message);
  await until('the line about the build', 30_000, async () => ({ done: linesWith(logSince(n, logFrom), `Built read graph ${readGraph} `).length > 0 })).catch(() => {});
  const log = logSince(n, logFrom);
  const goesOn = linesWith(log, 'read-graph build(s) an earlier process left go on where they stopped'), built = linesWith(log, `Built read graph ${readGraph} `).at(-1);
  const past = Number(/going on past (\d+) member graph\(s\)/.exec(built ?? '')?.[1] ?? 0);
  if (OLD) {
    check('2 old: the build starts over', goesOn.length === 0 && past === 0, 'no line about going on', `${goesOn.length} line(s), ${past} graphs skipped`, goesOn[0]);
  } else {
    check('2 the start says the build goes on', goesOn.length === 1, '1 line "… go on where they stopped"', `${goesOn.length}`, linesWith(log, 'read graph').slice(0, 2).join(' ') || log.slice(-2).join(' '));
    check('2 the build goes on past what was copied', past > 0 && past <= K.graphs, `between 1 and ${K.graphs} graphs skipped`, `${past}`, built);
    if (built) say(`       ${short(built.slice(built.indexOf('Built read graph')), 320)}`);
  }
  check('2 the build ends', ready === 'ready', 'ready', ready);
  const perGraph = async (where) => new Map((await ask(`SELECT ?o (COUNT(*) AS ?n) WHERE { ${where} } GROUP BY ?o`)).map((b) => [b.o.value, Number(b.n.value)]));
  const inRead = await perGraph(`GRAPH <${readGraph}> { ?s <${IN}> ?o }`);
  const inSource = await perGraph(`GRAPH ?g { ?s <${IN}> ?o } FILTER(STRSTARTS(STR(?g), "${root}/_shared_memory/"))`);
  const sum = (m) => [...m.values()].reduce((a, b) => a + b, 0), numbers = [...Array(K.graphs).keys()].map(String);
  const off = numbers.filter((i) => inRead.get(i) !== K.triplesPerGraph || inSource.get(i) !== K.triplesPerGraph);
  check('2 the read graph holds the same as its graphs', off.length === 0 && sum(inRead) === total && sum(inSource) === total, `${total} triples in both, each graph whole`, `read graph ${sum(inRead)}, graphs ${sum(inSource)}, ${off.length} graph(s) differ`, off.slice(0, 3).map((i) => `graph ${Number(i) + 1}: read ${inRead.get(i) ?? 0}, source ${inSource.get(i) ?? 0}`).join('; '));
  const r = await call(n, 'POST', '/api/store/read-graphs/check', { mode: 'full' }, 600_000), mine = r.json?.results?.find((x) => x.readGraph === readGraph);
  check('2 the node\'s own full check', mine?.outcome === 'consistent', 'consistent', mine?.outcome ?? `${r.status}`, mine ?? r.text);
  await undoTo(from);
}

// ---- 3: more saved graphs than may load at once ----
async function waitingGraphs() {
  const from = undo.length, rows = 5;
  const n = await addTemporary('waiting', { maxRehydratedContextGraphSubscriptions: K.cap });
  const graphs = [];
  for (let i = 0; i < K.waitingGraphs; i += 1) { const cg = await makeGraph(1, `wait-${i}`); await shareAsset(1, cg, `wait-${i}-a`, rows); graphs.push(cg); }
  for (const contextGraphId of graphs) {
    await until('a subscription', 120_000, async () => { const r = await call(n, 'POST', '/api/context-graph/subscribe', { contextGraphId }); return { done: (r.status >= 200 && r.status < 300) || r.status === 409, last: `${r.status} ${short(r.text)}` }; }, 2_000);
  }
  for (const cg of graphs) await waitCount(n, cg, rows, 300_000);
  say(`node ${n} has all ${graphs.length} graphs; it may load ${K.cap} at once after a restart`);
  await stopNode(n);
  const logFrom = logSize(n), begun = Date.now(); let started; devnet(['start-node', n]).then((r) => { started = r; });
  await until(`an answer of node ${n}`, K.readyS * 1000, async () => ({ done: await up(n) }), 100);
  // The limit's rows are the ones the node itself names as waiting (dormantReasons.activationCap).
  const asks = new Map(graphs.map((cg) => [cg, []]));
  const round = async () => Promise.all(graphs.map(async (cg) => { const r = await count(n, cg); asks.get(cg).push({ at: (Date.now() - begun) / 1000, ...r }); }));
  const waitingNow = async () => (await call(n, 'GET', '/api/context-graph/subscriptions')).json?.rehydration?.dormantReasons?.activationCap ?? [];
  const first = await waitingNow(); await round();
  const second = await waitingNow(); const waiting = graphs.filter((cg) => first.includes(cg) && second.includes(cg));
  let rightSince;
  await until('all graphs right', K.loadMs, async () => {
    await round(); const all = graphs.every((cg) => asks.get(cg).at(-1).n === rows);
    rightSince = all ? rightSince ?? Date.now() : undefined;
    return { done: rightSince !== undefined && Date.now() - rightSince >= K.afterMs, last: graphs.map((cg) => told(asks.get(cg).at(-1))).join(' | ') };
  }, 250).catch((e) => say(`       ${e.message}`));
  await until('the end of the start command', 60_000, async () => ({ done: started !== undefined }));
  // READ_AUTHORITY texts in packages/cli/src/daemon/http-utils.ts
  const LOADING = 'Shared memory of this Context Graph is still loading. Ask again shortly, or ask for published data only.';
  const says = (a) => a.status === 503 && a.json?.error === LOADING && a.json?.code === 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE' && a.json?.retryable === true && a.retryAfter === '3';
  const capLine = linesWith(logSince(n, logFrom), 'context-graph subscription(s) left dormant by the activation cap');
  const inLog = Number(/(\d+) context-graph subscription\(s\) left dormant by the activation cap/.exec(capLine[0] ?? '')?.[1] ?? 0);
  const least = K.waitingGraphs - K.cap;
  check('3 the log at the start', inLog >= least, `at least ${least} left waiting by the limit`, `${inLog}`, linesWith(logSince(n, logFrom), 'subscription').slice(0, 2).join(' '));
  check('3 the node\'s list of waiting graphs', waiting.length >= least, `at least ${least} of ${graphs.length}`, `${waiting.length}`);
  const wrongAnswers = [], silent = [], others = new Map(); let loading = 0, total = 0;
  for (const [cg, list] of asks) {
    for (const a of list) {
      total += 1; if (says(a)) loading += 1;
      else if (a.n !== rows && !(a.status === 503 && a.json?.retryable === true)) wrongAnswers.push({ cg, ...a });
      else if (a.n !== rows) others.set(short(a.json.error, 160), (others.get(short(a.json.error, 160)) ?? 0) + 1);
    }
    if (waiting.includes(cg) && !says(list[0])) silent.push(`after ${list[0].at.toFixed(0)} s: ${told(list[0])}`);
  }
  if (OLD) {
    const empty = wrongAnswers.filter((a) => a.status === 200 && waiting.includes(a.cg));
    check('3 old: a waiting graph looks empty', empty.length > 0, 'at least one 200 with 0', `${empty.length} of ${total} answers`, `first answers: ${waiting.map((cg) => told(asks.get(cg)[0])).join(' | ')}`);
  } else {
    check('3 each waiting graph says it is loading', waiting.length > 0 && silent.length === 0, `503 "${LOADING}", Retry-After 3`, `${waiting.length - silent.length} of ${waiting.length} (${loading} such answers in all)`, silent[0] ?? 'no graph was waiting');
    check('3 no wrong answer in between', wrongAnswers.length === 0, `every other answer ${rows}`, `${wrongAnswers.length} wrong of ${total}`, wrongAnswers.slice(0, 3).map((a) => `after ${a.at.toFixed(0)} s: ${told(a)}`).join('; '));
    for (const [text, times] of others) say(`       also ${times} times 503 "${text}"`);
  }
  const at = graphs.map((cg) => asks.get(cg).find((a) => a.n === rows)?.at), done = graphs.filter((cg) => asks.get(cg).at(-1).n === rows).length;
  check('3 all graphs load', done === graphs.length, `${graphs.length} with ${rows}`, `${done}, after ${at.map((x) => (x === undefined ? '-' : x.toFixed(0))).join(', ')} s`, graphs.map((cg) => told(asks.get(cg).at(-1))).join(' | '));
  await undoTo(from);
}

// ---- 4: killed while config.json is saved ----
async function killedSave() {
  const from = undo.length, n = await addTemporary('config', {});
  await stopNode(n);
  // A long value the node keeps but does not use, so that a save takes some milliseconds (saveConfig, packages/cli/src/config.ts, writes every key back).
  const file = join(home(n), 'config.json'), path0 = config(n); path0.startsLivePadding = 'x'.repeat(K.padBytes);
  writeFileSync(file, JSON.stringify(path0, null, 2));
  await startNode(n);
  let cut = 0, whole = 0, inside = 0, startsRight = 0, good = readFileSync(file); const bad = [];
  for (let k = 0; k < K.kills; k += 1) {
    guard();
    const worker = workerPid(n), supervisor = supervisorPid(n); need(worker && supervisor, 'the PID files name no worker and supervisor of this node');
    const size = statSync(file).size, port = config(n).apiPort, days = 40 + k;
    // The saves are asked for by a process of its own: the loop below must not pause.
    const child = spawn(process.execPath, ['-e', `
      const t = process.env.SL_TOKEN; let i = 0;
      (async () => { for (;;) { try { await fetch('http://127.0.0.1:${port}/api/settings/shared-memory-ttl', { method: 'PUT', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify({ ttlDays: ${days} + (i++ % 2) * 100 }) }); } catch { await new Promise((r) => setTimeout(r, 20)); } } })();
      setTimeout(() => process.exit(0), 60000);`], { stdio: 'ignore', env: { PATH: process.env.PATH, SL_TOKEN: token(n) } });
    children.add(child); child.on('close', () => children.delete(child));
    // config-saves.ts, replaceConfigFile: config.json.tmp.<pid>.<time> beside the file, flushed, renamed over it. The code before wrote into config.json itself.
    // Each round waits for another part of that file: just made, some of it, half, most, all of it.
    const part = [0, 0.1, 0.5, 0.9, 1, 0.3][k % 6] * size, prefix = `config.json.tmp.${worker}.`; let caught;
    const end = Date.now() + 45_000;
    await sleep(500);
    for (let turns = 1; !caught && Date.now() < end; turns += 1) {
      if (turns % 2_000 === 0) { await sleep(0); guard(); } // a moment for Ctrl-C
      if (OLD) { const s = statSync(file).size; if (s < size * 0.9) caught = `config.json at ${s} of ${size} bytes`; continue; }
      const name = readdirSync(home(n)).find((f) => f.startsWith(prefix)); if (!name) continue;
      // Stays with this one save until it is far enough or has been renamed.
      for (;;) { let s; try { s = statSync(join(home(n), name)).size; } catch { break; } if (s >= Math.min(part, size * 0.99)) { caught = `the new file at ${s} of about ${size} bytes`; break; } }
    }
    process.kill(worker, 'SIGKILL'); try { process.kill(supervisor, 'SIGKILL'); } catch { /* it ended with its worker */ }
    child.kill('SIGKILL');
    await until('the end of both processes', 20_000, async () => ({ done: !alive(worker) && !alive(supervisor) }), 50);
    if (caught) inside += 1;
    const text = readFileSync(file); let parsed; try { parsed = JSON.parse(text.toString('utf8')); } catch (e) { bad.push(`round ${k + 1}: ${text.length} of ${size} bytes, ${short(e.message, 80)}`); }
    const left = readdirSync(home(n)).filter((f) => f.startsWith(prefix)).length;
    say(`       round ${k + 1}: ${caught ?? 'no save was caught in the middle'}; config.json ${text.length} bytes, ${parsed ? 'whole' : 'CUT OFF'}, ${left} unfinished file(s) beside it`);
    if (!parsed) { cut += 1; writeFileSync(file, good); } else {
      if (parsed.startsLivePadding?.length === K.padBytes && parsed.apiPort === port) whole += 1; else bad.push(`round ${k + 1}: JSON, but keys are missing`);
      good = text;
    }
    if (OLD && cut > 0) break;
    await startNode(n);
    const ttl = await call(n, 'GET', '/api/settings/shared-memory-ttl'), wantedMs = parsed?.sharedMemoryTtlMs;
    if (ttl.status === 200 && (wantedMs === undefined || ttl.json?.ttlMs === wantedMs)) startsRight += 1; else bad.push(`round ${k + 1}: after the start ${ttl.status} ${short(ttl.text, 100)}, the file said ${wantedMs}`);
  }
  if (OLD) check('4 old: a kill cuts the file off', cut > 0, 'at least 1 file that is no JSON', `${cut}`, 'the kill never met a save in the middle; run it again');
  else {
    check('4 the kills met a save in the middle', inside >= Math.ceil(K.kills / 2), `at least ${Math.ceil(K.kills / 2)} of ${K.kills}`, `${inside}`, 'without them the next line proves little');
    check('4 config.json after each kill', whole === K.kills, `${K.kills} times whole`, `${whole}`, bad.join('; '));
    check('4 the node starts after each kill', startsRight === K.kills, `${K.kills} times, with the setting of the file`, `${startsRight}`, bad.join('; '));
  }
  await undoTo(from);
}

// ---- 5: another contract address in the Hub ----
async function otherContract() {
  const from = undo.length, NAME = 'KnowledgeAssetsLifecycle', nodes = [1, 2, 3, 4];
  for (const n of nodes) need(await up(n), `node ${n} must be up first`);
  const hubAbi = ['function owner() view returns (address)', 'function getContractAddress(string) view returns (address)', 'function setContractAddress(string,address)'];
  const read = new ethers.Contract(base.chain.hubAddress, hubAbi, provider), owner = await read.owner(), old = await read.getContractAddress(NAME);
  const accounts = await provider.send('eth_accounts', []);
  need(accounts.some((a) => a.toLowerCase() === owner.toLowerCase()), 'the Hub\'s owner is no open account of this chain, so this case can\'t run here');
  const signer = await provider.getSigner(owner), hub = read.connect(signer);
  let artifact;
  for (const d of ['artifacts-devnet', 'artifacts']) { try { artifact ??= JSON.parse(readFileSync(join(tree, `packages/evm-module/${d}/contracts/${NAME}.sol/${NAME}.json`), 'utf8')); } catch { /* the next one */ } }
  need(artifact?.bytecode?.length > 2, `the tree has no built ${NAME}`);
  need(await provider.getCode(old) !== '0x', 'the Hub names no contract');
  const cg = await makeGraph(1, 'contract');
  const publish = async (name) => {
    await shareAsset(1, cg, name, 3); const t = Date.now();
    const r = await call(1, 'POST', `/api/knowledge-assets/${name}/vm/publish`, { contextGraphId: cg }, 240_000);
    const receipt = r.json?.txHash ? await provider.getTransactionReceipt(r.json.txHash) : null;
    return { ok: r.status === 200, to: receipt?.to?.toLowerCase(), told: `${r.status}${receipt ? `, contract ${receipt.to.slice(0, 10)}…` : ''}, ${((Date.now() - t) / 1000).toFixed(0)} s`, text: r.text };
  };
  const before = await publish('contract-before');
  check('5 a publish before', before.ok && before.to === old.toLowerCase(), `200, contract ${old.slice(0, 10)}…`, before.told, before.text);
  need(before.ok, 'without a publish that works the rest proves nothing');

  const fresh = await new ethers.ContractFactory(artifact.abi, artifact.bytecode, signer).deploy(base.chain.hubAddress);
  await fresh.waitForDeployment(); const next = await fresh.getAddress();
  await (await fresh.initialize()).wait(); // onlyHub allows the Hub's owner
  let pending; const setTo = async (address) => { guard(); await (await hub.setContractAddress(NAME, address)).wait(); need((await read.getContractAddress(NAME)).toLowerCase() === address.toLowerCase(), 'the Hub did not take the address'); };
  later('the old contract address', async () => { await pending?.catch(() => {}); if ((await read.getContractAddress(NAME)).toLowerCase() !== old.toLowerCase()) { await setTo(old); say(`the Hub names ${old.slice(0, 10)}… again; the nodes need up to 36 s to see it`); } });
  await (pending = setTo(next)); say(`the Hub names a new contract ${next.slice(0, 10)}…; waiting ${K.rotationMs / 1000} s, no node is restarted`);
  await sleep(K.rotationMs);
  const after = await publish('contract-after');
  if (OLD) check('5 old: the nodes keep the old address', !(after.ok && after.to === next.toLowerCase()), 'no publish through the new contract', after.told, after.text);
  else check('5 a publish through the new contract', after.ok && after.to === next.toLowerCase(), `200, contract ${next.slice(0, 10)}…`, after.told, after.text);
  await undoTo(from);
  await sleep(K.rotationMs);
  let last = await publish('contract-back');
  if (OLD && !last.ok) { await sleep(K.rotationMs); last = await publish('contract-back-2'); }
  check('5 a publish with the old address back', last.ok && last.to === old.toLowerCase(), `200, contract ${old.slice(0, 10)}…`, last.told, last.ok ? undefined : `${last.text} (if this stays so, restart nodes 1-4)`);
}

// ---- The run ----
let provider, ethers;
try {
  for (const name of readdirSync(dir).filter((f) => /^node\d+$/.test(f))) {
    const c = JSON.parse(readFileSync(join(dir, name, 'config.json'), 'utf8')); token(Number(name.slice(4)));
    for (const url of [c.chain?.rpcUrl, ...(c.chain?.rpcUrls ?? []), ...['url', 'queryEndpoint', 'updateEndpoint'].map((k) => c.store?.options?.[k])].filter(Boolean)) need(isLocal(url), `${name} has an address that is not 127.0.0.1`);
    need(!c.apiHost || ['127.0.0.1', 'localhost'].includes(c.apiHost), `${name} does not listen on 127.0.0.1`);
  }
  ({ ethers } = createRequire(join(tree, 'packages/chain/package.json'))('ethers'));
  provider = new ethers.JsonRpcProvider(base.chain.rpcUrl, undefined, { cacheTimeout: -1 });
  need(BigInt(await provider.send('eth_chainId', [])) === 31337n, 'the chain is not 31337');
  const status = await call(1, 'GET', '/api/status');
  need(status.status === 200 && String(status.json?.chain?.chainId ?? '').endsWith(':31337'), `node 1 is not on chain 31337: ${status.status}`);
  say(`${status.json.version ?? '?'} ${String(status.json.commit ?? '').slice(0, 10)}, run ${run}, --expect ${expect}, cases ${only.join(',')}`);
  setTimeout(() => finish(`not done after ${K.limitMs / 60_000} minutes`), K.limitMs).unref();
  const cases = { 1: ['a slow store at the start', slowStore], 2: ['killed while a read graph is built', killedBuild], 3: ['more saved graphs than load at once', waitingGraphs], 4: ['killed while config.json is saved', killedSave], 5: ['another contract address', otherContract] };
  for (const n of only) {
    if (stopping) break;
    const [title, fn] = cases[n], t = Date.now(), length = undo.length; say(`---- case ${n}: ${title}`);
    // A case that can't go on counts as wrong; the next one still runs, on a network that was put back.
    try { await fn(); } catch (e) { if (stopping) break; checks += 1; wrong += 1; say(`WRONG  ${n} the case stopped: ${short(e?.message ?? e, 700)}`); await undoTo(length); }
    say(`---- case ${n} took ${((Date.now() - t) / 1000).toFixed(0)} s`);
  }
  await finish();
} catch (e) { await finish(e?.message ?? e); }
