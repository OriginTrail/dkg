// subscribe-owner-live.mjs --devnet <.devnet> --tree <tree> [--expect fixed|old] [--subscriber 6]   Local devnet only: a node subscribes to a public graph that isn't
// registered on chain, while it is not connected to the owner's node. For that it needs the settings the owner signed.
//   1  The owner, a temporary Edge, makes two public graphs without registering them and shares two assets in each.
//   2  Right before the subscribe: the owner's node runs, is connected to nobody, and no other node knows the graph. Otherwise this ends with NOT TESTED, never with a pass.
//   3  The subscriber (node 6, an Edge) subscribes. fixed: 200 within 2 minutes (the first call may still answer 503, while the agent registry is fetched), over a connection it
//      made itself, and both assets are readable within 5 minutes.
//      old: 503 on six tries over at least a minute. Then the two nodes are connected by hand and it works: being apart was the only reason.
//   4  The owner's node is stopped, second graph. fixed: 503 with the sentence about the owner's node, within 45 s; the node is started again: subscribed and readable within 5 minutes.
//      old: 503 with the general sentence; its time is there to compare.
//   5  A wallet address that nobody has. fixed: 503 with its own sentence, nobody dialled. old: 503 with the general sentence.
// Why the owner must be alone when it makes the graphs: it announces every new public graph to all nodes, the signed settings included, and Cores also fetch them from every
// node that connects to them. A subscriber would then get the settings from a Core, with and without the change, and this script would show nothing.
// So the temporary node starts twice: first connected as usual, then with addresses of the Cores where nobody listens. In the first start two things happen:
//   - The Cores pull its entry of the agent registry when it connects. An Edge does not, not even from a node it meets; the subscriber has to fetch it from a Core during its
//     subscribe, as in real use. The script says whether the subscriber listed the owner before, and checks that fetch if it did not.
//   - The subscriber meets it once and keeps its address. Elsewhere the address comes from the entry (its relay) or the DHT; on 127.0.0.1 neither gives one, so a subscriber that
//     never met the owner can't be tried here.
// 45 s: up to 20 s for the connected nodes, as before the change, and up to 25 s for the owner's.
// It adds one temporary Edge (the first free number of 7 to 10) and removes it again. About 8 minutes, at most 20.
import { spawn } from 'node:child_process'; import { randomBytes } from 'node:crypto'; import { connect } from 'node:net';
import { closeSync, copyFileSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, writeFileSync } from 'node:fs'; import { delimiter, dirname, join, resolve } from 'node:path';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
const dir = arg('devnet') && resolve(arg('devnet')), tree = arg('tree') && resolve(arg('tree')), expect = arg('expect', 'fixed'), fixed = expect === 'fixed', SUB = Number(arg('subscriber', '6'));
const T0 = Date.now(), LIMIT = 20 * 60_000, run = T0.toString(36), MARK = '.subscribe-owner-live';
const REFUSED_WITHIN = 45_000, FOUND_WITHIN = 120_000, ARRIVES_WITHIN = 5 * 60_000, OLD_TRIES = 6, OLD_EVERY = 13_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), secs = () => `${((Date.now() - T0) / 1000).toFixed(0).padStart(4)} s`, s = (ms) => `${(ms / 1000).toFixed(1)} s`;
const secrets = new Set();
const clean = (text) => { let t = String(text); for (const k of secrets) t = t.split(k).join('<secret>'); return t; };
const say = (text) => console.log(`${secs()}  ${clean(text)}`);
const brief = (v, n = 260) => String(typeof v === 'string' ? v : JSON.stringify(v)).replace(/\s+/g, ' ').slice(0, n);
let checks = 0; const wrong = [];
/** One line per check; `why` is shown only when it is wrong. */
function check(ok, label, expected, came, why) {
  if (ending) return ok; checks++; say(`${ok ? 'ok   ' : 'WRONG'}  ${label} | expected ${expected} | came ${brief(came)}`);
  if (!ok) { wrong.push(label); if (why) say(`         ${brief(why, 600)}`); }
  return ok;
}

// ── Ending: whatever happens, the temporary node is gone ────────────────────
let node = null, child = null, ending = false; const standing = new Map(), subscribed = [];
async function cleanup() {
  const problems = [];
  if (child) { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } await sleep(500); }
  // The subscriber would go on looking for an owner that is gone.
  for (const id of subscribed) await call(SUB, 'POST', '/api/context-graph/unsubscribe', { contextGraphId: id }, 15_000);
  if (node && ours()) {
    await devnetSh(['stop-node', String(node.n)], {}, 90_000, true).catch((e) => problems.push(e.message));
    for (let i = 0; i < 60 && await listening(node.port); i++) await sleep(500);
    if (existsSync(join(node.home, 'daemon.log'))) { mkdirSync(join(tree, 'out'), { recursive: true }); copyFileSync(join(node.home, 'daemon.log'), join(tree, 'out', 'node7-daemon.log')); }
    if (await listening(node.port)) problems.push(`node${node.n} still listens on ${node.port}; its folder is kept`);
    else rmSync(node.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  return problems;
}
async function end(pass, why) {
  if (ending) return; ending = true;
  const stop = setTimeout(() => { console.log(`${secs()}  RESULT FAIL  the clean-up took over 3 minutes; look at node${node?.n ?? '-'} by hand`); process.exit(1); }, 180_000);
  const problems = await cleanup().catch((e) => [e.message]); clearTimeout(stop);
  for (const p of problems) say(`WRONG  clean-up: ${brief(p)}`);
  say(`RESULT ${pass && !problems.length ? 'PASS' : 'FAIL'}  ${brief(why, 600)}`); process.exit(pass && !problems.length ? 0 : 1);
}
process.on('uncaughtException', (e) => end(false, `stopped: ${e?.message ?? e}`));
process.on('unhandledRejection', (e) => end(false, `stopped: ${e?.message ?? e}`));
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => end(false, `stopped by ${signal}`));
setTimeout(() => end(false, `not done after ${LIMIT / 60_000} minutes`), LIMIT).unref();

// ── The network ─────────────────────────────────────────────────────────────
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const local = (url) => URL.canParse(url) && new URL(url).hostname === '127.0.0.1';
const listening = (port) => new Promise((r) => { const c = connect({ host: '127.0.0.1', port }); c.setTimeout(1000); for (const [e, v] of [['connect', true], ['error', false], ['timeout', false]]) c.once(e, () => { c.destroy(); r(v); }); });
const ours = () => { try { return readFileSync(join(node.home, MARK), 'utf8').trim() === run; } catch { return false; } };
const tokenOf = (home) => { const t = readFileSync(join(home, 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim(); secrets.add(t); return t; };
let shEnv = {};
function devnetSh(args, env = {}, ms = 240_000, last = false) {
  if (ending && !last) return new Promise(() => {}); // the clean-up runs: nothing may start the node again
  return new Promise((done, fail) => {
    const p = child = spawn('bash', [join(tree, 'scripts/devnet.sh'), ...args], { cwd: tree, env: { ...process.env, ...shEnv, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = ''; for (const stream of [p.stdout, p.stderr]) stream.on('data', (d) => { out = (out + d).slice(-2000); });
    const timer = setTimeout(() => { try { process.kill(-p.pid, 'SIGTERM'); } catch { /* gone */ } fail(new Error(`devnet.sh ${args.join(' ')} took over ${ms / 1000} s`)); }, ms);
    p.on('error', (e) => { clearTimeout(timer); fail(e); });
    // `exit`, not `close`: the node's supervisor may keep the pipes open.
    p.on('exit', (code) => { clearTimeout(timer); if (child === p) child = null; p.stdout.destroy(); p.stderr.destroy(); code === 0 ? done(out) : fail(new Error(`devnet.sh ${args.join(' ')} ended with ${code}: ${brief(out.slice(-300))}`)); });
  });
}
/** `n` is a node of the devnet, or 'owner' for the temporary one. */
async function call(n, method, route, body, ms = 60_000) {
  const to = n === 'owner' ? node : standing.get(n), t = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${to.port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${to.token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let parsed = {}; try { parsed = JSON.parse(raw) ?? {}; } catch { /* not JSON */ }
    return { status: res.status, json: parsed, raw, ms: Date.now() - t };
  } catch (e) { return { status: 0, json: {}, raw: String(e.cause?.code ?? e.message), ms: Date.now() - t }; }
}
const good = (r) => r.status >= 200 && r.status < 300 && r.status !== 207;
/** The first truthy answer, or the last one when the time is over. */
async function until(ms, look, every = 1000) { const last = Date.now() + ms; for (;;) { const seen = await look(); if (seen || Date.now() > last) return seen; await sleep(every); } }
/** The same, or an error that says what was seen last: `look` hands it to its argument. */
const needs = async (what, ms, look, every) => { let last = 'nothing'; const seen = await until(ms, () => look((v) => { last = v; }), every); if (!seen) throw new Error(`${what}: not within ${ms / 1000} s; seen last: ${brief(last, 400)}`); return seen; };

async function setUp() {
  if (!dir || !tree || !['old', 'fixed'].includes(expect) || !Number.isInteger(SUB)) throw new Error('usage: node subscribe-owner-live.mjs --devnet <.devnet folder> --tree <tree> [--expect fixed|old] [--subscriber 6]');
  const configs = readdirSync(dir).map((f) => /^node(\d+)$/.exec(f)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b).map((n) => [n, json(join(dir, `node${n}`, 'config.json'))]);
  if (!configs.length) throw new Error(`no devnet in ${dir}`);
  for (const [n, c] of configs) { if (!local(c.chain?.rpcUrl ?? '')) throw new Error(`local devnet only: the chain of node${n} is not on 127.0.0.1`); standing.set(n, { port: c.apiPort, role: c.nodeRole, token: tokenOf(join(dir, `node${n}`)) }); }
  if (standing.get(SUB)?.role !== 'edge') throw new Error(`node${SUB} is no Edge of this devnet`);
  const [firstN, first] = configs[0], chainUrl = first.chain.rpcUrl;
  const chain = await (await fetch(chainUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}', signal: AbortSignal.timeout(15_000) })).json();
  if (Number(chain.result) !== 31337) throw new Error('local devnet only: the chain id is not 31337');
  for (const n of standing.keys()) { const r = await call(n, 'GET', '/api/status', undefined, 15_000); if (!String(r.json.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only: node${n} answers HTTP ${r.status}, chain ${r.json.chain?.chainId}`); }
  let n = 7; while (n <= 10 && existsSync(join(dir, `node${n}`))) n++;
  if (n > 10) throw new Error('no free number for a temporary node: node7 to node10 all exist');
  const port = Number(first.apiPort) + n - firstN; if (await listening(port)) throw new Error(`port ${port} of node${n} is in use`);
  shEnv = {
    DEVNET_DIR: dir, HARDHAT_PORT: new URL(chainUrl).port, API_PORT_BASE: String(first.apiPort - firstN + 1), LIBP2P_PORT_BASE: String(first.listenPort - firstN + 1),
    NUM_CORE_NODES: String(configs.filter(([, c]) => c.nodeRole === 'core').length), PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`,
  };
  node = { n, port, home: join(dir, `node${n}`) }; const title = `node${n}`;

  // First start: connected to the Cores, without a relay. A profile that names a relay would make other nodes dial this one while they catch up.
  say(`adding ${title}, the owner (Edge); subscriber node${SUB}; expect ${expect}`);
  await devnetSh(['addnode', String(n), 'edge'], { DEVNET_ADDNODE_MARK_NAME: MARK, DEVNET_ADDNODE_MARK_TEXT: run, DEVNET_ADDNODE_CONFIG_OVERRIDES: JSON.stringify({ relay: 'none' }) });
  if (!ours()) throw new Error(`${title} was not made by this script`);
  const config = json(join(node.home, 'config.json')); if (config.apiPort !== port || config.relay !== 'none' || !config.bootstrapPeers?.length || !config.authorityIndex) throw new Error(`${title} did not take its port or its settings`);
  node.token = tokenOf(node.home); const status = await ownerUp();
  if (!String(status.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only: ${title} is on chain ${status.chain?.chainId}`);
  const who = (await call('owner', 'GET', '/api/agent/identity')).json; if (!who.agentAddress || !who.peerId) throw new Error(`${title} does not say who it is`);
  Object.assign(node, { wallet: who.agentAddress, peerId: who.peerId, multiaddr: readFileSync(join(node.home, 'multiaddr'), 'utf8').trim() });
  if (!node.multiaddr.startsWith('/ip4/127.0.0.1/')) throw new Error(`local devnet only: ${title} is not at 127.0.0.1`);
  say(`${title}: version ${status.version}, commit ${status.commit ?? '-'}, wallet ${node.wallet}`);
  // A subscribe to nothing makes the node load what it needs to know of the chain. It gets that from the Cores, so it must happen now.
  await needs('the owner is connected to a Core', 60_000, async (saw) => { const l = await links('owner'); saw(`${l.length} connection(s)`); return l.length > 0; });
  // The sentence about the owner's node comes only after that; without the change nothing shows it, so there it asks four times.
  let asked = 0, warm; const loaded = await until(120_000, async () => { warm = await subscribe('owner', `0x${randomBytes(20).toString('hex')}/warm-up`); asked++; return refused(warm) && (fixed ? SAYS.unknown.test(warm.json.error) : asked >= 4); }, 5000);
  if (!loaded) say(`ATTENTION: the owner's node may not know the chain yet, after ${asked} subscribes to nothing: ${said(warm)}`);
  // The Cores list it: the subscriber's fetch asks up to three of them.
  const cores = [...standing].filter(([, c]) => c.role === 'core').map(([k]) => k); let missing = cores;
  await until(120_000, async () => { const has = await Promise.all(cores.map(lists)); missing = cores.filter((_, i) => has[i] !== true); return missing.length === 0; }, 2000);
  if (missing.length >= Math.min(3, cores.length)) throw new Error(`of ${cores.length} Cores only ${cores.length - missing.length} list the owner in the agent registry after 120 s; missing: node${missing.join(', node')}`);
  say(`the owner is listed in the agent registry of ${cores.length - missing.length} of ${cores.length} Cores${missing.length ? `, not of node${missing.join(', node')}` : ''}`);
  // The subscriber meets it, which gives it the address.
  await needs(`node${SUB} meets the owner once`, 60_000, async (saw) => { const r = await call(SUB, 'POST', '/api/connect', { multiaddr: node.multiaddr }); saw(`HTTP ${r.status} ${brief(r.raw)}`); return good(r); }, 2000);
  await needs(`node${SUB} keeps the owner's address`, 30_000, async (saw) => { const a = await address(); saw(a.seen); return a.has; });

  // Second start: alone. The Cores keep their names, so that what the node loaded stays valid; at their addresses (port 9, discard) nobody listens.
  await devnetSh(['stop-node', String(n)]);
  const nowhere = (list) => list.map((a) => a.replace(/\/(tcp|udp)\/\d+/, '/$1/9'));
  const alone = { relay: 'none', bootstrapPeers: nowhere(config.bootstrapPeers), authorityIndex: { ...config.authorityIndex, trustedCorePeers: nowhere(config.authorityIndex.trustedCorePeers) } };
  if (alone.bootstrapPeers.concat(alone.authorityIndex.trustedCorePeers).some((a) => !a.startsWith('/ip4/127.0.0.1/tcp/9/'))) throw new Error('an address of a Core has another form than this script expects');
  writeFileSync(join(node.home, 'addnode-overrides.json'), JSON.stringify(alone));
  await ownerStarts(); say(`${title} started again, without a way to the other nodes`);
}
const ownerUp = () => needs('the owner\'s node answers', 180_000, async (saw) => { const r = await call('owner', 'GET', '/api/status', undefined, 15_000); saw(`HTTP ${r.status} ${brief(r.raw)}`); return r.status === 200 && r.json; });
/** Whether a node lists the owner in its agent registry. */
async function lists(n) { const r = await call(n, 'GET', '/api/agents'); return r.status === 200 && (r.json.agents ?? []).some((a) => a.peerId === node.peerId && String(a.agentAddress).toLowerCase() === node.wallet.toLowerCase()); }
/** Whether the subscriber can dial the owner: it kept the address from their meeting. */
async function address() { const r = await call(SUB, 'GET', `/api/peer-info?peerId=${node.peerId}`), port = /\/tcp\/\d+/.exec(node.multiaddr)[0], kept = JSON.stringify(r.json.peerStore ?? null); return { has: r.status === 200 && kept.includes(`/ip4/127.0.0.1${port}`), seen: `HTTP ${r.status}, addresses ${kept}` }; }
const ownerStarts = async () => { await devnetSh(['start-node', String(node.n)]); return ownerUp(); };

// ── What the steps share ────────────────────────────────────────────────────
/** The connections of a node; an answer that isn't a list counts as an error, never as "none". */
async function links(n) { const r = await call(n, 'GET', '/api/connections', undefined, 15_000); if (r.status !== 200 || !Array.isArray(r.json.connections)) throw new Error(`the connections of ${n === 'owner' ? 'the owner' : `node${n}`}: HTTP ${r.status} ${brief(r.raw)}`); return r.json.connections; }
const toOwner = async () => (await links(SUB)).filter((c) => c.peerId === node.peerId);
/** The nodes of the devnet that know the graph. */
async function knownBy(id) {
  const all = await Promise.all([...standing.keys()].map(async (n) => { const r = await call(n, 'GET', `/api/context-graph/exists?id=${encodeURIComponent(id)}`); if (r.status !== 200 || typeof r.json.exists !== 'boolean') throw new Error(`does node${n} know the graph: HTTP ${r.status} ${brief(r.raw)}`); return r.json.exists ? [n] : []; }));
  return all.flat();
}
const subscribe = (n, id) => call(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: id, includeSharedMemory: true }, 180_000);
const said = (r) => `HTTP ${r.status} after ${s(r.ms)} ${brief(r.json.error ?? (r.status === 200 ? '' : r.raw), 330)}`;
const refused = (r) => r.status === 503 && r.json.code === 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE' && r.json.retryable === true;
const SAYS = { general: /retry once chain and metadata access recover/, unreachable: /owner's node could not be reached/, unknown: /owner's node isn't known yet|doesn't know the owner's node yet/ };
/** What the subscriber's node wrote after this moment. */
function logFrom() {
  const file = join(dir, `node${SUB}`, 'daemon.log'), size = () => { try { const f = openSync(file, 'r'); try { return fstatSync(f).size; } finally { closeSync(f); } } catch { return 0; } };
  const start = size();
  return () => { const now = size(), from = now < start ? 0 : start, buffer = Buffer.alloc(now - from); if (!buffer.length) return []; const f = openSync(file, 'r'); try { readSync(f, buffer, 0, buffer.length, from); } finally { closeSync(f); } return buffer.toString('utf8').split('\n'); };
}
const PREDICATE = 'urn:subscribe-owner:name';
async function share(id, name) {
  let r, made = false;
  const ok = await until(180_000, async () => {
    r = made ? await call('owner', 'POST', `/api/knowledge-assets/${name}/swm/share`, { contextGraphId: id }, 120_000)
      : await call('owner', 'POST', '/api/knowledge-assets', { contextGraphId: id, name, quads: [{ subject: `urn:subscribe-owner:${run}:${name}`, predicate: PREDICATE, object: `"${name}"` }], alsoShareSwm: true }, 120_000);
    made ||= [207, 409].includes(r.status); return good(r); // 409: the asset is there from the try before, only its share is missing
  }, 3000);
  if (!ok) throw new Error(`the owner, alone, could not share ${name}: HTTP ${r.status} ${brief(r.raw, 400)}`);
}
/** Two graphs that only the owner's node knows. A node that connects meanwhile spoils them: then again, with new ones. */
async function lonelyGraphs() {
  let why = '';
  for (let round = 1; round <= 3; round++) {
    if (!await until(60_000, async () => (await links('owner')).length === 0)) { why = `the owner is connected to ${(await links('owner')).length} node(s)`; say(`round ${round}: ${why}; it is started again`); await devnetSh(['stop-node', String(node.n)]); await ownerStarts(); continue; }
    const graphs = [];
    for (const label of ['first', 'second']) {
      const id = `${node.wallet}/subscribe-owner-${label}-${run}-${round}`, made = await call('owner', 'POST', '/api/context-graph/create', { id, name: `subscribe owner ${label}`, accessPolicy: 0, publishPolicy: 1 }, 90_000);
      if (made.status !== 200 || made.json.created !== id || made.json.registered === true || made.json.onChainId) throw new Error(`create the ${label} graph: HTTP ${made.status} ${brief(made.raw)}`);
      const assets = [1, 2].map((i) => `${label}-${i}-${run}-${round}`); for (const name of assets) await share(id, name); graphs.push({ id, label, assets });
    }
    await sleep(5000); why = await notApart(graphs[0]) || await notApart(graphs[1]);
    if (!why) { say(`the owner, connected to nobody, made ${graphs.map((g) => g.id).join(' and ')}, not registered, with two shares each`); return graphs; }
    say(`round ${round}: ${why}`);
  }
  throw new Error(`NOT TESTED: the owner's node could not be kept apart: ${why}`);
}
/** Why a subscribe would show nothing now, or ''. */
async function notApart(g) {
  const known = await knownBy(g.id); if (known.length) return `node${known.join(', node')} already know${known.length === 1 ? 's' : ''} the ${g.label} graph`;
  const its = await links('owner'), sub = await toOwner(); return its.length || sub.length ? `the owner has ${its.length} connection(s), node${SUB} has ${sub.length} to it` : '';
}
/** Both assets are readable at the subscriber. */
async function arrive(g, from) {
  let has = [], trouble = '';
  const ok = await until(ARRIVES_WITHIN, async () => {
    const r = await call(SUB, 'POST', '/api/query', { contextGraphId: g.id, view: 'shared-working-memory', sparql: `SELECT DISTINCT ?o WHERE { ?s <${PREDICATE}> ?o }` });
    trouble = r.status === 200 ? '' : `HTTP ${r.status} ${brief(r.raw)}`; const found = JSON.stringify(r.json.result?.bindings ?? []); has = g.assets.filter((a) => found.includes(a)); return has.length === 2;
  });
  check(ok, `${g.label} graph: its assets at node${SUB}`, `2 within ${ARRIVES_WITHIN / 60_000} minutes`, `${has.length} after ${s(Date.now() - from)}`, trouble); return Date.now() - from;
}
const numbers = [];

async function main() {
  await setUp().catch((e) => { throw new Error(`NOT TESTED, setup: ${e.message}`); }); const [first, second] = await lonelyGraphs();

  say(`── subscribe while the two nodes are apart`);
  // What the subscriber has of the owner: the address must be there; the entry of the agent registry may be missing, then the subscribe has to fetch it.
  const listed = await lists(SUB), at = await address(); say(`node${SUB}: the owner is ${listed ? '' : 'not '}listed in its agent registry; its address is ${at.has ? 'known' : 'missing'}`);
  if (!at.has) throw new Error(`NOT TESTED: node${SUB} has no address of the owner any more: ${at.seen}`);
  const spoiled = await notApart(first); if (spoiled) throw new Error(`NOT TESTED: ${spoiled}`);
  check(true, 'right before the subscribe', 'owner online, connected to nobody, graph unknown elsewhere', `HTTP ${(await call('owner', 'GET', '/api/status')).status}, 0 connections, known by none`);
  const t = Date.now(), log = logFrom(); let r;
  if (fixed) {
    let calls = 0; do { if (calls) await sleep(calls === 1 ? 3000 : 10_000); r = await subscribe(SUB, first.id); calls++; say(`call ${calls}: ${said(r)}`); } while (r.status !== 200 && Date.now() - t < FOUND_WITHIN);
    const took = Date.now() - t; if (r.status === 200) subscribed.push(first.id);
    const fetched = log().filter((l) => l.includes('On-demand agents phonebook fetch:')).map((l) => l.slice(l.indexOf('On-demand')));
    if (listed) say(`the owner was listed before, so no fetch of the agent registry was needed; ${fetched.length} seen`);
    else check(fetched.some((l) => l.includes('recipientsResolved=1/1')) && await lists(SUB), `node${SUB} fetched the owner's entry from a Core during the subscribe`, 'a fetch that found the wallet', fetched.length ? fetched.map((l) => l.slice(l.indexOf('peers='))).join(' | ') : 'no fetch in the log');
    if (!check(r.status === 200, 'first graph: subscribe', `HTTP 200 within ${s(FOUND_WITHIN)}`, `HTTP ${r.status} on call ${calls}, ${s(took)} after the first began`, r.raw)) throw new Error('the subscribe is refused, so the rest would show nothing');
    const line = log().find((l) => l.includes(first.id) && l.includes('obtained from peer')); check(!!line?.includes(node.peerId), 'first graph: where the settings came from', 'the owner\'s node', line ? line.slice(line.indexOf('RFC-64')) : 'no line in the log');
    const own = await toOwner(); check(own.some((c) => c.direction === 'outbound' && c.openedAt >= t - 1000), `node${SUB} made the connection itself`, 'an outbound one, opened during the call', own.map((c) => `${c.direction}, ${s((c.openedAt ?? 0) - t)} after the start`).join('; ') || 'no connection');
    numbers.push(`subscribe ${s(took)} in ${calls} call(s)`, `assets ${s(await arrive(first, t))}`);
  } else {
    const tries = []; for (let i = 0; i < OLD_TRIES; i++) { const began = Date.now(); r = await subscribe(SUB, first.id); tries.push(r); say(`try ${i + 1}: ${said(r)}`); if (r.status === 200) { subscribed.push(first.id); break; } if (i < OLD_TRIES - 1) await sleep(Math.max(0, OLD_EVERY - (Date.now() - began))); }
    const lasted = Date.now() - t, after = await notApart(first);
    check(tries.length === OLD_TRIES && tries.every((x) => refused(x) && SAYS.general.test(x.json.error)) && lasted >= 60_000, 'first graph: subscribe (old)', `HTTP 503 on each of ${OLD_TRIES} tries over a minute`, `${tries.map((x) => x.status).join(' ')} over ${s(lasted)}`);
    if (after) throw new Error(`NOT TESTED: during the tries, ${after}`);
    numbers.push(`refused after ${tries.map((x) => s(x.ms)).join(', ')}`);
    await needs('the two nodes are connected by hand', 60_000, async (saw) => { const c = await call(SUB, 'POST', '/api/connect', { multiaddr: node.multiaddr }); saw(`HTTP ${c.status} ${brief(c.raw)}`); return good(c); }, 2000);
    const c = Date.now(); await until(120_000, async () => { r = await subscribe(SUB, first.id); return r.status === 200; }, 5000); if (r.status === 200) subscribed.push(first.id);
    check(r.status === 200, 'first graph: subscribe once the nodes are connected by hand (old)', 'HTTP 200', `${said(r)}, ${s(Date.now() - c)} after the connection`); await arrive(first, c);
  }

  say(`── the owner's node is stopped`);
  await devnetSh(['stop-node', String(node.n)]); await needs(`node${SUB} sees that the owner is gone`, 60_000, async (saw) => { const l = await toOwner(); saw(`${l.length} connection(s) to it`); return l.length === 0; });
  const known = await knownBy(second.id); if (known.length) throw new Error(`NOT TESTED (owner stopped): node${known.join(', node')} got the second graph meanwhile`);
  r = await subscribe(SUB, second.id); if (r.status === 200) subscribed.push(second.id);
  check(refused(r) && SAYS[fixed ? 'unreachable' : 'general'].test(r.json.error) && r.ms <= REFUSED_WITHIN, 'second graph: subscribe while the owner\'s node is stopped', `HTTP 503, "${SAYS[fixed ? 'unreachable' : 'general'].source}", within ${s(REFUSED_WITHIN)}`, said(r)); numbers.push(`owner stopped ${s(r.ms)}`);
  if (fixed) {
    r = await subscribe(SUB, second.id); check(refused(r) && SAYS.unreachable.test(r.json.error), 'second graph: again at once', 'the same answer', said(r)); numbers.push(`again ${s(r.ms)}`);
    const starts = Date.now(); await ownerStarts(); const answers = Date.now(); say(`the owner's node answers again, ${s(answers - starts)} after its start began`);
    // It is still without a way to the others: the subscriber has to come to it. The first graph may have brought it back already.
    let before = 0, tries = 0; await until(ARRIVES_WITHIN, async () => { before = (await toOwner()).length; r = await subscribe(SUB, second.id); tries++; say(`try ${tries}: ${said(r)}; ${before ? 'connected' : 'not connected'} before it`); return r.status === 200; }, 10_000);
    if (r.status === 200) subscribed.push(second.id);
    const took = Date.now() - answers; if (check(r.status === 200, 'second graph: subscribe once the owner\'s node runs again', `HTTP 200 within ${ARRIVES_WITHIN / 60_000} minutes`, `HTTP ${r.status} on try ${tries}, ${s(took)} after the node answered`, r.raw)) numbers.push(`owner back ${s(took)}`, `its assets ${s(await arrive(second, answers))}`);
  }

  say(`── a wallet address that nobody has`);
  const nobody = `0x${randomBytes(20).toString('hex')}/nothing-here`, began = Date.now(), wrote = logFrom(); r = await subscribe(SUB, nobody); numbers.push(`made-up wallet ${s(r.ms)}`);
  check(refused(r) && SAYS[fixed ? 'unknown' : 'general'].test(r.json.error) && r.ms <= REFUSED_WITHIN, 'made-up wallet: subscribe', `HTTP 503, "${SAYS[fixed ? 'unknown' : 'general'].source}", within ${s(REFUSED_WITHIN)}`, said(r));
  if (fixed) {
    await sleep(1000); const lines = wrote(), dials = lines.filter((l) => /Dialing (direct address|circuit)|Preconnecting relay/.test(l));
    check(lines.length > 0 && dials.length === 0, `made-up wallet: the log of node${SUB}`, 'written during the call, no dial', `${lines.length} line(s), ${dials.length} dial(s)`, dials.join(' | '));
    const opened = (await links(SUB)).filter((c) => c.direction === 'outbound' && c.openedAt >= began && c.openedAt <= began + r.ms); check(opened.length === 0, `made-up wallet: connections node${SUB} made during the call`, 'none', opened.map((c) => c.peerId).join(', ') || 'none');
  }

  say(`NUMBERS  (${expect}) ${numbers.join('; ')}`);
  await end(wrong.length === 0, wrong.length ? `${wrong.length} of ${checks} checks wrong: ${wrong.join('; ')}` : `${checks} checks as expected (${expect})`);
}
main().catch((e) => end(false, `${e.message}${wrong.length ? ` | checks wrong before that: ${wrong.join('; ')}` : ''}`));
