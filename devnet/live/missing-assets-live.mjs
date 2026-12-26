// missing-assets-live.mjs --shorten --tree <tree>      once, BEFORE the devnet starts: makes the waits of the built package short
// missing-assets-live.mjs --devnet <tree>/.devnet --tree <tree> [--old 1] [--back 5|3] [--assets 60] [--minutes 10]   Local devnet only.
// How often do two nodes ask each other for published assets that neither of them has, and how soon do they get them once a node that has them is back?
// Needs a fresh six-node devnet, started after --shorten. Nodes 1 to 4 are Cores, 5 and 6 Edges.
//   1  Node 1 makes a public graph, nodes 2 to 5 subscribe, node 1 is stopped. Node 2 publishes a third of the assets and node 5 the others; nodes 2, 3 and 4 sign.
//   2  Nodes 2 to 5 are stopped, node 1 starts, node 6 subscribes. Both see on the chain that the assets exist and can only ask each other.
//   3  For --minutes the questions are counted per node and minute, from the lines "VM exact fetch for …" of its log, with the chain requests from "rpc_usage".
//   4  The node named by --back starts: 5 (an author) or 3 (a Core that signed and is no author). When does the first asset arrive, when has each node all of
//      them with the right values, and were the first questions to node 5 for assets of its own?
//   5  All nodes start. Every node holds every asset, the chain counts as many, and every Core proves again.
// --shorten: ordinary pace after the first "I don't have it" 60 min -> 3 min, longest pause 6 h -> 18 min, pause after no answer 15 min -> 1 min. The turn (one
//   question every 15 s) and the numbers of questions stay. Each constant must be there exactly once with its old value, or nothing is changed.
// --old 1 or 6: this node runs the release before. It is measured the same way, and its pace decides nothing.
// WRONG lines decide: more questions than turns, no arrival in time, a missing asset or value, another number on the chain, a Core without proofs.
// Node 6 joins late, is an Edge and sees only node 1: it goes through the graph at the pace of the ordinary passes (ten positions each, one question per peer
//   and pass), so it gets more time. On 10.2.5 it had asked for 36 of 60 assets after ten minutes and lacked one nine minutes after node 5 came back (25 Dec 2026).
// Usual time 25 to 35 minutes, limit 50. Every node stopped here is started again in every way out. The graph stays on the local chain.
import { spawn } from 'node:child_process'; import { existsSync, readFileSync, writeFileSync } from 'node:fs'; import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
const usage = (why) => { console.log(`RESULT FAIL  ${why}`); process.exit(1); };
if (!arg('tree')) usage('usage: node missing-assets-live.mjs --shorten --tree <tree> | --devnet <tree>/.devnet --tree <tree> [--old 1] [--back 5|3] [--assets 60] [--minutes 10]');
const tree = resolve(arg('tree')), RULE = join(tree, 'packages/agent/dist/vm-recovery-missing-assets.js'), MIN = 60_000;

// ── The short waits ─────────────────────────────────────────────────────────
const SHORT = [
  ['VM_MISSING_ASSET_FRESH_MS', '60 * 60_000', '3 * 60_000', 'ordinary pace after the first "I don\'t have it"'],
  ['VM_MISSING_ASSET_MAX_PAUSE_MS', '6 * 60 * 60_000', '18 * 60_000', 'longest pause'],
  ['VM_MISSING_ASSET_UNDECIDED_PAUSE_MS', '15 * 60_000', '60_000', 'pause after no answer'],
];
/** The values of an exported constant in the built file: one, if all is well. */
const valuesOf = (text, name) => [...text.matchAll(new RegExp(`^export const ${name} = ([^;\\n]+);`, 'gm'))].map((m) => m[1].trim());
if (process.argv.includes('--shorten')) {
  if (!existsSync(RULE)) usage(`${RULE} is not there: the packages are not built, or this version does not have the rule`);
  let text = readFileSync(RULE, 'utf8');
  if (SHORT.every(([name, , short]) => valuesOf(text, name).join() === short)) { console.log('the waits are short already'); process.exit(0); }
  for (const [name, long, short] of SHORT) {
    const found = valuesOf(text, name);
    if (found.length !== 1 || found[0] !== long) usage(`${name} must be in ${RULE} exactly once with ${long}; found ${found.length ? found.join(' and ') : 'nothing'}. Nothing was changed`);
    text = text.replace(`export const ${name} = ${long};`, `export const ${name} = ${short};`);
  }
  writeFileSync(RULE, text); const now = readFileSync(RULE, 'utf8');
  for (const [name, long, short, what] of SHORT) { if (valuesOf(now, name).join() !== short) usage(`${name} was not changed`); console.log(`${what}: ${long} -> ${short} (${name})`); }
  process.exit(0);
}

const OLD = Number(arg('old') ?? 0), BACK = Number(arg('back') ?? 5), COUNT = Number(arg('assets') ?? 60), MINUTES = Number(arg('minutes') ?? 10);
if (!arg('devnet') || ![0, 1, 6].includes(OLD) || ![3, 5].includes(BACK) || !(COUNT >= 9 && COUNT <= 150) || !(MINUTES >= 6 && MINUTES <= 15)) usage('--devnet is needed; --old 1 or 6, --back 5 or 3, --assets 9 to 150, --minutes 6 to 15');
if (!existsSync(RULE) || SHORT.some(([name, , short]) => valuesOf(readFileSync(RULE, 'utf8'), name).join() !== short)) usage('the waits in the built package are not the short ones: run --shorten before the devnet starts');
const FRESH = 3 * MIN, TURN = 15_000, SAVED = 20, LIMIT = 50 * MIN, FIRST_WITHIN = 150_000, ALL_WITHIN = 6 * MIN, LATE = 6, LATE_FIRST_WITHIN = 5 * MIN, LATE_ALL_WITHIN = 15 * MIN;
const ALL = [1, 2, 3, 4, 5, 6], CORES = [1, 2, 3, 4], OWNER = 1, HOLDERS = [2, 3, 4, 5], ASKERS = [1, 6], NAME = 'http://schema.org/name', T0 = Date.now(), run = T0.toString(36);
const dir = resolve(arg('devnet')), script = join(tree, 'scripts/devnet.sh'), home = (n) => join(dir, `node${n}`);

// ── Output, stop and limits ─────────────────────────────────────────────────
process.stdout.on('error', () => {});
const tokens = new Set(), wrong = [], secs = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(0)} s` : 'never'), cut = (t, n = 260) => { const s = String(t ?? '').replace(/\s+/g, ' '); return s.length > n ? `${s.slice(0, n)}…` : s; };
const say = (text) => { let t = String(text); for (const k of tokens) t = t.split(k).join('<token>'); console.log(`${((Date.now() - T0) / 1000).toFixed(0).padStart(5)} s  ${t}`); };
const check = (ok, text) => { say(`${ok ? 'ok    ' : 'WRONG '} ${text}`); if (!ok) wrong.push(cut(text, 200)); return ok; };
let ending = false; const down = new Set(); // nodes that this script stopped
const sleep = async (ms) => { await new Promise((r) => setTimeout(r, ms)); if (ending) throw new Error('stopped'); };
async function end(pass, why) {
  if (ending) return; ending = true;
  for (const n of [...down].sort()) { try { await devnet(['start-node', n]); } catch (e) { pass = false; why += `; node${n} did not start again: ${cut(e.message)}`; } }
  say(`RESULT ${pass ? 'PASS' : 'FAIL'}  ${why}`); process.exit(pass ? 0 : 1);
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { say(`${s}: starting the stopped nodes`); void end(false, `stopped by ${s}`); });
process.on('uncaughtException', (e) => void end(false, `stopped: ${e?.message ?? e}${wrong.length ? ` | ${wrong.join(' | ')}` : ''}`));
process.on('unhandledRejection', (e) => void end(false, `stopped: ${e?.message ?? e}${wrong.length ? ` | ${wrong.join(' | ')}` : ''}`));
setTimeout(() => void end(false, `not done after ${LIMIT / MIN} minutes${wrong.length ? ` | ${wrong.join(' | ')}` : ''}`), LIMIT);

// ── Nodes and chain: 127.0.0.1 only ─────────────────────────────────────────
const nodes = {};
for (const n of ALL) {
  if (!existsSync(join(home(n), 'config.json'))) usage(`no node${n} in ${dir}`);
  const config = JSON.parse(readFileSync(join(home(n), 'config.json'), 'utf8'));
  const token = readFileSync(join(home(n), 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim(); tokens.add(token);
  if (new URL(config.chain?.rpcUrl).hostname !== '127.0.0.1') usage(`local devnet only: node${n} names another chain`);
  nodes[n] = { token, port: config.apiPort ?? 9200 + n, listenPort: config.listenPort, role: config.nodeRole, store: config.store?.backend ?? 'default', rpc: config.chain.rpcUrl, hub: config.chain.hubAddress };
}
async function call(n, method, route, body, ms = 60_000) {
  try {
    const res = await fetch(`http://127.0.0.1:${nodes[n].port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${nodes[n].token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw) ?? {}; } catch { /* raw says it */ }
    return { status: res.status, json, raw };
  } catch (e) { return { status: 0, json: {}, raw: String(e.cause?.code ?? e.message) }; }
}
const good = (r) => r.status >= 200 && r.status < 300 && r.status !== 207, failed = (what, r) => new Error(`${what}: HTTP ${r.status} ${cut(r.raw)}`);
/** Calls again while the node answers "503, retryable". */
async function steady(n, method, route, body, ms) { let r; for (let i = 0; i < 8; i++) { r = await call(n, method, route, body, ms); if (!(r.status === 503 && r.json.retryable)) break; await sleep(2_000); } return r; }
async function until(ms, ask, every = 2_000) { const stop = Date.now() + ms; for (;;) { const v = await ask(); if (v || Date.now() > stop) return v; await sleep(every); } }
/** devnet.sh in a process group of its own, so that Ctrl-C reaches this script only. The version of each node comes from the environment, as at the start. */
async function devnet(args) {
  const child = spawn('bash', [script, ...args.map(String)], { cwd: tree, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env,
    PATH: `${dirname(process.execPath)}:${process.env.PATH}`, DEVNET_DIR: dir, HARDHAT_PORT: new URL(nodes[1].rpc).port, API_PORT_BASE: String(nodes[1].port), LIBP2P_PORT_BASE: String(nodes[1].listenPort) } });
  let out = ''; for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out = (out + d).slice(-4_000); });
  // 'exit', not 'close': the node that is started here may hold the pipes open.
  const code = await new Promise((r) => { child.on('exit', (c) => r(c ?? 1)); child.on('error', (e) => { out += e.message; r(1); }); });
  if (code !== 0) throw new Error(`devnet.sh ${args.join(' ')} ended with ${code}: ${cut(out.slice(-500), 500)}`);
}
const answers = async (n) => (await call(n, 'GET', '/api/status', undefined, 3_000)).status === 200;
async function stop(list) {
  for (const n of list) down.add(n);
  for (const n of list) await devnet(['stop-node', n]);
  for (const n of list) if (await answers(n)) throw new Error(`node${n} still answers after it was stopped`);
}
async function start(n) {
  await devnet(['start-node', n]);
  if (!await until(180_000, () => answers(n))) throw new Error(`node${n} did not come back`);
  down.delete(n);
}
async function connected(n, other) { return ((await call(n, 'GET', '/api/connections', undefined, 5_000)).json.connections ?? []).some((c) => c.peerId === nodes[other].peerId); }
let ethers;
async function chainCount(onChainId) {
  const eth = async (to, face, name, args) => {
    const res = await fetch(nodes[1].rpc, { method: 'POST', signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data: face.encodeFunctionData(name, args) }, 'latest'] }) });
    const json = await res.json(); if (json.error) throw new Error(`${name}: ${cut(json.error.message)}`); return face.decodeFunctionResult(name, json.result)[0];
  };
  ethers ??= createRequire(join(tree, 'packages/chain/package.json'))('ethers').ethers;
  const hub = new ethers.Interface(['function getAssetStorageAddress(string) view returns (address)', 'function getContractAddress(string) view returns (address)']), graphs = new ethers.Interface(['function getContextGraphKaCount(uint256) view returns (uint256)']);
  let at; for (const read of ['getAssetStorageAddress', 'getContractAddress']) { try { at = await eth(nodes[1].hub, hub, read, ['ContextGraphStorage']); } catch { at = undefined; } if (at && BigInt(at) > 0n) break; }
  return Number(await eth(at, graphs, 'getContextGraphKaCount', [BigInt(onChainId)]));
}

// ── Logs: questions, chain requests, proofs ─────────────────────────────────
/** The node's log lines since `from`, each with its time. The lines carry local time, as this script does. A start may have moved older lines to daemon.log.1. */
function lines(n, pattern, from) {
  const all = []; for (const file of ['daemon.log.1', 'daemon.log']) { try { all.push(...readFileSync(join(home(n), file), 'utf8').split('\n')); } catch { /* not there */ } }
  return all.filter((l) => pattern.test(l)).map((text) => ({ text, at: new Date((/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/.exec(text)?.[0] ?? 'x').replace(' ', 'T')).getTime() })).filter((l) => l.at >= from - 999);
}
/** One entry for each asked asset: when, whom, and how it ended. "skipped by …" is no question. */
function questions(n, from) {
  return lines(n, /VM exact fetch for "/, from).flatMap(({ text, at }) => {
    const m = /VM exact fetch for "([^"]*)" from (\S{1,8}?)(?:: requested=(\d+) .*disposition=(\S+)| failed: )/.exec(text); if (!m || m[1] !== graph.cg) return [];
    return Array.from({ length: Number(m[3] ?? 1) }, () => ({ at, peer: m[2], ended: m[4] ?? 'failed' }));
  });
}
const tail = (n) => nodes[n].peerId.slice(-8), ends = (qs) => Object.entries(qs.reduce((s, q) => { s[q.ended] = (s[q.ended] ?? 0) + 1; return s; }, {})).map(([k, v]) => `${v} ${k}`).join(', ') || 'none';
const perMinute = (list, from, to, weight = () => 1) => { const out = Array.from({ length: Math.max(1, Math.round((to - from) / MIN)) }, () => 0); for (const x of list) { const i = Math.floor((x.at - from) / MIN); if (i >= 0 && i < out.length) out[i] += weight(x); } return out; };
/** The node's own record of its questions, with the asset: the log lines name none. At most the last 1000 events, so it is read often. */
const asked = { 1: new Map(), 6: new Map() };
async function readEvents() {
  await Promise.all(ASKERS.map(async (n) => {
    for (const e of ((await call(n, 'GET', `/api/replication/events?cg=${encodeURIComponent(graph.cg)}&limit=1000`, undefined, 10_000)).json.events ?? []).slice().reverse()) if (e.action === 'fetch' && e.ual) asked[n].set(`${e.id ?? ''}|${e.ts}|${e.ordinal}`, { at: Number(e.ts), ual: String(e.ual), ordinal: e.ordinal });
  }));
}
const events = (n) => [...asked[n].values()].sort((a, b) => a.at - b.at);

// ── The graph and its assets ────────────────────────────────────────────────
const graph = { cg: undefined, onChainId: undefined };
async function subscribe(n) {
  const r = await until(120_000, async () => { const x = await call(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: graph.cg }); return good(x) || x.status === 409 ? x : undefined; }, 3_000);
  if (!r) throw new Error(`node${n} could not subscribe to ${graph.cg}`);
}
const onChain = async (n) => ((await call(n, 'GET', '/api/context-graph/list', undefined, 20_000)).json.contextGraphs ?? []).find((g) => g.id === graph.cg)?.onChainId;
async function newGraph() {
  const id = `missing-assets-${run}`, made = await call(OWNER, 'POST', '/api/context-graph/create', { id, name: id, accessPolicy: 0, publishPolicy: 1, register: true }, 150_000);
  graph.cg = made.json.created ?? made.json.contextGraphId ?? made.json.id;
  if (!good(made) || !graph.cg || made.json.registered === false) throw failed('create graph', made);
  await Promise.all(HOLDERS.map(subscribe));
  await Promise.all(HOLDERS.map(async (n) => {
    if (!await until(150_000, () => onChain(n))) throw new Error(`node${n} never saw the on-chain id of ${graph.cg}`);
    // A node takes no write before it holds the graph's own description. It gets that from node 1, so it must have it before node 1 stops. This draft is never shared.
    let r; const ok = await until(150_000, async () => { r = await steady(n, 'POST', '/api/knowledge-assets', { contextGraphId: graph.cg, name: `draft-${n}-${run}`, alsoShareSwm: false, quads: [{ subject: `urn:missing:${run}:draft-${n}`, predicate: 'http://schema.org/description', object: '"Draft"' }] }); return good(r); });
    if (!ok) throw failed(`node${n} takes no write into the graph`, r);
  }));
  graph.onChainId = await onChain(HOLDERS[0]);
  say(`graph ${graph.cg}, on-chain id ${graph.onChainId} (public, open publishing); nodes 2 to 5 follow it`);
}
const assets = Array.from({ length: COUNT }, (_, i) => ({ by: i < Math.floor(COUNT / 3) ? 2 : 5, name: `asset-${i + 1}-${run}`, subject: `urn:missing:${run}:${i + 1}`, value: `Value ${i + 1} of ${run}` }));
async function publish(a) {
  const route = (verb) => `/api/knowledge-assets/${encodeURIComponent(a.name)}/${verb}`; let r;
  r = await steady(a.by, 'POST', '/api/knowledge-assets', { contextGraphId: graph.cg, name: a.name, alsoShareSwm: true, quads: [{ subject: a.subject, predicate: NAME, object: `"${a.value}"` }] }, 90_000);
  for (let i = 0; i < 20 && (r.status === 207 || (r.status === 503 && r.json.retryable)); i++) { await sleep(2_000); r = await call(a.by, 'POST', route('swm/share'), { contextGraphId: graph.cg }, 90_000); }
  if (!good(r)) throw failed(`share ${a.name}`, r);
  for (const began = Date.now(); ;) {
    r = await call(a.by, 'POST', route('vm/publish'), { contextGraphId: graph.cg }, 150_000);
    if (r.status === 200 && (r.json.status ?? 'confirmed') === 'confirmed') break;
    if (Date.now() - began > 180_000) throw failed(`publish ${a.name}`, r);
    await sleep(4_000);
  }
  const id = BigInt(r.json.kaId); a.author = `0x${(id >> 96n).toString(16).padStart(40, '0')}`; a.own = `did:dkg:context-graph:${graph.cg}/_verifiable_memory/${a.author}/${id & ((1n << 96n) - 1n)}`.toLowerCase();
}
const plain = (v) => String(v ?? '').replace(/^"(.*)"(\^\^<[^>]*>|@[\w-]+)?$/s, '$1').replace(/^<(.*)>$/s, '$1');
/** The assets that this node holds as published: the right value, in the graph that the UAL names. */
async function holds(n) {
  const r = await call(n, 'POST', '/api/query', { contextGraphId: graph.cg, includeContextGraphPartitions: true, sparql: `SELECT DISTINCT ?g ?s ?o WHERE { GRAPH ?g { ?s <${NAME}> ?o } FILTER(CONTAINS(STR(?g), "/_verifiable_memory/")) }` }, 30_000);
  if (r.status !== 200) return { error: `HTTP ${r.status} ${cut(r.raw, 120)}`, set: new Set() };
  const rows = new Set((r.json.result?.bindings ?? []).map((b) => `${plain(b.g).toLowerCase()} ${plain(b.s)} ${plain(b.o)}`));
  return { set: new Set(assets.filter((a) => rows.has(`${a.own} ${a.subject} ${a.value}`))), rows: rows.size };
}
/** The same from the published view, which users ask: every asset with its one value. */
async function viewMisses(n) {
  const todo = [...assets], miss = [];
  await Promise.all(Array.from({ length: 6 }, async () => { for (let a; (a = todo.shift());) {
    const r = await steady(n, 'POST', '/api/query', { contextGraphId: graph.cg, view: 'verifiable-memory', sparql: `SELECT ?o WHERE { <${a.subject}> <${NAME}> ?o }` }, 30_000);
    if ([...new Set((r.json.result?.bindings ?? []).map((b) => plain(b.o)))].join('\n') !== a.value) miss.push(a.name);
  } }));
  return miss;
}
/** Waits until these nodes hold everything. */
async function allHold(list, ms, what) {
  let last; const ok = await until(ms, async () => { last = await Promise.all(list.map(holds)); return last.every((h) => h.set.size === COUNT); }, 4_000);
  return { ok, text: `${what}: ${list.map((n, i) => `node${n} ${last[i].set.size} of ${COUNT}${last[i].error ? ` (${last[i].error})` : ''}`).join(', ')}` };
}

// ── 1. The assets come into being without nodes 1 and 6 ─────────────────────
const versions = {};
for (const n of ALL) {
  const r = await call(n, 'GET', '/api/status', undefined, 15_000);
  if (r.status !== 200 || !r.json.peerId) throw failed(`node${n} status`, r);
  if (!String(r.json.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only: node${n} is on chain ${r.json.chain?.chainId}`);
  nodes[n].peerId = r.json.peerId; versions[n] = `${r.json.version}${r.json.commit ? ` ${String(r.json.commit).slice(0, 8)}` : ''}`;
}
say(`${ALL.map((n) => `node${n} ${versions[n]} ${nodes[n].role}/${nodes[n].store}`).join(', ')}; ${COUNT} assets, node${BACK} comes back${OLD ? '; node1 runs the release before' : ''}`);
if (CORES.some((n) => nodes[n].role !== 'core') || [5, 6].some((n) => nodes[n].role !== 'edge')) throw new Error('nodes 1 to 4 must be Cores, 5 and 6 Edges');
if ((versions[1] !== versions[6]) !== (OLD !== 0)) throw new Error(OLD ? 'node1 must run another version than node6' : 'node1 and node6 must run the same version; use --old 1 when node1 runs the release before');
await newGraph(); await stop([1]);
const published = Date.now();
const lanes = (by) => { const todo = assets.filter((a) => a.by === by); return Array.from({ length: 4 }, async () => { for (let a; (a = todo.shift());) await publish(a); }); };
// Node 2 starts first, so that the lowest positions in the graph are not node 5's: a node that asks by position alone would not begin with node 5's own.
const second = lanes(2); await sleep(8_000); await Promise.all([...second, ...lanes(5)]);
const before = await allHold(HOLDERS, 180_000, `${COUNT} assets published in ${secs(Date.now() - published)} while node1 is stopped`); say(before.text);
if (!before.ok) throw new Error(`nodes 2 to 5 must hold everything first; ${before.text}`);

// ── 2. Nobody who has them can be reached ───────────────────────────────────
await stop(HOLDERS); await start(1);
let dialled = 0; const address = readFileSync(join(home(1), 'multiaddr'), 'utf8').trim();
if (!await until(120_000, async () => { if (await connected(6, 1) && await connected(1, 6)) return true; if (Date.now() - dialled > 10_000) { dialled = Date.now(); await call(6, 'POST', '/api/connect', { multiaddr: address }, 15_000); } return false; })) throw new Error('node1 and node6 did not find each other');
const joined = Date.now(); await subscribe(6);
let empty; await until(60_000, async () => { empty = await Promise.all(ASKERS.map(holds)); return empty.every((h) => !h.error); });
if (empty.some((h) => h.error || h.set.size)) throw new Error(`node1 and node6 should hold none of the assets now: ${ASKERS.map((n, i) => `node${n} ${empty[i].error ?? empty[i].set.size}`).join(', ')}`);
say('nodes 2 to 5 are stopped, node1 is back, node6 has joined the graph; the two are connected and hold none of the assets');

// ── 3. The pace ─────────────────────────────────────────────────────────────
let told = Date.now();
while (Date.now() < joined + MINUTES * MIN) {
  await sleep(10_000); await readEvents();
  if (Date.now() - told > 2 * MIN) { told = Date.now(); say(`so far ${ASKERS.map((n) => `node${n} ${questions(n, joined - 2 * MIN).length} questions, for ${new Set(events(n).map((e) => e.ordinal)).size} assets`).join('; ')}`); }
}
if (!await connected(1, 6)) check(false, 'node1 and node6 are still connected at the end of the count');
const until1 = Date.now(), paceOf = {};
for (const n of ASKERS) {
  const old = n === OLD, qs = questions(n, joined - 2 * MIN), absent = qs.filter((q) => q.ended === 'clean-absent');
  // The ordinary pace of an asset ends three minutes after its first "I don't have it"; a question before the first such answer of all starts nothing.
  const first = new Map(); for (const e of events(n)) if (!first.has(e.ordinal) && (old || e.at >= (absent[0]?.at ?? 0) - 2_000)) first.set(e.ordinal, e.at);
  const rpc = lines(n, /\brpc_usage method=\S+ count=\d+/, joined), count = (l) => Number(/ count=(\d+)/.exec(l.text)[1]);
  const begun = Math.min(...qs.map((q) => q.at)), turnsFrom = (absent[0]?.at ?? until1) + FRESH, allOlder = Math.max(...first.values(), 0) + FRESH + 5_000, window = until1 - allOlder;
  const later = qs.filter((q) => q.at >= allOlder), last5 = qs.filter((q) => q.at >= until1 - 5 * MIN), most = SAVED + Math.ceil((until1 - turnsFrom) / TURN) + 1;
  // Turns that may still be saved up when the last five minutes begin.
  const left = Math.min(SAVED, Math.max(0, SAVED + (until1 - 5 * MIN - turnsFrom) / TURN - later.filter((q) => q.at < until1 - 5 * MIN).length)), most5 = Math.ceil(5 * MIN / TURN + 5 + left); paceOf[n] = { later: later.length, last5: last5.length, window };
  say(`PACE  node${n}${old ? ' (release before)' : ''}: ${qs.length} questions in ${secs(until1 - begun)}, per minute since the join ${perMinute(qs, joined, until1).join(' ')}; ended: ${ends(qs)}; asked ${ends(qs.map((q) => ({ ended: `node${ALL.find((x) => tail(x) === q.peer) ?? '?'}` })))}`);
  say(`PACE  node${n}: every asset was older than the ordinary pace ${secs(allOlder - joined)} after the join; since then ${later.length} questions in ${secs(window)} (${(later.length / (window / MIN)).toFixed(1)} a minute), ${last5.length} in the last five minutes; chain requests per minute ${perMinute(rpc, joined, until1, count).join(' ') || '-'}`);
  if (old) continue;
  check(qs.length > 0 && absent.length >= qs.length * 0.8, `node${n}: the questions end with "I don't have it": ${absent.length} of ${qs.length}`);
  if (n === LATE) { check(first.size >= COUNT / 2, `node${n}, which joined late, has asked for at least half of the assets: ${first.size} of ${COUNT}`); if (first.size < COUNT || window < 2 * MIN) continue; }
  else if (!check(first.size === COUNT, `node${n}: asked at least once for every asset: ${first.size} of ${COUNT}`)) continue;
  if (!check(window >= 2 * MIN, `node${n}: at least two minutes to count after the ordinary pace: ${secs(window)}`)) continue;
  check(later.length <= most, `node${n}: at most one question every 15 s and ${SAVED} saved ones: ${later.length}, allowed ${most}`);
  if (window >= 5 * MIN) check(last5.length <= most5, `node${n}: in the last five minutes one question every 15 s and the saved ones that are left: ${last5.length}, allowed ${most5}`);
}
if (OLD) say(`PACE  the same minutes: the release before asked ${paceOf[OLD].last5} times in the last five minutes, this version ${paceOf[OLD === 1 ? 6 : 1].last5} times`);

// ── 4. One that has them is back ────────────────────────────────────────────
const asking = Date.now(), seen = Object.fromEntries(ASKERS.map((n) => [n, { link: undefined, came: [] }]));
let startError; const starting = start(BACK).catch((e) => { startError = e; });
await until(LATE_ALL_WITHIN + MIN, async () => {
  if (startError) throw startError;
  await Promise.all([readEvents(), ...ASKERS.map(async (n) => {
    const s = seen[n]; if (!s.link && await connected(n, BACK)) { s.link = Date.now(); say(`node${n} is connected to node${BACK}, ${secs(s.link - asking)} after its start was asked for`); }
    if (s.came.length === COUNT) return; const h = await holds(n), now = Date.now(); while (s.came.length < h.set.size) s.came.push(now);
  })]);
  return ASKERS.every((n) => seen[n].came.length === COUNT);
}, 2_000);
await starting; if (startError) throw startError;
await sleep(3_000); await readEvents();
const link = Math.min(...ASKERS.map((n) => seen[n].link ?? Infinity));
if (!check(Number.isFinite(link), `node1 or node6 is connected to node${BACK}`)) throw new Error(`nobody was connected to node${BACK}`);
for (const n of ASKERS) {
  const s = seen[n], from = s.link ?? link, at = (k) => (s.came.length >= k ? s.came[k - 1] - from : Infinity), qs = questions(n, from), toBack = qs.filter((q) => q.peer === tail(BACK)), found = qs.filter((q) => q.ended === 'found');
  say(`BACK  node${n}${n === OLD ? ' (release before)' : ''}: since ${s.link ? 'its' : "the other node's"} connection to node${BACK}: first asset after ${secs(at(1))}, half after ${secs(at(Math.ceil(COUNT / 2)))}, all after ${secs(at(COUNT))}; first question to node${BACK} after ${toBack[0] ? secs(Math.max(0, toBack[0].at - from)) : 'never'}; found by a question: ${found.length} (${ends(found.map((q) => ({ ended: `at node${ALL.find((x) => tail(x) === q.peer) ?? '?'}` })))})`);
  if (BACK === 5 && toBack.length) {
    // The log line names the peer and the record names the asset: both are in the order of the questions, the record just before its line.
    const record = events(n).filter((e) => e.at >= from - 5_000); let i = 0; const own = [];
    for (const q of qs) { while (i < record.length && record[i].at < q.at - 90_000) i++; const e = record[i]; const fits = e && e.at <= q.at + 999; if (fits) i++; if (q.peer === tail(5)) own.push(fits ? (e.ual.toLowerCase().includes(assets.at(-1).author) ? 'own' : "node2's") : 'unknown'); }
    say(`BACK  node${n}: the first questions to node5 were for ${own.slice(0, 6).join(', ')}${n === OLD ? '' : ' (the very first may come before the node has looked up who lives on node5)'}`);
  }
  if (n === OLD) { say(`BACK  node${n} (release before) holds ${s.came.length} of ${COUNT} assets at the end of the wait`); continue; }
  const [firstWithin, allWithin] = n === LATE ? [LATE_FIRST_WITHIN, LATE_ALL_WITHIN] : [FIRST_WITHIN, ALL_WITHIN];
  check(at(1) <= firstWithin, `node${n}: the first asset within ${secs(firstWithin)}: ${secs(at(1))}`);
  check(at(COUNT) <= allWithin, `node${n}: all assets with the right values within ${secs(allWithin)}: ${secs(at(COUNT))}, ${s.came.length} of ${COUNT}`);
}

// ── 5. Everybody is back ────────────────────────────────────────────────────
for (const n of [...down].sort()) await start(n);
const allBack = Date.now(), after = await allHold(ALL, 180_000, 'all nodes are back, assets with the right values'); check(after.ok, after.text);
const misses = await Promise.all(ALL.map(viewMisses)); check(misses.every((m) => !m.length), `the published view shows each asset with its one value: ${ALL.map((n, i) => `node${n} ${COUNT - misses[i].length}`).join(', ')} of ${COUNT}`);
const total = await chainCount(graph.onChainId); check(total === COUNT, `the chain counts ${total} assets in the graph, expected ${COUNT}`);
const ticks = (n, from) => lines(n, /\[rs\.tick\.(submitted|already-solved|kc-not-synced|kc-repair-failed)\]/, from).map((l) => ({ ...l, kind: /\[rs\.tick\.([a-z-]+)\]/.exec(l.text)[1] }));
const proves = (n) => { const t = ticks(n, allBack); return t.some((l) => l.kind === 'submitted') && ['submitted', 'already-solved'].includes(t.at(-1).kind); };
await until(Math.min(240_000, Math.max(20_000, LIMIT - 2 * MIN - (Date.now() - T0))), () => CORES.every(proves), 5_000);
check(CORES.every(proves), `every Core sends a proof after all nodes are back, and its last look says solved: ${CORES.map((n) => { const t = ticks(n, allBack); return `node${n} ${t.filter((l) => l.kind === 'submitted').length} sent, last ${t.at(-1)?.kind ?? 'nothing'}`; }).join(', ')}`);
say(`proofs of node1 while nobody had the assets: ${ends(ticks(1, joined).filter((l) => l.at <= until1).map((l) => ({ ended: l.kind })))}`);
await end(!wrong.length, wrong.length ? `${wrong.length} wrong | ${wrong.join(' | ')}` : `${COUNT} assets, node${BACK} came back, ${OLD ? `node${OLD} on the release before` : 'all nodes on this version'}: the pace, the return, the values, the chain and the proofs are as expected`);
