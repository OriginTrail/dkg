// slow-peers-live.mjs --devnet <.devnet> --tree <tree> [--expect fixed|old] [--shares 12] [--only none,four,four-open,two,one,all,private | --only none,places]
// Local devnet only, Linux only: a node catches up while some of its peers have stopped answering without closing their connections.
// Needs a fresh six-node devnet: nodes 1 to 4 are Cores, 5 and 6 Edges. This script adds node 7, an Edge, and removes it at the end. Node 5 owns the graphs, node 7 catches up.
// "Silent" is a node whose processes are halted with SIGSTOP: first its supervisor (it would replace a worker that doesn't answer after about 2.5 minutes), then the worker.
// The numbers come from the node's own pid file and are compared with DKG_HOME of that process, never looked up by name. They go on in every way this script can end; a small
// shell process sees to it even when this script is killed.
// Each public case, with a graph of its own:
//   1  Node 5 makes the graph, the Cores subscribe. Node 7 subscribes to the empty graph and unsubscribes: it then knows the graph's definition. Without that, the job first asks
//      one peer after the other for it, and the silent connections would be gone before the walk begins.
//   2  Node 5 shares --shares assets and publishes two more. Node 7 must hold none of them.
//   3  The stored text of one share is taken out of node 5's folder. Node 5 lists it but can't hand it over; Core 1 can. So a second pass is due after the first walk.
//   4  Some peers fall silent, and node 7 subscribes at once with a catch-up. Core 1 and node 5 always answer, except in the case "all".
//   5  Afterwards the peers go on, the text is put back, and everything published must be there as well.
// Cases: none (nobody silent, to compare), four, four-open (a graph that isn't registered, shares only), two, one, all (all six), private; and, only when named, places.
// What the change makes different can only be seen while four silent peers hold all four places when the first walk ends ("proven without 4 peer(s) still answering" in the log).
// With a node's default limits that doesn't happen in a graph like these: the lists of at most three peers are fetched at once, a fourth silent peer is given up after 10 s without
// having been asked, and its place is free. The case places therefore gives node 7, and only node 7, room for more lists at once (syncResponderSnapshotLimits.local). In it:
//   - Core 1 shares two assets of its own, nothing is published, and the text of one of Core 1's shares is taken away instead of one of node 5's. So node 5's answer is whole, which
//     proves the graph and lets the first walk leave the four silent peers behind, and Core 1 still has more: a second pass is due while the four hold all places.
//   - The text is put back as soon as the first walk has ended. Then the second pass would find it, if it asks.
//   fixed   the second pass waits for a place and then really asks Core 1
//   old     the second pass finds no place, asks nobody and counts all the same
// Run it together with none and before anything else: after none, node 7 knows the owner's peer and asks it first. If the four places were not taken at that moment, the script ends
// with NOT TESTED, never with PASS; everything else is checked all the same. A silent connection is cut after 20 to 55 s by the network layer itself; a place is free when the peer's
// tries are used up, about a minute after the subscribe.
// Checked in both versions: the job ends within 10 minutes; the shares arrive while the others are silent; "done" only when node 5's shares are there; and, only with the change, no
// silent peer that was asked is counted as one that answered. One that was never asked, for want of room on node 7, counts as an answer in both versions; the log says which. Times are
// printed (NUMBERS), not checked.
// Private case: node 7 is the only member. The owner shares one more asset while node 7 is not subscribed, and falls silent. Node 7 subscribes: what does the answer say? Meanwhile it
// shares an asset of its own, which asks the same silent owner for the graph's member list: how long does that take beside the running catch-up?
// About 35 to 45 minutes; the script stops itself after 70. Exit 0 PASS, 1 FAIL, 2 NOT TESTED.
import { spawn } from 'node:child_process'; import { connect } from 'node:net';
import { closeSync, copyFileSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
const CASES = { none: [], four: [2, 3, 4, 6], 'four-open': [2, 3, 4, 6], two: [2, 3], one: [2], all: [1, 2, 3, 4, 5, 6], private: [5], places: [2, 3, 4, 6] };
const dir = arg('devnet') && resolve(arg('devnet')), tree = arg('tree') && resolve(arg('tree')), expect = arg('expect', 'fixed'), fixed = expect === 'fixed';
const SHARES = Number(arg('shares', '12')), ONLY = arg('only', Object.keys(CASES).filter((c) => c !== 'places').join(',')).split(',');
const ROOM = ONLY.includes('places') ? { syncResponderSnapshotLimits: { local: { rows: 10_000, bytesEstimate: 16 * 1024 * 1024 } } } : undefined;
const MIN = 60_000, T0 = Date.now(), run = T0.toString(36), MARKER = '.slow-peers-live';
const LIMIT = 70 * MIN, JOB = 10 * MIN, HOLDERS = 4 * MIN, BACK = 5 * MIN, SHARE_ANSWER = 90_000;
const CORES = [1, 2, 3, 4], OWNER = 5, OTHER = 6, SECOND = 1, ALL = [...CORES, OWNER, OTHER], NEW = 7;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), secs = (ms) => (ms === undefined ? 'never' : `${(ms / 1000).toFixed(1)} s`);
const secrets = new Set(), wrong = [], untested = []; let checks = 0, ending = false;
const cut = (v, n = 260) => { const t = String(typeof v === 'string' ? v : JSON.stringify(v) ?? '').replace(/\s+/g, ' '); return t.length > n ? `${t.slice(0, n)}…` : t; };
const say = (text) => { let t = String(text); for (const k of secrets) t = t.split(k).join('<secret>'); console.log(`${((Date.now() - T0) / 1000).toFixed(0).padStart(5)} s  ${t}`); };
function check(ok, label, expected, came) {
  if (ending) return ok; checks++; say(`${ok ? 'ok    ' : 'WRONG '} ${label} | expected ${expected} | came ${cut(came, 400)}`);
  if (!ok) wrong.push(label); return ok;
}
class NotTested extends Error {}

// ── Halting a node, and letting it go on ────────────────────────────────────
const halted = new Map(); // node → { worker, supervisor, guard }
const home = (n) => join(dir, `node${n}`);
const proc = (pid, file) => { try { return readFileSync(`/proc/${pid}/${file}`, 'utf8'); } catch { return ''; } };
/** Whether this process belongs to the node: its own environment names the node's folder. */
const belongs = (pid, n) => proc(pid, 'environ').split('\0').some((e) => e.startsWith('DKG_HOME=') && resolve(e.slice(9)) === realpathSync(home(n)) || e === `DKG_HOME=${home(n)}`);
const field = (pid, i) => proc(pid, 'stat').replace(/^.*\) /s, '').split(' ')[i]; // 0 is the state, 1 the parent
const signal = (pid, name) => { try { process.kill(pid, name); return true; } catch { return false; } };
function halt(n) {
  const worker = Number(readFileSync(join(home(n), 'daemon.pid'), 'utf8').trim());
  if (!(Number.isInteger(worker) && worker > 1) || !belongs(worker, n)) throw new NotTested(`the number ${worker} in node${n}'s daemon.pid is no process of node${n}`);
  const parent = Number(field(worker, 1)), supervisor = parent > 1 && belongs(parent, n) ? parent : undefined;
  if (!supervisor) say(`node${n} has no supervisor of its own above process ${worker}; only the worker is halted`);
  // Goes on when this script is gone without having done it itself.
  const guard = spawn('sh', ['-c', 'while kill -0 "$0" 2>/dev/null; do sleep 2; done; for p in "$@"; do kill -CONT "$p" 2>/dev/null; done', String(process.pid), String(worker), ...(supervisor ? [String(supervisor)] : [])], { detached: true, stdio: 'ignore' });
  guard.on('error', () => {}); guard.unref(); halted.set(n, { worker, supervisor, guard });
  if (supervisor) signal(supervisor, 'SIGSTOP'); signal(worker, 'SIGSTOP');
}
/** At once and without waiting: also from the last handler of the process. */
function releaseAll() { for (const { worker, supervisor, guard } of halted.values()) { signal(worker, 'SIGCONT'); if (supervisor) signal(supervisor, 'SIGCONT'); if (guard.pid) signal(guard.pid, 'SIGTERM'); } halted.clear(); }
/** The worker first; its supervisor only when the worker answers again, or it would count the silence. */
async function release() {
  const list = [...halted]; for (const [, h] of list) signal(h.worker, 'SIGCONT');
  const slow = (await Promise.all(list.map(async ([n]) => (await until(90_000, async () => (await call(n, 'GET', '/api/status', undefined, 5_000)).status === 200) ? undefined : `node${n}`)))).filter(Boolean);
  releaseAll(); if (slow.length) throw new Error(`${slow.join(' and ')} did not answer within 90 s after going on`);
}
process.on('exit', releaseAll);

// ── A share's text, taken out of the folder of the node that shared it ────────────────────────────
let taken = []; // { from, to } of each file
function files(folder) { let l = []; try { for (const e of readdirSync(folder, { withFileTypes: true })) { const p = join(folder, e.name); if (e.isDirectory()) l = l.concat(files(p)); else if (/^[0-9a-f]{64}\.(nq|json)$/.test(e.name)) l.push(p); } } catch { /* a folder that has just gone */ } return l; }
function takeText(n, subject) {
  const folder = join(home(n), 'swm-public-snapshots');
  const from = files(folder).filter((f) => { try { return statSync(f).size < 1e6 && statSync(f).mtimeMs > T0 - MIN && readFileSync(f, 'utf8').includes(subject); } catch { return false; } });
  if (!from.length) return `no file with that share under node${n}'s swm-public-snapshots`;
  from.forEach((file, i) => { const to = join(home(n), `slow-peers-${run}-${i}.kept`); renameSync(file, to); taken.push({ from: file, to }); }); return undefined;
}
function putBack() { for (const { from, to } of taken.splice(0)) if (existsSync(from)) rmSync(to, { force: true }); else { mkdirSync(dirname(from), { recursive: true }); renameSync(to, from); } }
process.on('exit', () => { try { putBack(); } catch { /* the devnet goes away with its folder */ } });

// ── Ending ──────────────────────────────────────────────────────────────────
let node = null, child = null;
const listening = (port) => new Promise((r) => { const c = connect({ host: '127.0.0.1', port }); c.setTimeout(1000); for (const [e, v] of [['connect', true], ['error', false], ['timeout', false]]) c.once(e, () => { c.destroy(); r(v); }); });
const ours = () => { try { return readFileSync(join(node.home, MARKER), 'utf8').trim() === run; } catch { return false; } };
async function cleanup() {
  const problems = []; const step = async (what, f) => { try { await f(); } catch (e) { problems.push(`${what}: ${e.message}`); } };
  if (child) { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } await sleep(500); }
  await step('the halted nodes', release); releaseAll(); await step('the share\'s text', async () => putBack());
  if (node && ours()) {
    await step(`stopping node${NEW}`, () => devnetSh(['stop-node', String(NEW)], {}, 90_000, true));
    for (let i = 0; i < 60 && await listening(node.port); i++) await sleep(500);
    if (existsSync(join(node.home, 'daemon.log'))) await step('keeping the log', async () => { mkdirSync(join(tree, 'out'), { recursive: true }); copyFileSync(join(node.home, 'daemon.log'), join(tree, 'out', 'node7-daemon.log')); });
    if (await listening(node.port)) problems.push(`node${NEW} still listens on ${node.port}; its folder is kept`); else rmSync(node.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  return problems;
}
async function end(result, why) {
  if (ending) return; ending = true; releaseAll();
  setTimeout(() => { console.log(`RESULT FAIL  the clean-up took over 4 minutes; look at node${NEW} by hand`); process.exit(1); }, 240_000);
  const problems = await cleanup().catch((e) => [e.message]); for (const p of problems) say(`WRONG  clean-up: ${cut(p, 400)}`);
  const last = problems.length ? 'FAIL' : result; say(`RESULT ${last}  (expect ${expect}) ${cut(why, 900)}`); process.exit({ PASS: 0, FAIL: 1, 'NOT TESTED': 2 }[last]);
}
const summary = () => `${checks - wrong.length} of ${checks} checks as expected${wrong.length ? `; wrong: ${wrong.join('; ')}` : ''}${untested.length ? `; not tested: ${untested.join('; ')}` : ''}`;
const stopped = (e) => end(e instanceof NotTested && !wrong.length ? 'NOT TESTED' : 'FAIL', `stopped: ${e?.message ?? e}; ${summary()}`);
for (const e of ['uncaughtException', 'unhandledRejection']) process.on(e, stopped);
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => end(wrong.length ? 'FAIL' : 'NOT TESTED', `stopped by ${s}; ${summary()}`));
setTimeout(() => end(wrong.length ? 'FAIL' : 'NOT TESTED', `not done after ${LIMIT / MIN} minutes; ${summary()}`), LIMIT).unref();

// ── The network ─────────────────────────────────────────────────────────────
const nodes = new Map(); let shEnv = {};
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
function read(n) {
  const config = json(join(home(n), 'config.json')), token = readFileSync(join(home(n), 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim(); secrets.add(token);
  for (const u of JSON.stringify([config.chain, config.store]).match(/\b(?:https?|wss?):\/\/[^"\s]+/g) ?? []) if (new URL(u).hostname !== '127.0.0.1') throw new Error(`local devnet only: node${n} names another host than 127.0.0.1`);
  // A member asks as its own agent; the devnet keeps that token beside the node's.
  let agent; try { agent = Object.values(json(join(home(n), 'agent-keystore.json'))).find((e) => typeof e?.authToken === 'string')?.authToken; } catch { /* the private case says it */ } if (agent) secrets.add(agent);
  nodes.set(n, { ...nodes.get(n), config, token, agent, port: config.apiPort });
}
async function call(n, method, route, body, ms = 60_000, token = nodes.get(n).token) {
  const t = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${nodes.get(n).port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let parsed = {}; try { parsed = JSON.parse(raw) ?? {}; } catch { /* not JSON */ } return { status: res.status, json: parsed, raw, ms: Date.now() - t };
  } catch (e) { return { status: 0, json: {}, raw: String(e.cause?.code ?? e.message), ms: Date.now() - t }; }
}
const good = (r) => r.status >= 200 && r.status < 300 && r.status !== 207, http = (r) => `HTTP ${r?.status} ${cut(r?.raw, 300)}`;
async function until(ms, look, every = 1_000) { const last = Date.now() + ms; for (;;) { const seen = await look(); if (seen || Date.now() > last) return seen; await sleep(every); } }
/** The same, or an error that says what was seen last: `look` hands it to its argument. A step of the set-up, so its failure is NOT TESTED. */
const needs = async (what, ms, look, every) => { let last = 'nothing'; const seen = await until(ms, () => look((v) => { last = v; }), every); if (!seen) throw new NotTested(`${what}: not within ${ms / 1000} s; seen last: ${cut(last, 400)}`); return seen; };
function devnetSh(args, env = {}, ms = 600_000, last = false) {
  if (ending && !last) return new Promise(() => {}); // the clean-up runs: nothing may start the node again
  return new Promise((done, fail) => {
    const p = child = spawn('bash', [join(tree, 'scripts/devnet.sh'), ...args], { cwd: tree, env: { ...process.env, ...shEnv, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = ''; for (const stream of [p.stdout, p.stderr]) stream.on('data', (d) => { out = (out + d).slice(-2000); });
    const timer = setTimeout(() => { try { process.kill(-p.pid, 'SIGTERM'); } catch { /* gone */ } fail(new Error(`devnet.sh ${args.join(' ')} took over ${ms / 1000} s`)); }, ms);
    p.on('error', (e) => { clearTimeout(timer); fail(e); });
    // `exit`, not `close`: the node's supervisor may keep the pipes open.
    p.on('exit', (code) => { clearTimeout(timer); if (child === p) child = null; p.stdout.destroy(); p.stderr.destroy(); code === 0 ? done(out) : fail(new Error(`devnet.sh ${args.join(' ')} ended with ${code}: ${cut(out.slice(-300).replace(/^.*(token|bearer).*$/gim, ''))}`)); });
  });
}
async function who(n) {
  const id = await needs(`node${n} says who it is`, MIN, async (saw) => { const r = await call(n, 'GET', '/api/agent/identity'); saw(http(r)); return r.json.agentAddress && r.json.peerId ? r.json : undefined; });
  const multiaddr = readFileSync(join(home(n), 'multiaddr'), 'utf8').trim(); if (!multiaddr.startsWith('/ip4/127.0.0.1/')) throw new Error(`local devnet only: node${n} is not at 127.0.0.1`);
  Object.assign(nodes.get(n), { address: id.agentAddress, peerId: id.peerId, multiaddr });
}
/** `from` has a direct connection to each of `to`. */
async function connected(from, to) {
  await needs(`node${from} is connected to node${to.join(', node')}`, 120_000, async (saw) => {
    const r = await call(from, 'GET', '/api/connections', undefined, 15_000); if (!Array.isArray(r.json.connections)) { saw(http(r)); return false; }
    const direct = new Set(r.json.connections.filter((c) => c.transport === 'direct').map((c) => c.peerId)), missing = to.filter((n) => !direct.has(nodes.get(n).peerId));
    saw(`missing node${missing.join(', node')}`); if (!missing.length) return true;
    await Promise.all(missing.map((n) => call(from, 'POST', '/api/connect', { multiaddr: nodes.get(n).multiaddr }, 30_000))); return false;
  }, 2_000);
}
async function setUp() {
  if (!dir || !tree || !['old', 'fixed'].includes(expect) || !(Number.isInteger(SHARES) && SHARES >= 3 && SHARES <= 100) || ONLY.some((c) => !CASES[c]) || (ROOM && ONLY.some((c) => c !== 'none' && c !== 'places'))) throw new Error(`usage: node slow-peers-live.mjs --devnet <.devnet folder> --tree <tree> [--expect fixed|old] [--shares 3..100] [--only ${Object.keys(CASES).join(',')}] (places only alone or with none)`);
  if (process.platform !== 'linux') throw new Error('Linux only: the owner of a process is read from /proc');
  if (!existsSync(join(tree, 'scripts/devnet.sh'))) throw new Error(`no scripts/devnet.sh in ${tree}`);
  for (const n of ALL) { if (!existsSync(join(home(n), 'config.json'))) throw new Error(`no node${n} in ${dir}`); read(n); }
  if (existsSync(home(NEW))) throw new Error(`node${NEW} exists already; this script needs a fresh six-node devnet`);
  const first = nodes.get(1).config, chainUrl = first.chain.rpcUrl;
  const chain = await (await fetch(chainUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}', signal: AbortSignal.timeout(15_000) })).json();
  if (Number(chain.result) !== 31337) throw new Error('local devnet only: the chain id is not 31337');
  for (const n of ALL) { const r = await call(n, 'GET', '/api/status', undefined, 15_000); if (!String(r.json.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only: node${n} answers HTTP ${r.status}, chain ${r.json.chain?.chainId}`); }
  const port = Number(first.apiPort) + NEW - 1; if (await listening(port)) throw new Error(`port ${port} of node${NEW} is in use`);
  shEnv = { DEVNET_DIR: dir, HARDHAT_PORT: new URL(chainUrl).port, API_PORT_BASE: String(first.apiPort), LIBP2P_PORT_BASE: String(first.listenPort), NUM_CORE_NODES: String(CORES.length), PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}` };
  node = { port, home: home(NEW) }; say(`adding node${NEW}, an Edge${ROOM ? `, with ${JSON.stringify(ROOM)}` : ''}; expect ${expect}`);
  await devnetSh(['addnode', String(NEW), 'edge'], { DEVNET_ADDNODE_MARK_NAME: MARKER, DEVNET_ADDNODE_MARK_TEXT: run, ...(ROOM ? { DEVNET_ADDNODE_CONFIG_OVERRIDES: JSON.stringify(ROOM) } : {}) });
  if (!ours()) throw new Error(`node${NEW} was not made by this script`); read(NEW); if (nodes.get(NEW).port !== port) throw new Error(`node${NEW} did not take its port`);
  const status = await needs(`node${NEW} answers`, 180_000, async (saw) => { const r = await call(NEW, 'GET', '/api/status', undefined, 15_000); saw(http(r)); return r.status === 200 && r.json; });
  if (!String(status.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only: node${NEW} is on chain ${status.chain?.chainId}`);
  for (const n of [...ALL, NEW]) await who(n);
  say(`version ${status.version}, commit ${status.commit ?? '-'}; stores: ${[...ALL, NEW].map((n) => `node${n} ${nodes.get(n).config.store?.backend ?? 'default'}`).join(', ')}`);
}

// ── Graphs, assets, and what a node holds ───────────────────────────────────
const HOLDS = 'urn:slow-peers:asset', subjectOf = (name) => `urn:slow-peers:${run}:${name}`;
const quads = (name) => [{ subject: subjectOf(name), predicate: HOLDS, object: `"${name}"` }, { subject: subjectOf(name), predicate: 'http://schema.org/name', object: `"Asset ${name}"` }];
async function newGraph(body) {
  let r; for (let i = 0; i < 10; i++) { r = await call(OWNER, 'POST', '/api/context-graph/create', body, 180_000); if (!(r.status === 503 && r.json.retryable)) break; await sleep(3_000); }
  const cg = r.json.created ?? r.json.contextGraphId ?? r.json.id; if (!good(r) || !cg || (body.register && r.json.registered === false)) throw new NotTested(`make the graph: ${http(r)}`); return cg;
}
async function share(n, cg, name, token) {
  let r, made = false;
  await needs(`node${n} shares ${name}`, 3 * MIN, async (saw) => {
    r = made ? await call(n, 'POST', `/api/knowledge-assets/${name}/swm/share`, { contextGraphId: cg }, 120_000, token) : await call(n, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name, quads: quads(name), alsoShareSwm: true }, 120_000, token);
    saw(http(r)); made ||= [207, 409].includes(r.status); return good(r); // 409: the asset is there from the try before, only its share is missing
  }, 2_000);
}
const publish = (cg, name) => needs(`node${OWNER} publishes ${name}`, 5 * MIN, async (saw) => { const r = await call(OWNER, 'POST', `/api/knowledge-assets/${name}/vm/publish`, { contextGraphId: cg }, 150_000); saw(http(r)); return r.status === 200 && (r.json.status ?? 'confirmed') === 'confirmed'; }, 5_000);
const trouble = {};
/** The names a node can read, shared or published. */
async function held(n, cg, token) {
  const names = new Set(); trouble[n] = undefined;
  await Promise.all(['shared-working-memory', 'verifiable-memory'].map(async (view) => {
    const r = await call(n, 'POST', '/api/query', { contextGraphId: cg, view, sparql: `SELECT DISTINCT ?o WHERE { ?s <${HOLDS}> ?o }` }, 20_000, token);
    if (r.status !== 200 || !Array.isArray(r.json.result?.bindings)) { trouble[n] = `${view}: ${http(r)}`; return; }
    for (const b of r.json.result.bindings) names.add(String(b.o?.value ?? b.o).replace(/^"(.*?)"(\^\^.*|@.*)?$/s, '$1'));
  }));
  return names;
}
const holdAll = (n, cg, names, ms, token) => needs(`node${n} holds all ${names.length} assets`, ms, async (saw) => { const has = await held(n, cg, token); saw(`missing ${names.filter((x) => !has.has(x)).join(', ')}${trouble[n] ? `; ${trouble[n]}` : ''}`); return names.every((x) => has.has(x)); }, 2_000);
const subscribe = (n, cg, body = {}, token) => call(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg, includeSharedMemory: true, ...body }, 180_000, token);
const subscribed = (n, cg, token) => needs(`node${n} subscribes`, 3 * MIN, async (saw) => { const r = await subscribe(n, cg, {}, token); saw(http(r)); return (good(r) || r.status === 409) && r; }, 3_000);
const unsubscribe = async (cg, token) => { const r = await call(NEW, 'POST', '/api/context-graph/unsubscribe', { contextGraphId: cg }, 30_000, token); if (!good(r)) say(`node${NEW} could not unsubscribe: ${http(r)}`); return good(r); };
const status = (id, token) => call(NEW, 'GET', `/api/sync/catchup-status?jobId=${encodeURIComponent(id)}`, undefined, 20_000, token);
const over = (r) => r.status === 200 && r.json.jobStatus && !['queued', 'running'].includes(r.json.jobStatus);

/** Node 7's log from now on, line by line, each with the time at which it was seen. */
function follow(cg) {
  const file = join(home(NEW), 'daemon.log'), lines = []; let at = 0, rest = ''; try { at = statSync(file).size; } catch { /* starts at 0 */ }
  return { lines, look() {
    try { const f = openSync(file, 'r'); try { const size = fstatSync(f).size; if (size < at) { at = 0; rest = ''; } const b = Buffer.alloc(size - at); readSync(f, b, 0, b.length, at); at = size;
      const parts = (rest + b.toString('utf8')).split('\n'); rest = parts.pop(); for (const text of parts) if (text.includes(cg)) lines.push({ t: Date.now(), text }); } finally { closeSync(f); } } catch { /* next time */ }
  } };
}
function answer(j) {
  const r = j.result ?? {}, m = r.diagnostics?.sharedMemory ?? {}, c = m.swmCoverage;
  return `${j.jobStatus}${j.error ? `, "${cut(j.error, 220)}"` : ''}; peers tried ${r.peersTried ?? '-'}, answered ${r.peersResponded ?? '-'}, succeeded ${r.peersSucceeded ?? '-'}, not asked ${r.peersNotAttempted ?? 0}, denied ${r.denied ?? '-'} (${r.deniedPeers ?? 0}), waiting for this node ${r.deferredBackpressure ?? 0}`
    + `, not run ${JSON.stringify(r.planesNotAttempted ?? {})}; shared memory: failed peers ${m.failedPeers ?? '-'}, further passes ${m.continuationPasses ?? 0}, stopped by ${m.continuationStopReason ?? '-'}, texts ${c ? `${c.snapshotsResolved} of ${c.snapshotsTotal}` : '-'}`;
}
/** Watches one catch-up to its end: job, assets, log. Returns the times since `began`. */
async function watch(cg, id, names, began, log, token, each = () => {}) {
  const seen = new Map(); let last, endedAt, atEnd; const look = async () => { const has = await held(NEW, cg, token); for (const x of names) if (has.has(x) && !seen.has(x)) seen.set(x, Date.now() - began); };
  await until(JOB - (Date.now() - began), async () => {
    log.look(); each(); await look();
    if (endedAt === undefined) { last = await status(id, token); if (over(last)) { endedAt = Date.now() - began; await look(); atEnd = seen.size; } }
    return endedAt !== undefined && seen.size === names.length;
  }, 500);
  log.look(); return { last, endedAt, atEnd, seen, first: seen.size ? Math.min(...seen.values()) : undefined, all: seen.size === names.length ? Math.max(...seen.values()) : undefined };
}

// ── The public cases ────────────────────────────────────────────────────────
let seenPass = false;
async function publicCase(name) {
  const silent = CASES[name], places = name === 'places', register = name !== 'four-open', everybody = silent.length === ALL.length; let cg;
  say(`── ${name}: ${silent.length ? `node${silent.join(', node')} silent` : 'nobody silent'}${register ? '' : ', a graph that is not registered'}`);
  try {
    await connected(OWNER, [...CORES]); await connected(NEW, ALL);
    cg = await newGraph({ id: `${nodes.get(OWNER).address}/slow-peers-${name}-${run}`, name: `slow peers ${name} ${run}`, accessPolicy: 0, publishPolicy: 1, register });
    await Promise.all(CORES.map((n) => subscribed(n, cg)));
    const visit = await subscribed(NEW, cg); let v;
    await until(3 * MIN, async () => { if (!visit.json.catchup?.jobId) return true; v = await status(visit.json.catchup.jobId); return over(v); }, 1_000);
    if (!await unsubscribe(cg)) throw new NotTested(`node${NEW} stays subscribed`);
    say(`node${NEW} knows the empty graph (its catch-up ended ${v?.json.jobStatus ?? '-'}) and has unsubscribed`);
    const shares = Array.from({ length: SHARES }, (_, i) => `${name}-s${String(i + 1).padStart(2, '0')}`), published = register && !places ? [`${name}-p1`, `${name}-p2`] : [], second = places ? [`${name}-c1`, `${name}-c2`] : [];
    for (const x of [...shares, ...published]) await share(OWNER, cg, x); for (const x of published) await publish(cg, x); for (const x of second) await share(SECOND, cg, x);
    const all = [...shares, ...published, ...second]; await holdAll(OWNER, cg, all, HOLDERS); await holdAll(1, cg, all, HOLDERS);
    const early = await held(NEW, cg); if (early.size) throw new NotTested(`node${NEW} holds ${early.size} of ${all.length} assets before it subscribes`);
    let staged; if (!everybody) { const [from, gone] = places ? [SECOND, second[0]] : [OWNER, shares[Math.floor(SHARES / 2)]], problem = takeText(from, subjectOf(gone)); staged = !problem; say(problem ? `no second pass can be asked for: ${problem}` : `the text of ${gone} is out of node${from}'s folder`); }
    // The connections must stand at the moment when the peers fall silent, and the subscribe follows at once.
    await connected(NEW, ALL); const log = follow(cg); for (const n of silent) halt(n);
    const notHalted = silent.filter((n) => field(halted.get(n).worker, 0) !== 'T'); if (notHalted.length) { await sleep(200); const still = silent.filter((n) => field(halted.get(n).worker, 0) !== 'T'); if (still.length) throw new NotTested(`node${still.join(', node')} could not be halted`); }
    const began = Date.now(), r = await subscribe(NEW, cg, { forceCatchup: true }), id = r.json.catchup?.jobId;
    say(`subscribe answered HTTP ${r.status} after ${secs(r.ms)}${id ? '' : `: ${cut(r.raw, 300)}`}`);
    if (everybody && !id) check(r.status >= 400, `${name}: the subscribe is answered`, 'an answer that says it is refused', http(r));
    else if (!id) throw new NotTested(`the subscribe started no catch-up: ${http(r)}`);
    else {
      const w = await watch(cg, id, everybody ? [] : shares, began, log, undefined, () => { if (places && taken.length && log.lines.some((l) => LEFT.test(l.text))) { putBack(); say(`the first walk has ended; the text is back in node${SECOND}'s folder`); } }), j = w.last?.json ?? {}, answered = j.result?.peersResponded ?? 0, unasked = notAsked(log.lines, silent);
      say(`NUMBERS ${name}: first share after ${secs(w.first)}, all ${shares.length} after ${secs(everybody ? undefined : w.all)}, job over after ${secs(w.endedAt)}`); say(`answer: ${answer(j)}`);
      if (unasked.length) say(`node${unasked.join(', node')} ended without having been asked: node${NEW} had no room for another list`);
      if (places) { const has = await held(NEW, cg); say(`node${SECOND}'s shares after the job: ${second.map((x) => `${x} ${has.has(x) ? 'there' : 'missing'}`).join(', ')}`); }
      for (const l of log.lines.filter((x) => /catchup peer order|still answering|Catch-up SWM pass/.test(x.text))) say(`  log, ${secs(l.t - began)}: ${cut(l.text.replace(/^.*?(?=catchup peer order|Catch-up )/, '').split(cg).join('…'), 330)}`);
      check(w.endedAt !== undefined, `${name}: the job ends`, `within ${JOB / MIN} minutes`, w.endedAt === undefined ? answer(j) : secs(w.endedAt));
      if (everybody) check(j.jobStatus !== 'done', `${name}: nobody answered, and the job says so`, 'any end but "done"', answer(j));
      else {
        check(w.all !== undefined, `${name}: the shares arrive while ${silent.length} peers are silent`, `all ${shares.length} within ${JOB / MIN} minutes`, `${w.seen.size}, missing ${shares.filter((x) => !w.seen.has(x)).join(', ') || 'none'}${trouble[NEW] ? `; ${trouble[NEW]}` : ''}`);
        if (w.endedAt !== undefined) check(j.jobStatus !== 'done' || w.atEnd === shares.length, `${name}: "done" only with every share there`, `${shares.length} at the end of a job that says "done"`, `${j.jobStatus}, ${w.atEnd}`);
      }
      if (fixed && w.endedAt !== undefined) check(answered <= ALL.length - silent.length + unasked.length, `${name}: no silent peer that was asked counts as one that answered`, `at most ${ALL.length - silent.length + unasked.length} answers`, `${answered}`);
      if (!everybody) secondPass(name, places, staged, log.lines, began);
    }
    await back(); await subscribed(NEW, cg); if (everybody) await subscribe(NEW, cg, { forceCatchup: true });
    const t = Date.now(); let has = new Set(); const ok = await until(BACK, async () => { has = await held(NEW, cg); return all.every((x) => has.has(x)); }, 2_000);
    check(ok, `${name}: everything is there once all peers answer`, `${all.length} assets within ${BACK / MIN} minutes`, `${all.filter((x) => has.has(x)).length} after ${secs(Date.now() - t)}, missing ${all.filter((x) => !has.has(x)).join(', ') || 'none'}`);
  } catch (e) { if (!(e instanceof NotTested)) throw e; untested.push(`case ${name}`); say(`RESULT case ${name} NOT TESTED  ${cut(e.message, 700)}`); }
  finally { if (!ending) { await back(); if (cg) await unsubscribe(cg); } }
}
async function back() { if (halted.size) { const list = [...halted.keys()]; await release(); say(`node${list.join(', node')} go on`); } putBack(); }
const LEFT = /proven without (\d+) peer/, PASS = /Catch-up SWM pass \d+ for .*? progress (\d+) -> (\d+) .*?, (\d+)ms/;
const asks = (l) => /\bsync (\S+) \[DKGAgent\] Syncing shared memory for context graph .* from (12D3\w+)/.exec(l.text);
/** The silent nodes whose first round didn't fail, from node 7's log: a round that asks a silent peer fails, one that ends without a failure never asked it. */
function notAsked(lines, silent) {
  const failed = new Set(lines.map((l) => /\bsync (\S+) \[DKGAgent\] SWM sync for context graph .* failed: /.exec(l.text)?.[1]).filter(Boolean)), rounds = lines.map(asks).filter(Boolean);
  return silent.filter((n) => { const own = rounds.find((m) => m[2] === nodes.get(n).peerId); return own && !failed.has(own[1]); });
}
/** What the second pass did, from node 7's log. The two versions differ only when four peers still held the places. */
function secondPass(name, places, staged, lines, began) {
  const at = lines.findIndex((l) => LEFT.test(l.text)), left = at < 0 ? 0 : Number(LEFT.exec(lines[at].text)[1]), stop = lines.find((l) => l.text.includes('Catch-up SWM pass loop'));
  const first = lines.findIndex((l, i) => i > at && PASS.test(l.text)), shown = lines.map((l) => PASS.exec(l.text)).filter(Boolean).map((m) => `${m[1]} -> ${m[2]} in ${m[3]} ms`).join('; ') || 'none';
  const ask = at < 0 || first < 0 ? undefined : lines.slice(at + 1, first).find((l) => asks(l)?.[2] === nodes.get(SECOND).peerId);
  say(`PACE ${name}: ${left ? `${left} peers still answering when the first walk ended, ${secs(lines[at].t - began)} after the subscribe` : 'the first walk left nobody behind'}; further passes: ${shown}${stop ? '' : '; the log does not say how it stopped'}`);
  if (!places) return;
  if (!staged || left < 4 || !stop || first < 0) return say(`case ${name}: the four places were not all taken when the second pass was due, so the versions can't be told apart here`);
  seenPass = true; const came = ask ? `asked ${secs(ask.t - lines[at].t)} after the first walk ended; ${shown}` : `asked nobody; ${shown}`;
  if (fixed) check(ask, `${name}: the second pass waits for a place and asks node${SECOND}`, 'a request to it before the pass is over', came);
  else check(!ask, `${name}: without the change the second pass counts, but asks nobody`, 'no request before the pass is over', came);
}

// ── The private case ────────────────────────────────────────────────────────
async function privateCase() {
  say(`── private: one member, node${NEW}, and node${OWNER}, the owner, silent`); const me = nodes.get(NEW).agent, address = nodes.get(NEW).address; let cg;
  try {
    if (!me) throw new NotTested(`node${NEW} has no agent of its own in agent-keystore.json`); await connected(NEW, ALL); await connected(OWNER, CORES);
    cg = await newGraph({ id: `${nodes.get(OWNER).address}/slow-peers-private-${run}`, name: `slow peers private ${run}`, accessPolicy: 1, publishPolicy: 0, register: true, allowedAgents: [nodes.get(OWNER).address, address] });
    const route = `/api/context-graph/${encodeURIComponent(cg)}`, signed = await call(NEW, 'POST', `${route}/sign-join`, {}, 60_000, me); if (!signed.json.delegation) throw new NotTested(`node${NEW} could not sign its request to join: ${http(signed)}`);
    await needs(`node${NEW} becomes a member`, 3 * MIN, async (saw) => { const r = await call(NEW, 'POST', `${route}/request-join`, { delegation: signed.json.delegation, curatorPeerId: nodes.get(OWNER).peerId, agentName: `node${NEW}` }, 120_000, me); saw(http(r)); return ['approved', 'already-member'].includes(r.json.status); }, 5_000);
    await needs(`node${NEW} finds itself among the members`, 3 * MIN, async (saw) => { const r = await call(NEW, 'GET', `${route}/participants`, undefined, 60_000, me); saw(http(r)); return (r.json.allowedAgents ?? []).some((a) => String(a).toLowerCase() === address.toLowerCase()); }, 2_000);
    await subscribed(NEW, cg, me); await share(OWNER, cg, 'private-o1'); await holdAll(NEW, cg, ['private-o1'], HOLDERS, me);
    const quick = Date.now(); await share(NEW, cg, 'private-m0', me); const usual = Date.now() - quick;
    if (!await unsubscribe(cg, me)) throw new NotTested(`node${NEW} stays subscribed`); await share(OWNER, cg, 'private-o2'); await sleep(5_000);
    if ((await held(NEW, cg, me)).has('private-o2')) say(`node${NEW} got private-o2 although it is not subscribed: the answer below then says less`);
    await connected(NEW, ALL); const log = follow(cg); halt(OWNER);
    const began = Date.now(), r = await subscribe(NEW, cg, { forceCatchup: true }, me), id = r.json.catchup?.jobId; say(`subscribe answered HTTP ${r.status} after ${secs(r.ms)}${id ? '' : `: ${cut(r.raw, 300)}`}`);
    // Sent once, while the catch-up asks the same owner. Any answer counts; its time is what this is about.
    const second = call(NEW, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name: 'private-m1', quads: quads('private-m1'), alsoShareSwm: true }, SHARE_ANSWER, me);
    const w = id ? await watch(cg, id, [], began, log, me) : undefined, s = await second, j = w?.last?.json ?? {}, has = await held(NEW, cg, me);
    say(`NUMBERS private: a share took ${secs(usual)} with the owner there, ${secs(s.ms)} beside a catch-up from the silent owner (HTTP ${s.status}); job over after ${secs(w?.endedAt)}`);
    check(s.status !== 0, 'private: a share beside the catch-up is answered', `an answer within ${SHARE_ANSWER / 1000} s`, `${secs(s.ms)}, ${http(s)}`);
    log.look(); const waits = log.lines.filter((l) => l.text.includes('Durable metadata session wait')).length; say(`log: a caller gave up waiting for the metadata of the same peer and graph ${waits} times`);
    if (id) {
      say(`answer: ${answer(j)}`); check(w.endedAt !== undefined, 'private: the job ends', `within ${JOB / MIN} minutes`, w.endedAt === undefined ? answer(j) : secs(w.endedAt));
      if (w.endedAt !== undefined) check(j.jobStatus !== 'done' || has.has('private-o2'), 'private: "done" only with the owner\'s share there', 'private-o2 at the end of a job that says "done"', `${j.jobStatus}, private-o2 ${has.has('private-o2') ? 'there' : 'missing'}`);
      say(`answer, beside the silent owner: ${j.result?.peersResponded ?? '-'} peers answered and ${j.result?.peersSucceeded ?? '-'} succeeded; peers that were not asked because they are not the owner may be among them`);
    } else check(r.status >= 400, 'private: the subscribe is answered', 'an answer that says it is refused', http(r));
    await back(); await connected(NEW, [OWNER]); await needs(`node${NEW} subscribes again`, 3 * MIN, async (saw) => { const x = await subscribe(NEW, cg, { forceCatchup: true }, me); saw(http(x)); return good(x); }, 3_000);
    const t = Date.now(); let now = new Set(); const ok = await until(BACK, async () => { now = await held(NEW, cg, me); return now.has('private-o2'); }, 2_000);
    check(ok, 'private: the owner\'s share is there once the owner answers', `within ${BACK / MIN} minutes`, `${ok ? 'there' : 'missing'} after ${secs(Date.now() - t)}${trouble[NEW] ? `; ${trouble[NEW]}` : ''}`);
  } catch (e) { if (!(e instanceof NotTested)) throw e; untested.push('case private'); say(`RESULT case private NOT TESTED  ${cut(e.message, 700)}`); }
  finally { if (!ending) await back(); }
}

async function main() {
  await setUp();
  for (const name of ONLY) await (name === 'private' ? privateCase() : publicCase(name));
  if (ONLY.includes('places') && !seenPass) untested.push(fixed ? 'the second pass while four silent peers hold all places' : 'the difference: a second pass that finds no place');
  return end(wrong.length ? 'FAIL' : untested.length ? 'NOT TESTED' : 'PASS', summary());
}
main().catch(stopped);
