// old-shares-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect old|fixed] [--node 3]   Local devnet only (#4469): does a Core store the
// published copy of an asset again from its own old share, the form that shares had up to 10.0.6?
// Node 5 publishes five small assets in a new public graph. Node 3 (Blazegraph; --node 1: managed Oxigraph) is stopped, and the script turns its
// copies into what Cores hold from July 2026. The mark up to which the node has settled the graph (last_reconciled_ordinal) is set to 1:
//   0 below     listed as published in the older layout, no share, no statements; lies below the mark (#4479): the answer is only printed
//   1 plain     only an old share                          2 checksum  the same, share graph with the author in checksum spelling
//   3 listed    an old share, and listed as published in the older layout without its statements
//   4 changed   only an old share, with one row that was not published
// An old share is an operation of 160 days ago with rootEntity rows, without kaUal, head and ledger record. A sixth old operation (control) whose
// data lies in the shared graph has to be removed by the clean-up, so that it shows that the clean-up ran.
// --expect fixed (default): plain, checksum and listed are stored from the share; changed is not (peers give it, or it stays missing).
// --expect old (10.2.5): no asset is stored from a share. Peers give plain, checksum and changed, listed stays missing. So "the asset is there"
// tells nothing by itself; what tells the two apart is the node's own event (promote without a fetch before it) and the asset `listed`.
// The clean-up needs no help to run in time: every start of a node runs it once at once (dkg-agent-lifecycle.ts, "Start periodic shared memory
// cleanup"), the sweep over the assets comes up to a minute later.
// During the test start the node doesn't sync by itself when it meets a peer (DKG_SYNC_ON_CONNECT_ENABLED=0, DKG_SYNC_RECONCILER_ENABLED=0):
// otherwise a peer could deliver the copies before the sweep. The sweep itself can still fetch from peers.
// At the end, after an error and after Ctrl-C too: node stopped, the old shares and marks of this run removed, mark back to 0 (the node then
// fetches what it lacks), node started as usual. Usually 6 to 8 minutes, at most 20 with that. Don't restart the node meanwhile.
import { spawn } from 'node:child_process'; import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync } from 'node:fs'; import { dirname, join, resolve } from 'node:path';
process.removeAllListeners('warning'); // node:sqlite is still announced as experimental in Node.js 22
const { DatabaseSync } = await import('node:sqlite');

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
const expect = arg('expect') ?? 'fixed', N = Number(arg('node') ?? 3), fixed = expect === 'fixed';
let ethers, ending = false;
const T0 = Date.now(), LIMIT = 15 * 60_000, run = T0.toString(36), DAY = 864e5, SWEEP = 60_000; // VM_RECONCILE_SWEEP_INTERVAL_MS
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pause = async (ms) => { await sleep(ms); if (ending) throw new Error('stopped'); }, secs = () => `${((Date.now() - T0) / 1000).toFixed(0).padStart(4)} s`;
const tokens = new Set(), wrong = []; let checks = 0;
const say = (text) => { let t = String(text); for (const k of tokens) t = t.split(k).join('<token>'); console.log(`${secs()}  ${t}`); };
const check = (name, expected, got, ok, why) => { checks++; if (!ok) wrong.push(name); say(`${ok ? 'ok   ' : 'WRONG'}  ${name}: expected ${expected}; came ${got}${!ok && why ? ` | ${why}` : ''}`); return ok; };
const usage = (text) => { console.log(`RESULT FAIL  ${text}`); process.exit(1); };
if (!arg('devnet') || !arg('tree') || !['old', 'fixed'].includes(expect) || ![1, 2, 3, 4].includes(N)) usage('usage: node old-shares-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect old|fixed] [--node 1|2|3|4]');
const dir = resolve(arg('devnet')), tree = resolve(arg('tree')), home = (n) => join(dir, `node${n}`);
const OWNER = N === 2 ? 1 : 2, PUBLISHER = 5, ALL = [1, 2, 3, 4, 5, 6]; // the graph's creator and the publisher are other nodes than the one under test

// ── Nodes, chain and store: 127.0.0.1 only ──────────────────────────────────
const local = (what, url) => { const u = new URL(url); if (u.hostname !== '127.0.0.1') throw new Error(`local devnet only: ${what} is at ${u.hostname}`); return u; };
const nodes = {};
function readNodes() {
  for (const n of ALL) {
    const config = JSON.parse(readFileSync(join(home(n), 'config.json'), 'utf8'));
    const token = readFileSync(join(home(n), 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim(); tokens.add(token);
    if (!Number.isInteger(config.apiPort)) throw new Error(`node${n} has no apiPort in its config.json`);
    local(`node${n}'s chain`, config.chain?.rpcUrl); nodes[n] = { token, port: config.apiPort, config };
  }
}
async function call(n, method, route, body, ms = 60_000) {
  try {
    const res = await fetch(`http://127.0.0.1:${nodes[n].port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${nodes[n].token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw); } catch { /* not JSON */ }
    return { status: res.status, json: json ?? {}, raw };
  } catch (e) { return { status: 0, json: {}, raw: String(e.message) }; }
}
const failed = (what, r) => new Error(`${what}: ${r.status} ${r.raw.slice(0, 300)}`);
/** Calls again while the node answers "503, retryable"; anything else is returned as it is. */
async function steady(n, route, body, ms) { let r; for (let i = 0; i < 6; i++) { r = await call(n, 'POST', route, body, ms); if (!(r.status === 503 && r.json.retryable)) break; await sleep(3000); } return r; }
async function rpc(method, params) {
  const res = await fetch(nodes[N].config.chain.rpcUrl, { method: 'POST', signal: AbortSignal.timeout(20_000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const json = await res.json(); if (json.error) throw new Error(`${method}: ${json.error.message}`); return json.result;
}

/** The store of the node under test over SPARQL HTTP, the same while the node runs and while it is stopped. */
const store = {};
function findStore() {
  const s = nodes[N].config.store ?? {};
  if (s.backend === 'blazegraph') {
    const u = local('the store', s.options?.url); if (!u.pathname.endsWith(`/namespace/node${N}/sparql`)) throw new Error(`node${N} does not use a namespace of its own: ${u.pathname}`);
    store.query = store.update = u.href;
  } else if (s.backend === 'oxigraph-server') {
    if (!Number.isInteger(s.options?.port)) throw new Error(`node${N} has no port for its Oxigraph in config.json`);
    const base = `http://127.0.0.1:${s.options.port}`; store.query = `${base}/query`; store.update = `${base}/update`;
    // While the node is stopped nobody serves its store, so the script does, with the node's own binary and at the same port.
    store.serve = () => {
      const bin = readdirSync(join(home(N), 'oxigraph')).filter((f) => /^oxigraph-v[\d.]+$/.test(f)).sort().at(-1); if (!bin) throw new Error(`no Oxigraph binary in node${N}/oxigraph`);
      store.child = spawn(join(home(N), 'oxigraph', bin), ['serve', '--location', s.options.location ?? join(home(N), 'oxigraph-data'), '--bind', `127.0.0.1:${s.options.port}`], { stdio: 'ignore', detached: true });
      store.gone = new Promise((r) => { store.child.once('exit', r); store.child.once('error', r); });
    };
  } else throw new Error(`node${N} has the store ${s.backend}; the script knows blazegraph and oxigraph-server`);
}
async function openStore() {
  store.serve?.(); let last;
  for (let i = 0; i < 40; i++) { try { await sparql('SELECT ?s WHERE { GRAPH <urn:old-share:none> { ?s ?p ?o } } LIMIT 1'); return; } catch (e) { last = e; await sleep(500); } }
  throw new Error(`the store of node${N} does not answer: ${last?.message}`);
}
async function closeStore() { if (!store.child) return; store.child.kill('SIGTERM'); await Promise.race([store.gone, sleep(20_000)]); if (store.child.exitCode === null && store.child.signalCode === null) { store.child.kill('SIGKILL'); await store.gone; } store.child = undefined; }
const post = async (url, form) => { const res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(60_000), headers: { accept: 'application/sparql-results+json', // Blazegraph's servlet reads a body that names no charset as ISO-8859-1, which garbles "Č".
  'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' }, body: new URLSearchParams(form) }); const raw = await res.text(); if (!res.ok) throw new Error(`store: ${res.status} ${raw.slice(0, 200)}`); return raw; };
const XSD = 'http://www.w3.org/2001/XMLSchema#', esc = (v) => v.replace(/[\\"\n\r\t]/g, (c) => ({ '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r', '\t': '\\t' })[c]);
const term = (t) => (t.type === 'uri' ? `<${t.value}>` : t.type === 'bnode' ? `_:${t.value}` : `"${esc(t.value)}"${t['xml:lang'] ? `@${t['xml:lang']}` : t.datatype && t.datatype !== `${XSD}string` ? `^^<${t.datatype}>` : ''}`);
/** Rows as { variable: term in N-Triples form }. */
const sparql = async (query) => JSON.parse(await post(store.query, { query })).results.bindings.map((b) => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, term(v)])));
const update = (text) => post(store.update, { update: text });
const rowsWhere = (filter) => sparql(`SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } ${filter} }`), rowsIn = async (g) => (await sparql(`SELECT ?s ?p ?o WHERE { GRAPH ${g} { ?s ?p ?o } }`)).map((r) => ({ g, ...r }));

// ── Names, as the code builds them ──────────────────────────────────────────
const DKG = 'http://dkg.io/ontology/', TYPE = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>', LEDGER = '<urn:dkg:node:storage-ack-ledger>', d = (name) => `<${DKG}${name}>`;
let cg, onChainId; const at = (rest) => `<did:dkg:context-graph:${cg}/${rest}>`, opOf = (a) => `<urn:dkg:share:${cg}:old-${run}-${a.key}>`;
const shareGraph = (a) => at(`_shared_memory/${a.key === 'checksum' ? a.checksum : a.author}/${a.number}`), SWM_META = () => at('_shared_memory_meta');
const olderMark = (a) => `GRAPH ${at(`context/${onChainId}/_meta`)} { <${a.ual}> ${d('status')} "confirmed" }`;
const SCHEMA = 'http://schema.org/', WRONG_VALUE = `never published ${run}`;
const assets = ['below', 'plain', 'checksum', 'listed', 'changed'].map((key, i) => ({
  key, ordinal: i, name: `old-${key}-${run}`, subject: `urn:old-share:${run}:${key}`, seen: new Set(),
  quads: [['name', `"${key} ${run}"`], ['description', '"Čuvar \\"kopije\\""'], ['alternateName', '"copy"@en'], ['position', `"${40 + i}"^^<${XSD}integer>`], ['url', `urn:old-share:${run}:page`]].map(([p, object]) => ({ subject: `urn:old-share:${run}:${key}`, predicate: SCHEMA + p, object })),
}));
const [below] = assets, shared = assets.slice(1), restored = assets.slice(1, 4), changed = assets[4];
const control = { key: 'control', subject: `urn:old-share:${run}:control` };

// ── The node's own answers ──────────────────────────────────────────────────
// Stores differ in whether they write "é" as it is or as \u00E9, and whether a plain text names its type.
const plainTerm = (v) => String(v ?? '').replace(`^^<${XSD}string>`, '').replace(/\\u([0-9A-Fa-f]{4})/g, (_, x) => String.fromCharCode(parseInt(x, 16))), tail = (g) => String(g).replace(/[<>]/g, '').toLowerCase();
/** The asset's rows on the verifiable-memory view, from any graph ("p o"), and the graphs they come from. */
async function view(n, a) {
  let r; for (let i = 0; i < 5; i++) { r = await call(n, 'POST', '/api/query', { contextGraphId: cg, view: 'verifiable-memory', sparql: `SELECT ?g ?p ?o WHERE { GRAPH ?g { <${a.subject}> ?p ?o } }` }, 20_000); if (!(r.status === 503 && r.json.retryable)) break; await sleep(1500); }
  if (r.status !== 200 || !Array.isArray(r.json.result?.bindings)) return { error: `HTTP ${r.status} ${String(r.json.code ?? r.json.error ?? r.raw).slice(0, 160)}` };
  return { rows: [...new Set(r.json.result.bindings.map((b) => `${plainTerm(b.p)} ${plainTerm(b.o)}`))].sort(), graphs: [...new Set(r.json.result.bindings.map((b) => tail(b.g)))] };
}
async function names(n, a) { const r = await call(n, 'POST', '/api/query', { contextGraphId: cg, view: 'verifiable-memory', sparql: `SELECT ?name WHERE { <${a.subject}> <${SCHEMA}name> ?name }` }, 20_000); return r.status === 200 ? (r.json.result?.bindings ?? []).map((b) => plainTerm(b.name)) : [`HTTP ${r.status}`]; }
const same = (x, y) => x.length === y.length && x.every((v, i) => v === y[i]);
const events = async (since) => ((await call(N, 'GET', `/api/replication/events?cg=${encodeURIComponent(cg)}&limit=1000`, undefined, 20_000)).json.events ?? []).filter((e) => e.ts >= since).sort((x, y) => x.ts - y.ts);
const cursors = async () => (await call(N, 'GET', '/api/replication/cursors', undefined, 20_000)).json.cursors ?? [];
const mark = async () => (await cursors()).find((c) => c.context_graph_id === cg)?.last_reconciled_ordinal ?? null;
const logSince = (since, wanted) => {
  // The agent's lines carry local time ("2026-12-24 04:44:37 …"), the daemon's own a bracketed UTC time.
  const time = (l) => (l[0] === '[' ? new Date(l.slice(1, 25)) : new Date(l.slice(0, 19).replace(' ', 'T'))).getTime();
  try { return readFileSync(join(home(N), 'daemon.log'), 'utf8').split('\n').filter((l) => wanted.test(l) && time(l) >= since - 1000); } catch { return []; }
};
const why = (since, a, extra) => { const l = logSince(since, new RegExp(extra ?? (a.ual ? `${a.ual}(?!\\d)` : 'SWM cleanup'))).slice(-3).map((x) => x.replace(/^.*?\[\w+\] /, '').slice(0, 220)); return l.length ? `log: ${l.join(' / ')}` : 'nothing in the log about it'; };

// ── Starting and stopping the node, with the network's own script ───────────
let phase = 'untouched'; // → stopped → started (with the test settings) → untouched
function devnet(command, env = {}) {
  const libp2p = Number(/\/tcp\/(\d+)\//.exec(readFileSync(join(home(N), 'multiaddr'), 'utf8'))?.[1]); if (!libp2p) throw new Error(`node${N}/multiaddr holds no port`);
  return new Promise((done, fail) => {
    // detached: Ctrl-C reaches this script only, which then puts the node back itself.
    const child = spawn('bash', [join(tree, 'scripts/devnet.sh'), command, String(N)], { cwd: tree, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, DEVNET_DIR: dir, API_PORT_BASE: String(nodes[N].port - N + 1), LIBP2P_PORT_BASE: String(libp2p - N + 1), HARDHAT_PORT: new URL(nodes[N].config.chain.rpcUrl).port, ...env } });
    let out = ''; for (const s of [child.stdout, child.stderr]) s.on('data', (x) => { out = (out + x).slice(-600); });
    child.once('error', fail); child.once('exit', (code) => (code === 0 ? done() : fail(new Error(`devnet.sh ${command} ${N} ended with ${code}: ${out.trim().slice(-300)}`))));
  });
}
async function stopNode() {
  phase = 'stopping'; await devnet('stop-node');
  for (let i = 0; i < 30 && (await call(N, 'GET', '/api/status', undefined, 2000)).status !== 0; i++) await sleep(1000);
  if ((await call(N, 'GET', '/api/status', undefined, 2000)).status !== 0) throw new Error(`node${N} still answers after stop-node; its store is not touched`);
  phase = 'stopped';
}
async function startNode(env) {
  await devnet('start-node', env); // waits up to 120 s for the API by itself (DEVNET_NODE_READY_TIMEOUT)
  const t = Date.now(); while ((await call(N, 'GET', '/api/status', undefined, 5000)).status !== 200) { if (Date.now() - t > 60_000) throw new Error(`node${N} does not answer after its start; see node${N}/daemon.log`); await sleep(1000); }
}
/** Sets the node's saved mark of the graph; only while the node is stopped. */
function setMark(value) {
  const db = new DatabaseSync(join(home(N), 'node-ui.db'));
  try { const { changes } = db.prepare('UPDATE context_graph_subscriptions SET last_reconciled_ordinal = ? WHERE context_graph_id = ?').run(value, cg); return Number(changes); } finally { db.close(); }
}
/** Assets of July have no entry in the finalization inbox; with one, the node would answer from there. */
function emptyInbox() {
  const file = join(home(N), 'finalization-inbox-v1.sqlite3'); if (!existsSync(file)) return 0;
  const db = new DatabaseSync(file); let n = 0;
  try { for (const table of ['finalization_inbox_v1', 'finalization_pending_v2']) for (const a of assets) n += Number(db.prepare(`DELETE FROM ${table} WHERE context_graph_id = ? AND ual = ?`).run(cg, a.ual).changes); return n; } finally { db.close(); }
}

// ── The test ────────────────────────────────────────────────────────────────
async function publishAll() {
  const id = `old-shares-${run}`, made = await call(OWNER, 'POST', '/api/context-graph/create', { id, name: id, accessPolicy: 0, publishPolicy: 1, register: true }, 150_000);
  cg = made.json.created ?? made.json.contextGraphId ?? made.json.id;
  if (made.status >= 300 || made.status < 200 || !cg || made.json.registered === false) throw failed('create graph', made);
  await Promise.all(ALL.filter((n) => n !== OWNER).map(async (n) => { let r; for (let i = 0; i < 20; i++) { r = await call(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg }); if ((r.status >= 200 && r.status < 300) || r.status === 409) return; await pause(3000); } throw failed(`node${n} subscribe`, r); }));
  await Promise.all([PUBLISHER, N].map(async (n) => {
    const t = Date.now();
    for (;;) {
      const found = ((await call(n, 'GET', '/api/context-graph/list', undefined, 20_000)).json.contextGraphs ?? []).find((g) => g.id === cg && g.onChainId); if (found) { onChainId = String(found.onChainId); return; }
      if (Date.now() - t > 90_000) throw new Error(`node${n} never saw the graph's on-chain id`); await pause(2000);
    }
  }));
  say(`graph ${cg}, on chain as ${onChainId}; every node subscribes`);
  for (const a of assets) { // one after the other, so that the order on the chain is the order here
    const route = (verb) => `/api/knowledge-assets/${encodeURIComponent(a.name)}/${verb}`;
    const create = () => call(PUBLISHER, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name: a.name, quads: a.quads, alsoShareSwm: true }, 90_000);
    // A node knows the on-chain id of a graph it subscribed to before it holds the graph's own description, and takes no write until then.
    const began = Date.now(); let r = await create(), early = 0;
    while (r.status === 400 && r.json.code === 'CONTEXT_GRAPH_NOT_FOUND' && Date.now() - began < 120_000) { early++; await pause(2000); r = await create(); }
    if (early) say(`node${PUBLISHER}: writes refused with CONTEXT_GRAPH_NOT_FOUND for ${((Date.now() - began) / 1000).toFixed(0)} s after it subscribed (${early} times)`);
    for (let i = 0; i < 20 && (r.status === 207 || (r.status === 503 && r.json.retryable)); i++) { await pause(2000); r = await call(PUBLISHER, 'POST', route('swm/share'), { contextGraphId: cg }, 90_000); }
    if (r.status < 200 || r.status >= 300 || r.status === 207) throw failed(`node${PUBLISHER} create/share ${a.name}`, r);
    const pub = await steady(PUBLISHER, route('vm/publish'), { contextGraphId: cg }, 150_000); if (pub.status !== 200 || !pub.json.kaId || !pub.json.ual) throw failed(`node${PUBLISHER} publish ${a.name} (not confirmed)`, pub);
    a.ual = String(pub.json.ual); const parts = /\/(0x[0-9a-f]{40})\/(\d+)$/.exec(a.ual); if (!parts) throw new Error(`${a.key}: unexpected ual ${a.ual}`);
    [, a.author, a.number] = parts; a.checksum = ethers.getAddress(a.author); a.kaId = String((BigInt(a.author) << 96n) | BigInt(a.number)); // ka-ual-identity.ts
  }
  // The position of each asset in the graph's list on the chain.
  const address = JSON.parse(readFileSync(join(tree, 'packages/evm-module/deployments/localhost_contracts.json'), 'utf8')).contracts.ContextGraphStorage.evmAddress;
  const abi = new ethers.Interface(['function getContextGraphKaCount(uint256) view returns (uint256)', 'function getContextGraphKaAt(uint256,uint256) view returns (uint256)']);
  const read = async (fn, args) => BigInt(abi.decodeFunctionResult(fn, await rpc('eth_call', [{ to: address, data: abi.encodeFunctionData(fn, args) }, 'latest']))[0]);
  const count = await read('getContextGraphKaCount', [onChainId]); if (count !== BigInt(assets.length)) throw new Error(`the chain lists ${count} assets in the graph, not ${assets.length}`);
  for (const a of assets) if (String(await read('getContextGraphKaAt', [onChainId, a.ordinal])) !== a.kaId) throw new Error(`${a.key} is not at position ${a.ordinal} on the chain`);
  say(`node${PUBLISHER} published ${assets.length} assets, on the chain at positions 0 to ${assets.length - 1}`);
}

/** Waits until the node under test holds every published copy and has saved its mark. */
async function settled() {
  const until = Date.now() + 240_000; let nudged = 0, m;
  for (const a of assets) { for (;;) { const v = await view(PUBLISHER, a); if (v.rows?.length === a.quads.length) { a.published = v.rows; break; } if (Date.now() > until) throw new Error(`node${PUBLISHER} does not show its own ${a.key}: ${v.error ?? `${v.rows.length} rows`}`); await pause(2000); } }
  for (;;) {
    const held = await Promise.all(assets.map((a) => view(N, a))), all = held.every((v, i) => v.rows && same(v.rows, assets[i].published)); m = await mark();
    if (all && m >= assets.length) break;
    if (Date.now() > until) { if (!all) throw new Error(`node${N} does not hold all published copies: ${held.map((v, i) => `${assets[i].key} ${v.error ?? v.rows.length}`).join(', ')}`); if (m === null) throw new Error(`node${N} has no saved row for the graph`); break; }
    if (Date.now() - nudged > 15_000) { nudged = Date.now(); await call(N, 'POST', '/api/context-graph/reconcile', { contextGraphId: cg }, 60_000); } // only here, before the stop
    await pause(2000);
  }
  say(`node${N} holds all ${assets.length} published copies, its saved mark is ${m}`);
}

const mentions = (a) => new RegExp(`${a.author}/${a.number}(?!\\d)`, 'i');
const ofGraph = () => rowsWhere(`FILTER(STRSTARTS(STR(?g), "did:dkg:context-graph:${cg}/"))`), ofLedger = () => rowsIn(LEDGER);
async function makeOld() {
  const all = [...await ofGraph(), ...await ofLedger()], gone = new Set();
  for (const a of assets) {
    const hit = mentions(a), copy = all.filter((r) => tail(r.g) === tail(at(`_verifiable_memory/${a.author}/${a.number}`)));
    a.rows = copy; if (copy.length !== a.quads.length) throw new Error(`node${N}'s store holds ${copy.length} rows of ${a.key}, not ${a.quads.length}`);
    // Operations and ledger records that name the asset go as a whole, with the snapshot graphs they name.
    const whole = new Set(all.filter((r) => (r.g === SWM_META() || r.g === LEDGER) && hit.test(r.o)).map((r) => `${r.g} ${r.s}`));
    const snapshots = new Set(all.filter((r) => whole.has(`${r.g} ${r.s}`) && r.p === d('publicSnapshotGraph')).map((r) => r.o));
    for (const r of all) if (hit.test(r.g) || hit.test(r.s) || hit.test(r.o) || whole.has(`${r.g} ${r.s}`) || snapshots.has(r.g)) gone.add(r);
  }
  await remove(all, gone);
  const left = [...await ofGraph(), ...await ofLedger()].filter((r) => assets.some((a) => [r.g, r.s, r.o].some((t) => mentions(a).test(t))));
  if (left.length) throw new Error(`${left.length} rows about the assets are still in the store, e.g. ${left[0].g} ${left[0].p}`);
  const old = new Date(Date.now() - 160 * DAY).toISOString(), insert = [];
  const operation = (a) => `GRAPH ${SWM_META()} { ${opOf(a)} ${TYPE} ${d('WorkspaceOperation')} ; ${d('contextGraphId')} "${cg}" ; ${d('shareOperationId')} "old-${run}-${a.key}" ; ${d('publisherPeerId')} "old-peer" ; <http://www.w3.org/ns/prov#wasAttributedTo> "old-peer" ; ${d('publishedAt')} "${old}"^^<${XSD}dateTime> ; ${d('rootEntity')} <${a.subject}> . <${a.subject}> ${d('workspaceOwner')} "old-peer" }`;
  for (const a of shared) {
    const rows = a.rows.map((r) => (a === changed && r.p === `<${SCHEMA}name>` ? { ...r, o: `"${WRONG_VALUE}"` } : r));
    if (rows.some((r) => /^_:/.test(r.s) || /^_:/.test(r.o))) throw new Error('unexpected blank node');
    insert.push(operation(a), `GRAPH ${shareGraph(a)} { ${rows.map((r) => `${r.s} ${r.p} ${r.o}`).join(' . ')} }`);
  }
  insert.push(operation(control), `GRAPH ${at('_shared_memory')} { <${control.subject}> <${SCHEMA}name> "control" }`, olderMark(below), olderMark(assets[3]));
  await update(`INSERT DATA { ${insert.join('\n')} }`);
  // The root covers every character, so a share that isn't stored exactly says nothing about the node.
  for (const a of shared) {
    const row = (r) => `${r.s} ${plainTerm(r.p)} ${plainTerm(r.o)}`, wanted = a.rows.map((r) => row(a === changed && r.p === `<${SCHEMA}name>` ? { ...r, o: `"${WRONG_VALUE}"` } : r)).sort();
    const stored = (await rowsIn(shareGraph(a))).map(row).sort();
    if (!same(stored, wanted)) throw new Error(`the old share of ${a.key} isn't stored as wanted: ${stored.find((r) => !wanted.includes(r)) ?? 'rows missing'}`);
  }
  const inbox = emptyInbox(); if (setMark(1) !== 1) throw new Error(`node${N} has no saved row for the graph in node-ui.db`);
  say(`node${N} stopped; ${gone.size} rows and ${inbox} inbox entries of the ${assets.length} assets removed, 4 old shares and 1 control put in, mark set to 1`);
}
async function remove(all, gone) {
  const parts = [], by = (key) => { const m = new Map(); for (const r of all) { const e = m.get(key(r)) ?? m.set(key(r), { r, all: 0, gone: 0 }).get(key(r)); e.all++; if (gone.has(r)) e.gone++; } return m; };
  const graphs = by((r) => r.g), subjects = by((r) => `${r.g} ${r.s}`), whole = (e) => e.gone > 0 && e.gone === e.all;
  for (const [g, e] of graphs) if (whole(e)) parts.push(`DROP SILENT GRAPH ${g}`);
  for (const e of subjects.values()) if (whole(e) && !whole(graphs.get(e.r.g))) parts.push(`DELETE WHERE { GRAPH ${e.r.g} { ${e.r.s} ?p ?o } }`);
  for (const r of gone) if (!whole(subjects.get(`${r.g} ${r.s}`)) && !whole(graphs.get(r.g))) parts.push(`DELETE DATA { GRAPH ${r.g} { ${r.s} ${r.p} ${r.o} } }`);
  for (const p of parts) await update(p);
}

/** What the store holds of the old operations: rows of each share graph, the operation itself, and since when the clean-up keeps it. */
async function shares() {
  const [meta, kept, plainRows, ...data] = await Promise.all([rowsIn(SWM_META()), sparql(`SELECT ?s ?o WHERE { GRAPH ${LEDGER} { ?s ${d('swmExpiryKeptAt')} ?o } }`),
    sparql(`SELECT ?o WHERE { GRAPH ${at('_shared_memory')} { <${control.subject}> ?p ?o } }`), ...shared.map((a) => rowsIn(shareGraph(a)))]);
  const state = {};
  for (const a of [...shared, control]) state[a.key] = {
    operation: meta.some((r) => r.s === opOf(a)), rows: a === control ? plainRows.length : data[shared.indexOf(a)].length,
    kept: Date.parse(/"([^"]+)"/.exec(kept.find((r) => r.s === opOf(a))?.o ?? '')?.[1] ?? '') || undefined,
    // A share in the new form can only have come from a peer: then the asset is no longer known from its old share alone.
    newForm: a !== control && meta.some((r) => r.s !== opOf(a) && mentions(a).test(`${r.s} ${r.o}`)),
  };
  return state;
}

async function watch() {
  const since = Date.now(); phase = 'started'; await startNode({ DKG_SYNC_ON_CONNECT_ENABLED: '0', DKG_SYNC_RECONCILER_ENABLED: '0' });
  const up = Date.now(), delay = Number(/startupDelay (\d+)ms/.exec(logSince(since, /VM reconciliation armed/).at(-1) ?? '')?.[1] ?? SWEEP);
  // First sweep after the start delay (at most VM_RECONCILE_STARTUP_MAX_DELAY_MS = 60 s), then every 60 s; one sweep takes up at most
  // VM_RECONCILE_PERIODIC_BOUND_BATCH_SIZE = 8 graphs. The minute and a half on top is for the pass itself.
  const graphs = (await cursors()).filter((c) => c.on_chain_id).length, sweeps = Math.max(1, Math.ceil(graphs / 8)), wait = delay + (sweeps - 1) * SWEEP + 90_000, until = Math.min(up + wait, T0 + LIMIT - 60_000);
  say(`node${N} answers after ${((up - since) / 1000).toFixed(0)} s; mark ${await mark()}, first sweep ${(delay / 1000).toFixed(0)} s after the start, ${graphs} graphs in ${sweeps} sweep(s): copies due within ${(wait / 1000).toFixed(0)} s`);
  if (!logSince(since, /DKG_SYNC_RECONCILER_ENABLED=0/).length) say('note: the log does not say that the sync by itself is off; a peer may have delivered copies');

  let clean, state, before; const bad = [], lost = new Set(), early = Math.min(up + 120_000, until + 30_000);
  const by = {}; // key → { ts, promote, fetch, already, defer }
  for (;;) {
    const [list, ...views] = await Promise.all([events(since), ...assets.map((a) => view(N, a))]);
    for (const a of assets) { const mine = list.filter((e) => String(e.ka_id) === a.kaId), first = (action) => mine.find((e) => e.action === action); by[a.key] = { all: mine, promote: first('promote'), fetch: first('fetch'), already: first('already'), defer: first('defer') }; }
    views.forEach((v, i) => { const a = assets[i]; if (v.error) { a.lastError = v.error; return; } a.now = v.rows; if (v.rows.length && a.shownAt === undefined) a.shownAt = Date.now(); for (const row of v.rows) if (!a.published.includes(row) && !a.seen.has(row)) { a.seen.add(row); bad.push(`${a.key}: ${row.slice(0, 120)}`); } });
    // Looked up before the views: a share that was gone then, while the view shows no copy now, was removed too early.
    for (const a of before ? shared : []) if ((!before[a.key].operation || !before[a.key].rows) && !a.now?.length) lost.add(a.key);
    before = state = await shares();
    if (!clean && !state.control.operation && !state.control.rows && shared.every((a) => state[a.key].kept || !state[a.key].operation)) clean = Date.now();
    const visited = (a) => by[a.key].promote || by[a.key].already || by[a.key].defer, complete = (a) => a.now && same(a.now, a.published);
    const listed = assets[3], mayStayMissing = (a) => a === below || a === changed || (!fixed && a === listed);
    const ready = clean && shared.every(visited) && shared.every((a) => complete(a) || (mayStayMissing(a) && (a !== changed || Date.now() > until - 30_000)));
    if (ready || (Date.now() > until && (clean || Date.now() > early))) break;
    await pause(2000);
  }
  report(since, up, by, state, clean, bad, lost, wait); await records(since, by);
}

const after = (ts, up) => `${((ts - up) / 1000).toFixed(0)} s after the start`;
const story = (e) => e.all.map((x) => `${x.action}${x.detail ? ` ${x.detail}` : ''}`).filter((x, i, l) => x !== l[i - 1]).slice(0, 5).join(', ') || 'not visited';
/** Stored from the node's own share: promoted without asking a peer first, and no share in the new form has come in. */
const fromShare = (e) => Boolean(e.promote && !(e.fetch && e.fetch.ts <= e.promote.ts));
function report(since, up, by, state, clean, bad, lost, wait) {
  // 1. The clean-up of old shares: it ran, removed what it may remove, and left the shares of the four assets.
  const marks = shared.map((a) => state[a.key].kept).filter(Boolean), last = Math.max(...marks);
  check('clean-up ran', 'the control operation and its data removed', `${state.control.operation || state.control.rows ? 'still there' : 'removed'}${marks.length ? `, clean-up at ${after(last, up)}` : ''}`, !state.control.operation && !state.control.rows, why(since, control));
  check('clean-up keeps the old shares', '4 of 4 marked as kept, none lost before its copy was there', `${marks.length} of 4 marked, lost: ${[...lost].join(', ') || 'none'}`, marks.length === 4 && lost.size === 0, why(since, control));
  // 2. Copies from the share.
  for (const a of restored) {
    const e = by[a.key], own = fromShare(e), whole = a.now && same(a.now, a.published), shown = `${a.now?.length ?? a.lastError ?? 0} of ${a.published.length} rows`;
    if (state[a.key].newForm && own) check(`${a.key} known only from its old share`, 'no share in the new form', 'a peer delivered one meanwhile, so the run shows nothing for this asset', false, why(since, a));
    else if (fixed) check(`${a.key} stored from its old share`, `promote without a fetch within ${(wait / 1000).toFixed(0)} s, the same rows as on node${PUBLISHER}`, `${story(e)}${e.promote ? ` (${after(e.promote.ts, up)}${marks.length ? `, clean-up ${last <= e.promote.ts ? 'before' : 'after'} it` : ''})` : ''}, ${shown}${whole ? ', all equal' : ''}`, own && whole, why(since, a));
    else if (a.key === 'listed') check('listed stays missing', 'no promote, no rows (it counts as published)', `${story(e)}, ${shown}`, !e.promote && e.already && !a.now?.length, why(since, a));
    else check(`${a.key} not stored from its old share`, 'no promote; peers give it', `${story(e)}, ${shown}`, !own && Boolean(e.fetch || e.defer), why(since, a));
  }
  // 3. The share with a changed row.
  const c = by.changed, got = changed.now?.length ? (same(changed.now, changed.published) ? 'complete, from the peers' : 'other rows') : 'missing';
  check('changed not taken from its share', 'no promote before a fetch; then complete from the peers, or missing', `${story(c)}; ${got}`, !fromShare(c) && Boolean(c.fetch || c.defer) && got !== 'other rows', why(since, changed));
  check('nothing wrong shown as published', 'only published rows on the view the whole time', bad.length ? bad.slice(0, 2).join(' / ') : 'only published rows', bad.length === 0);
}
async function records(since, by) {
  // The record tells the two sources apart as well: from the share there is no transaction, only the chain's own state.
  if (fixed) for (const a of restored) {
    const rows = await sparql(`SELECT ?p ?o WHERE { GRAPH ${at('_meta')} { <${a.ual}> ?p ?o } }`), kind = plainTerm(rows.find((r) => r.p === d('confirmationKind'))?.o), tx = rows.some((r) => r.p === d('transactionHash'));
    check(`${a.key}'s record`, 'confirmed as "finalized-materialization", no transaction', `${kind || 'no kind'}${tx ? ', with a transaction' : ''}`, kind === '"finalized-materialization"' && !tx, why(since, a));
    const n = await names(N, a), other = await names(PUBLISHER, a); check(`${a.key} in a plain query`, `${other.join(', ')} (as on node${PUBLISHER})`, n.join(', ') || 'nothing', n.length === 1 && n[0] === other[0], why(since, a));
  }
  const state = await shares(), still = shared.filter((a) => state[a.key].operation).length, data = shared.filter((a) => state[a.key].rows).length;
  check('old operations at the end', '4 of 4', `${still} of 4 (share data of ${data})`, still === 4, why(since, control));
  // 5. Below the mark: only printed (#4479).
  const v = await view(N, below), m = (await sparql(`SELECT ?o WHERE { ${olderMark(below).replace('"confirmed"', '?o')} }`)).length;
  say(`info   below (listed in the older layout, below the mark): ${story(by.below)}; the view shows ${v.error ?? `${v.rows.length} rows`}; still listed: ${m ? 'yes' : 'no'}; mark now ${await mark()}`);
}

// ── Putting the node back ───────────────────────────────────────────────────
let undoing, running;
const undo = () => (undoing ??= (async () => {
  await Promise.race([running?.catch(() => {}), sleep(200_000)]); // the step under way ends first (a start takes up to 180 s)
  if (phase === 'untouched') return;
  say(`putting node${N} back`); await closeStore(); if (phase !== 'stopped') await stopNode(); let broken;
  try {
    await openStore(); const ops = [...shared, control];
    if (assets.every((a) => a.ual)) {
      const parts = ops.flatMap((a) => [SWM_META(), LEDGER].map((g) => `DELETE WHERE { GRAPH ${g} { ${opOf(a)} ?p ?o } }`));
      parts.push(...ops.map((a) => `DELETE WHERE { GRAPH ${SWM_META()} { <${a.subject}> ${d('workspaceOwner')} ?o } }`), `DELETE WHERE { GRAPH ${at('_shared_memory')} { <${control.subject}> ?p ?o } }`, ...[below, assets[3]].map((a) => `DELETE DATA { ${olderMark(a)} }`));
      const heads = await sparql(`SELECT ?o WHERE { GRAPH ${SWM_META()} { ?s ${d('assertionGraph')} ?o } }`);
      for (const a of shared) if (!heads.some((h) => h.o === shareGraph(a))) parts.push(`DROP SILENT GRAPH ${shareGraph(a)}`); // unless a newer share uses the graph by now
      for (const p of parts) await update(p);
      setMark(0);
    }
  } catch (e) { broken = e; } finally { await closeStore(); }
  await startNode(); phase = 'untouched';
  if (broken) throw broken;
  const until = Date.now() + 90_000; let n = 0;
  if (assets.every((a) => a.published)) for (;;) { n = (await Promise.all(assets.map((a) => view(N, a)))).filter((v, i) => v.rows && same(v.rows, assets[i].published)).length; if (n === assets.length || Date.now() > until) break; await sleep(3000); }
  say(`node${N} runs as usual again, holds ${n} of ${assets.length} published copies${n < assets.length ? ' (it fetches the others from its peers by itself)' : ''}`);
})());
async function finish(error) {
  try { await undo(); } catch (e) { wrong.push('putting the node back'); say(`WRONG  node${N} could not be put back: ${e.message}. Start it with: scripts/devnet.sh restart-node ${N}`); }
  const pass = !error && wrong.length === 0; say(`RESULT ${pass ? 'PASS' : 'FAIL'}  expect ${expect}, node${N} (${nodes[N]?.config.store?.backend ?? '?'}): ${error ? `stopped: ${error.message ?? error}` : pass ? `${checks} checks right` : `wrong: ${wrong.join(', ')}`}`); process.exit(pass ? 0 : 1);
}
const once = (e) => { if (!ending) { ending = true; void finish(e); } };
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => once(new Error(s)));
process.on('uncaughtException', once); process.on('unhandledRejection', once);
setTimeout(() => once(new Error(`not done after ${LIMIT / 60_000} minutes`)), LIMIT);

async function main() {
  readNodes(); findStore(); ({ ethers } = createRequire(join(tree, 'packages/chain/package.json'))('ethers'));
  if (BigInt(await rpc('eth_chainId', [])) !== 31337n) throw new Error('local devnet only: the chain is not 31337');
  const status = {}; for (const n of ALL) { const r = await call(n, 'GET', '/api/status', undefined, 15_000); if (r.status !== 200) throw failed(`node${n} status`, r); if (!String(r.json.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only: node${n} is on chain ${r.json.chain?.chainId}`); status[n] = r.json; }
  // A merged copy for reading is kept up to date by the node's own writes only, so rows changed under it would not show there.
  const merged = nodes[N].config.query?.readGraphs; if (merged && merged !== 'off') throw new Error(`node${N} has query.readGraphs ${JSON.stringify(merged)}; the script needs it off`);
  say(`version ${status[N].version}, commit ${status[N].commit ?? '-'}; expect ${expect}; node${N} (${nodes[N].config.nodeRole}, ${nodes[N].config.store.backend})`);
  await publishAll(); await settled(); if (ending) return;
  await stopNode(); if (ending) return;
  try { await openStore(); await makeOld(); } finally { await closeStore(); }
  if (!ending) await watch();
}
running = main(); running.then(() => once(), once);
