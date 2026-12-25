// old-copies-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect old|fixed] [--node 3]   Local devnet only (#4431, #4491):
// does a node clear, after a restart, the copies that releases up to 10.2.5 left behind when a published asset was updated, and what does that cost?
// Node 3 (Blazegraph; --node 1: managed Oxigraph server) creates a public graph, publishes four small assets and updates three of them. While it
// runs, the script writes into its store what a node up to 10.2.5 leaves in `<graph>/context/<on-chain id>` and in that graph's `_meta`:
//   first      published once, with a copy                                                  stays (the copy says the same as the asset)
//   plain      updated, copy of version 1 (special characters)                              goes
//   doubtful   updated, the copy has one statement more than its Merkle root covers         stays, named in the log
//   shared     updated, two subjects; an older asset has one of them as its root entity     the other subject's statements go, the rest stays
//   m1 to m200 made up, not on the chain: updated, with a copy; the copy of m5 has 6,000 statements (more than 1 MB)          go
//   damaged    made up: version 3 has the content of version 1 again, and its own graph lacks a statement, so the copy is the only whole place;
//              stays, named in the log. Before the second restart the script puts the statement back, then the copy goes.
//   20,000 made-up assets in their first version, with a copy: they give the listing the size it has on a large publisher     stay
//   next door  two made-up updated assets with a copy in a second graph (`<graph>-next`) that the node doesn't know          stay
// The made-up assets have no `status`, so the node counts them neither as published nor as something to hand to its peers.
// The running node leaves the copies alone: it looks once per start, and at that time the graph had none. Then the node is restarted, twice.
// Both times a small module is loaded into it (NODE_OPTIONS=--import) that notes each request to the store which names the copies' graphs: kind,
// time, size, answer. So the script sees how many requests there are, and how long the listing takes inside the node.
// Setting of the test starts: DKG_VM_RECONCILE_INTERVAL_MS=2000 instead of 60000. The clean-up does at most 8 copies or 5,000 statements in each
// pass (OLD_VERSION_COPIES_STEP), so with the usual setting there are up to 60 s between two steps; the steps themselves are the same, and the
// answers of the node are measured under a denser load than usual.
// --expect old (10.2.5): nothing is cleared, the view keeps showing both values.
// At the end, after an error and after Ctrl-C too: everything written here is removed again and the node is started as usual. The four assets and
// the graph stay on the local chain. Usually 7 to 9 minutes; the test stops itself after 10, putting the node back takes one to two more.
import { spawn } from 'node:child_process'; import { randomBytes } from 'node:crypto'; import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os'; import { dirname, join, resolve } from 'node:path'; import { pathToFileURL } from 'node:url';

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
const expect = arg('expect') ?? 'fixed', fixed = expect === 'fixed', N = Number(arg('node') ?? 3), BULK = Number(arg('bulk') ?? 20_000), COPIES = Number(arg('copies') ?? 200);
const T0 = Date.now(), LIMIT = 10 * 60_000, run = T0.toString(36);
const INTERVAL = 2_000;                  // DKG_VM_RECONCILE_INTERVAL_MS of the test starts; the first pass comes at most this long after the start
const STEP = 8;                          // OLD_VERSION_COPIES_STEP.copies
const LARGE = 6_000;                     // statements of the large copy; one step ends after 5,000 (OLD_VERSION_COPIES_STEP.statements)
const INDEX_AGE = 30_000;                // DEFAULT_GRAPH_SET_REVALIDATE_MS: so long a managed Oxigraph node may not see a graph written beside it
let ending = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pause = async (ms) => { await sleep(ms); if (ending) throw new Error('stopped'); };
const tokens = new Set(), wrong = []; let checks = 0;
const say = (text) => { let t = String(text); for (const k of tokens) t = t.split(k).join('<token>'); console.log(`${((Date.now() - T0) / 1000).toFixed(0).padStart(4)} s  ${t}`); };
const check = (name, expected, got, ok, why) => { checks++; if (!ok) wrong.push(name); say(`${ok ? 'ok   ' : 'WRONG'}  ${name}: expected ${expected}; came ${got}${!ok && why ? ` | ${why}` : ''}`); return ok; };
const usage = (text) => { console.log(`RESULT FAIL  ${text}`); process.exit(1); };
if (!arg('devnet') || !arg('tree') || !['old', 'fixed'].includes(expect) || ![1, 2, 3, 4].includes(N) || !(BULK >= 0) || !(COPIES >= 5)) usage('usage: node old-copies-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect old|fixed] [--node 1|2|3|4]');
const dir = resolve(arg('devnet')), tree = resolve(arg('tree')), home = (n) => join(dir, `node${n}`), CORES = [1, 2, 3, 4], ALL = [1, 2, 3, 4, 5, 6];
const ms = (v) => (v === undefined ? '-' : v < 10_000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(1)} s`), sum = (l) => l.reduce((a, b) => a + b, 0);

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
async function call(n, method, route, body, limit = 60_000) {
  try {
    const res = await fetch(`http://127.0.0.1:${nodes[n].port}${route}`, { method, signal: AbortSignal.timeout(limit), headers: { authorization: `Bearer ${nodes[n].token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw); } catch { /* not JSON */ }
    return { status: res.status, json: json ?? {}, raw };
  } catch (e) { return { status: 0, json: {}, raw: String(e.message) }; }
}
const failed = (what, r) => new Error(`${what}: ${r.status} ${r.raw.slice(0, 300)}`);
/** Calls again while the node answers "503, retryable"; anything else is returned as it is. */
async function steady(n, route, body, limit) { let r; for (let i = 0; i < 6; i++) { r = await call(n, 'POST', route, body, limit); if (!(r.status === 503 && r.json.retryable)) break; await pause(3000); } return r; }
async function chainId() {
  const res = await fetch(nodes[N].config.chain.rpcUrl, { method: 'POST', signal: AbortSignal.timeout(20_000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
  const json = await res.json(); if (json.error) throw new Error(`eth_chainId: ${json.error.message}`); return BigInt(json.result);
}

/** The store of the node under test over SPARQL HTTP. A managed Oxigraph server only answers while its node runs. */
const store = {};
function findStore() {
  const s = nodes[N].config.store ?? {};
  if (s.backend === 'blazegraph') {
    const u = local('the store', s.options?.url); if (!u.pathname.endsWith(`/namespace/node${N}/sparql`)) throw new Error(`node${N} does not use a namespace of its own: ${u.pathname}`);
    store.query = store.update = u.href;
  } else if (s.backend === 'oxigraph-server') {
    if (!Number.isInteger(s.options?.port)) throw new Error(`node${N} has no port for its Oxigraph in config.json`);
    const base = `http://127.0.0.1:${s.options.port}`; store.query = `${base}/query`; store.update = `${base}/update`;
  } else throw new Error(`node${N} has the store ${s.backend}; the script knows blazegraph and oxigraph-server`);
}
// The body as it is, with the node's own content types (sparql-content-types.ts): a form is cut off at about 200 KB by Blazegraph's servlet, and
// without a charset it reads the body as ISO-8859-1, which garbles "Č".
async function post(url, type, body) {
  const res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(120_000), headers: { accept: 'application/sparql-results+json', 'content-type': `application/sparql-${type}; charset=utf-8` }, body });
  const raw = await res.text(); if (!res.ok) throw new Error(`store: ${res.status} ${raw.slice(0, 200)}`); return raw;
}
const XSD = 'http://www.w3.org/2001/XMLSchema#', esc = (v) => v.replace(/[\\"\n\r\t]/g, (c) => ({ '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r', '\t': '\\t' })[c]);
const term = (t) => (t.type === 'uri' ? `<${t.value}>` : t.type === 'bnode' ? '_:b' : `"${esc(t.value)}"${t['xml:lang'] ? `@${t['xml:lang'].toLowerCase()}` : t.datatype && t.datatype !== `${XSD}string` ? `^^<${t.datatype}>` : ''}`);
/** Rows as { variable: term in N-Triples form }. */
const sparql = async (query) => JSON.parse(await post(store.query, 'query', query)).results.bindings.map((b) => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, term(v)])));
const update = (text) => post(store.update, 'update', text);
const line = (r) => `${r.s} ${r.p} ${r.o}`;
const rowsIn = async (g) => sparql(`SELECT ?s ?p ?o WHERE { GRAPH ${g} { ?s ?p ?o } }`);

// ── Names, as the code builds them, and the assets ──────────────────────────
const DKG = 'http://dkg.io/ontology/', SCHEMA = 'http://schema.org/', d = (name) => `<${DKG}${name}>`, NAME = `<${SCHEMA}name>`, INT = `^^<${XSD}integer>`;
const TRUST = /trustLevel>$/;
let cg, onChainId, chainPrefix; const at = (rest, graph = cg) => `<did:dkg:context-graph:${graph}/${rest}>`;
const scopedData = () => at(`context/${onChainId}`), scopedMeta = () => at(`context/${onChainId}/_meta`), META = () => at('_meta');
const subjectOf = (key) => `urn:old-copies:${run}:${key}`, quad = (subject, p, object) => ({ subject, predicate: SCHEMA + p, object });
const real = ['first', 'plain', 'doubtful', 'shared'].map((key) => ({
  key, name: `old-copies-${key}-${run}`, subject: subjectOf(key), second: key === 'shared' ? `${subjectOf(key)}:part` : undefined, updated: key !== 'first',
  quads: (word) => [quad(subjectOf(key), 'name', `"${word} ${key} ${run}"`),
    ...(key === 'plain' ? [quad(subjectOf(key), 'description', '"Čuvar \\"kopije\\" \\\\ и"'), quad(subjectOf(key), 'alternateName', '"copy"@en'), quad(subjectOf(key), 'position', `"41"${INT}`), quad(subjectOf(key), 'url', `urn:old-copies:${run}:page`)] : []),
    ...(key === 'shared' ? [quad(`${subjectOf(key)}:part`, 'name', `"${word} part ${run}"`)] : [])],
}));
const [first, plain, doubtful, shared] = real;
// The made-up author sorts before every other one, so that the listing starts with the made-up assets.
const author = `0x0000${randomBytes(18).toString('hex')}`, kaIdOf = (who, number) => String((BigInt(who) << 96n) | BigInt(number));
const madeUp = (number, key) => ({ key, number, ual: `${chainPrefix}/${author}/${number}`, subject: subjectOf(key), own: (graph = cg) => at(`_verifiable_memory/${author}/${number}`, graph) });
let updated, damaged, neighbours; const LARGE_KEY = 'm5';

// ── The node's own answers ──────────────────────────────────────────────────
const plainTerm = (v) => String(v ?? '').replace(`^^<${XSD}string>`, '').replace(/\\u([0-9A-Fa-f]{4})/g, (_, x) => String.fromCharCode(parseInt(x, 16)));
/** The names that the node gives for a subject, on the verifiable-memory view or without a view. */
async function names(subject, view) {
  const r = await steady(N, '/api/query', { contextGraphId: cg, ...(view ? { view: 'verifiable-memory' } : {}), sparql: `SELECT ?name WHERE { <${subject}> ${NAME} ?name }` }, 30_000);
  return r.status === 200 && Array.isArray(r.json.result?.bindings) ? [...new Set(r.json.result.bindings.map((b) => plainTerm(b.name).replace(/^"|"$/g, '')))].sort() : [`HTTP ${r.status} ${String(r.json.code ?? r.json.error ?? r.raw).slice(0, 120)}`];
}
const same = (x, y) => x.length === y.length && x.every((v, i) => v === y[i]);
const logSince = (since, wanted) => {
  // The agent's lines carry local time ("2026-12-24 04:44:37 …"), the daemon's own a bracketed UTC time.
  const time = (l) => (l[0] === '[' ? new Date(l.slice(1, 25)) : new Date(l.slice(0, 19).replace(' ', 'T'))).getTime();
  try { return readFileSync(join(home(N), 'daemon.log'), 'utf8').split('\n').filter((l) => wanted.test(l) && time(l) >= since - 1000); } catch { return []; }
};
const OURS = /[Oo]ld cop(y|ies) (of|in)|RS heal (after|sweep)|VM reconcile sweep failed/;
const why = (since) => { const l = logSince(since, OURS).slice(-3).map((x) => x.replace(/^.*?\[\w+\] /, '').slice(0, 260)); return l.length ? `log: ${l.join(' / ')}` : 'nothing in the log about old copies'; };

// ── The module that notes the node's requests ───────────────────────────────
let notes; // { folder, file, options }
function makeRecorder() {
  const folder = mkdtempSync(join(tmpdir(), 'old-copies-')), file = join(folder, 'requests.jsonl'), module = join(folder, 'record.mjs');
  writeFileSync(file, '');
  writeFileSync(module, `import { appendFile } from 'node:fs';
const real = globalThis.fetch, SCOPED = ${JSON.stringify(scopedData().slice(1, -1))};
const kindOf = (b) => b.includes('DELETE DATA') ? 'delete' : b.includes('contentScopeVersion') && b.includes('assertionVersion') && b.includes('LIMIT') ? 'list' : 'read';
globalThis.fetch = async function (input, init) {
  const body = init?.body;
  if (typeof body !== 'string' || !body.includes(SCOPED)) return real(input, init);
  const at = Date.now(), began = performance.now(), kind = kindOf(body);
  const note = (status) => appendFile(${JSON.stringify(file)}, JSON.stringify({ at, ms: performance.now() - began, kind, status, bytes: Buffer.byteLength(body), assets: kind === 'delete' ? body.split('ontology/batchId>').length - 1 : 0 }) + '\\n', () => {});
  try {
    const answer = await real(input, init);
    if (kind === 'list') answer.clone().text().then(() => note(answer.status), () => note(0)); else note(answer.status);
    return answer;
  } catch (e) { note(0); throw e; }
};
`);
  notes = { folder, file, options: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(module).href}`].filter(Boolean).join(' ') };
}
const requests = (since) => readFileSync(notes.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.at >= since);
const ofKind = (list, kind) => list.filter((r) => r.kind === kind);

// ── Starting and stopping the node, with the network's own script ───────────
let phase = 'untouched', written = false; // untouched → stopping → stopped → started (with the test settings) → untouched
function devnet(command, env = {}) {
  const libp2p = Number(/\/tcp\/(\d+)\//.exec(readFileSync(join(home(N), 'multiaddr'), 'utf8'))?.[1]); if (!libp2p) throw new Error(`node${N}/multiaddr holds no port`);
  return new Promise((done, fail) => {
    // detached: Ctrl-C reaches this script only, which then puts the node back itself.
    const child = spawn('bash', [join(tree, 'scripts/devnet.sh'), command, String(N)], { cwd: tree, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, DEVNET_DIR: dir, API_PORT_BASE: String(nodes[N].port - N + 1), LIBP2P_PORT_BASE: String(libp2p - N + 1), HARDHAT_PORT: new URL(nodes[N].config.chain.rpcUrl).port, DEVNET_NODE_READY_TIMEOUT: '150', ...env } });
    let out = ''; for (const s of [child.stdout, child.stderr]) s.on('data', (x) => { out = (out + x).slice(-600); });
    child.once('error', fail); child.once('exit', (code) => (code === 0 ? done() : fail(new Error(`devnet.sh ${command} ${N} ended with ${code}: ${out.trim().slice(-300)}`))));
  });
}
const answers = async () => (await call(N, 'GET', '/api/status', undefined, 3000)).status !== 0;
async function stopNode() {
  phase = 'stopping'; await devnet('stop-node');
  for (let i = 0; i < 30 && await answers(); i++) await sleep(1000);
  if (await answers()) throw new Error(`node${N} still answers after stop-node`);
  phase = 'stopped';
}
/** `whileStarting` gets the moment of the first answer: devnet.sh itself returns a little later. */
async function startNode(env) {
  let up; const started = devnet('start-node', env).then(() => 'started'), t = Date.now(); started.catch(() => {});
  for (;;) {
    if ((await call(N, 'GET', '/api/status', undefined, 5000)).status === 200) { up = Date.now(); break; }
    if (Date.now() - t > 200_000) throw new Error(`node${N} does not answer after its start; see node${N}/daemon.log`);
    await sleep(300);
  }
  return { up, started };
}
const testStart = async () => { phase = 'started'; return startNode({ NODE_OPTIONS: notes.options, DKG_VM_RECONCILE_INTERVAL_MS: String(INTERVAL) }); };

// ── Graph, assets, updates ──────────────────────────────────────────────────
async function publish(a, word) {
  const route = (verb) => `/api/knowledge-assets/${encodeURIComponent(a.name)}/${verb}`;
  const create = () => call(N, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name: a.name, quads: a.quads(word), alsoShareSwm: true }, 90_000);
  const began = Date.now(); let r = await create();
  while (r.status === 400 && r.json.code === 'CONTEXT_GRAPH_NOT_FOUND' && Date.now() - began < 90_000) { await pause(2000); r = await create(); }
  for (let i = 0; i < 20 && (r.status === 207 || (r.status === 503 && r.json.retryable)); i++) { await pause(2000); r = await call(N, 'POST', route('swm/share'), { contextGraphId: cg }, 90_000); }
  if (r.status < 200 || r.status >= 300 || r.status === 207) throw failed(`create/share ${a.key}`, r);
  const pub = await steady(N, route('vm/publish'), { contextGraphId: cg }, 150_000); if (pub.status !== 200 || !pub.json.kaId || !pub.json.ual) throw failed(`publish ${a.key} (not confirmed)`, pub);
  return pub.json;
}
/** The rows of the asset's own graph and its version and Merkle root, as soon as the node holds the version asked for. */
async function held(a, version) {
  const until = Date.now() + 60_000;
  for (;;) {
    const [rows, facts] = await Promise.all([rowsIn(a.own()), sparql(`SELECT ?p ?o WHERE { GRAPH ${META()} { <${a.ual}> ?p ?o } }`)]), fact = (n) => facts.filter((f) => f.p === d(n)).map((f) => f.o);
    const statements = rows.filter((r) => !TRUST.test(r.p)), versions = fact('assertionVersion').map((v) => /^"(\d+)"/.exec(v)?.[1]);
    if (same(versions, [String(version)]) && statements.length === a.quads('x').length && fact('merkleRoot').length === 1) return { statements, root: fact('merkleRoot')[0] };
    if (Date.now() > until) throw new Error(`node${N} does not hold version ${version} of ${a.key}: version ${versions.join(',') || '-'}, ${statements.length} statements`);
    await pause(1000);
  }
}
async function publishAll() {
  const id = `old-copies-${run}`, made = await call(N, 'POST', '/api/context-graph/create', { id, name: id, accessPolicy: 0, publishPolicy: 1, register: true }, 150_000);
  cg = made.json.created ?? made.json.contextGraphId ?? made.json.id;
  if (made.status >= 300 || made.status < 200 || !cg || made.json.registered === false) throw failed('create graph', made);
  // The other Cores confirm the publishes; the Edges aren't needed.
  await Promise.all(CORES.filter((n) => n !== N).map(async (n) => { let r; for (let i = 0; i < 20; i++) { r = await call(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg }); if ((r.status >= 200 && r.status < 300) || r.status === 409) return; await pause(3000); } throw failed(`node${n} subscribe`, r); }));
  for (const t = Date.now(); !onChainId;) {
    const found = ((await call(N, 'GET', '/api/context-graph/list', undefined, 20_000)).json.contextGraphs ?? []).find((g) => g.id === cg && g.onChainId); if (found) { onChainId = String(found.onChainId); break; }
    if (Date.now() - t > 90_000) throw new Error(`node${N} never saw the graph's on-chain id`); await pause(2000);
  }
  if (!/^\d+$/.test(onChainId)) throw new Error(`unexpected on-chain id ${onChainId}`);
  say(`graph ${cg}, on chain as ${onChainId}`);
  for (const a of real) {
    const { ual, kaId } = await publish(a, 'old'), parts = /^(.+)\/(0x[0-9a-f]{40})\/(\d+)$/.exec(ual); if (!parts) throw new Error(`${a.key}: unexpected ual ${ual}`);
    Object.assign(a, { ual, kaId: String(kaId), own: () => at(`_verifiable_memory/${parts[2]}/${parts[3]}`) }); chainPrefix = parts[1];
    if (a.kaId !== kaIdOf(parts[2], parts[3])) throw new Error(`${a.key}: kaId ${a.kaId} does not belong to ${ual}`);
    a.v1 = await held(a, 1);
  }
  say(`node${N} published ${real.length} assets`);
  for (const a of real.filter((x) => x.updated)) {
    // pull-from unlocks the published asset; discard drops the copied old statements, so that the new draft holds the new ones only.
    for (const [verb, body] of [['wm/pull-from', { contextGraphId: cg, layer: 'vm', onConflict: 'replace' }], ['wm/discard', { contextGraphId: cg }]]) { const r = await steady(N, `/api/knowledge-assets/${encodeURIComponent(a.name)}/${verb}`, body, 60_000); if (r.status !== 200) throw failed(`${verb} ${a.key}`, r); }
    const again = await publish(a, 'new'); if (again.ual !== a.ual) throw new Error(`${a.key}: the update became another asset, ${again.ual}`);
    await held(a, 2);
  }
  say(`node${N} updated ${real.filter((x) => x.updated).length} of them`);
}
/** Lets the running node finish its look for old copies in this graph, as long as there are none. */
async function lookedOnce() {
  const until = Date.now() + 45_000; let r;
  for (let quiet = 0; quiet < 2;) { r = await call(N, 'POST', '/api/context-graph/reconcile', { contextGraphId: cg }, 60_000); quiet = r.status === 200 && r.json.status === 'current' ? quiet + 1 : 0; if (Date.now() > until) break; await pause(1000); }
  if (r.json.status !== 'current') say(`note: the graph's pass answers ${r.status} ${r.json.status ?? r.raw.slice(0, 120)}, so the running node may still look for old copies`);
}

// ── What a node up to 10.2.5 leaves behind ──────────────────────────────────
let lib, expected;
const asQuad = (r) => ({ subject: r.s.slice(1, -1), predicate: r.p.slice(1, -1), object: r.o[0] === '<' ? r.o.slice(1, -1) : r.o, graph: 'urn:x' });
const rootOf = (rows) => `"${lib.toHex(lib.computeFlatKCRootV10(rows.map(asQuad), []))}"`;
const copyRows = (ual, kaId, root) => [['batchId', `"${kaId}"${INT}`], ['merkleRoot', root], ['materializedVersion', '"1:0"']].map(([p, o]) => ({ s: `<${ual}>`, p: d(p), o })); // promoteConfirmedKCToScopedGraph
const assetRows = (a, version, graph = cg, root) => [['contentScopeVersion', `"2"${INT}`], ['assertionVersion', `"${version}"${INT}`], ['assertionGraph', a.own(graph)], ...(root ? [['merkleRoot', root]] : [])].map(([p, o]) => ({ s: `<${a.ual}>`, p: d(p), o }));
const block = (g, rows) => `GRAPH ${g} { ${rows.map(line).join(' .\n')} }`;
async function writeCopies() {
  updated = Array.from({ length: COPIES }, (_, i) => madeUp(BULK + i + 1, `m${i + 1}`)); damaged = madeUp(BULK + COPIES + 1, 'damaged'); neighbours = [2, 3].map((i) => madeUp(BULK + COPIES + i, `next${i - 1}`));
  const data = [], meta = [], rest = [], gone = new Set(), partly = new Set();
  for (const a of real) {
    if (rootOf(a.v1.statements) !== a.v1.root) say(`note: the Merkle root of ${a.key}, computed here, is not the one the node stored; its copy may count as not confirmed`);
    const extra = a === doubtful ? [{ s: `<${a.subject}>`, p: `<${SCHEMA}alternateName>`, o: '"from another copy"' }] : [];
    const rows = [...a.v1.statements, ...extra], facts = copyRows(a.ual, a.kaId, a.v1.root); data.push(...rows); meta.push(...facts);
    if (a === plain) for (const r of [...rows, ...facts]) gone.add(line(r));
    if (a === shared) for (const r of rows) if (r.s === `<${a.subject}>`) partly.add(line(r));
  }
  // An asset in the older layout whose root entity is the second subject of `shared`.
  const older = { s: `<${chainPrefix}/${author}/${BULK + COPIES + 9}>`, p: d('rootEntity'), o: `<${shared.second}>` }; rest.push(block(META(), [older]));
  for (const a of updated) {
    const name = (word) => ({ s: `<${a.subject}>`, p: NAME, o: `"${word} ${a.key} ${run}"` });
    const rows = [name('old'), ...(a.key === LARGE_KEY ? Array.from({ length: LARGE - 1 }, (_, i) => ({ s: `<${a.subject}>`, p: `<${SCHEMA}keywords>`, o: `"${i} ${'old words '.repeat(12)}"` })) : [])];
    const facts = copyRows(a.ual, kaIdOf(author, a.number), rootOf(rows)); data.push(...rows); meta.push(...facts); for (const r of [...rows, ...facts]) gone.add(line(r));
    rest.push(block(a.own(), [name('new')]), block(META(), assetRows(a, 2, cg, rootOf([name('new')]))));
  }
  const whole = [['name', '"same again"'], ['alternateName', '"only in the copy"']].map(([p, o]) => ({ s: `<${damaged.subject}>`, p: `<${SCHEMA}${p}>`, o })), damagedFacts = copyRows(damaged.ual, kaIdOf(author, damaged.number), rootOf(whole));
  data.push(...whole); meta.push(...damagedFacts); rest.push(block(damaged.own(), whole.slice(0, 1)), block(META(), assetRows(damaged, 3, cg, rootOf(whole))));
  const next = `${cg}-next`;
  for (const a of neighbours) {
    const name = (word) => ({ s: `<${a.subject}>`, p: NAME, o: `"${word} ${a.key} ${run}"` }), rows = [name('old')];
    rest.push(block(at(`context/${onChainId}`, next), rows), block(at(`context/${onChainId}/_meta`, next), copyRows(a.ual, kaIdOf(author, a.number), rootOf(rows))), block(a.own(next), [name('new')]), block(at('_meta', next), assetRows(a, 2, next, rootOf([name('new')]))));
  }
  written = true; const began = Date.now();
  // Empty on 10.2.6; a node up to 10.2.5 has just left its own copies there, which are replaced by the ones made here.
  for (const g of [scopedData(), scopedMeta()]) { const n = (await rowsIn(g)).length; if (n && fixed) say(`note: ${g} already held ${n} rows`); await update(`DROP SILENT GRAPH ${g}`); }
  await update(`INSERT DATA { ${rest.join('\n')} }`); await update(`INSERT DATA { ${block(scopedData(), data)}\n${block(scopedMeta(), meta)} }`);
  for (let from = 1; from <= BULK; from += 2000) {
    const some = Array.from({ length: Math.min(2000, BULK - from + 1) }, (_, i) => madeUp(from + i, `b${from + i}`));
    const bulk = { data: some.map((a) => ({ s: `<${a.subject}>`, p: NAME, o: `"${a.key}"` })), meta: some.flatMap((a) => copyRows(a.ual, kaIdOf(author, a.number), `"${BigInt(a.number).toString(16).padStart(64, '0')}"`)) };
    await update(`INSERT DATA { ${block(scopedData(), bulk.data)}\n${block(scopedMeta(), bulk.meta)}\n${block(META(), some.flatMap((a) => assetRows(a, 1)))} }`);
    data.push(...bulk.data); meta.push(...bulk.meta); if (ending) throw new Error('stopped');
  }
  expected = { data: new Set(data.map(line)), meta: new Set(meta.map(line)), gone, partly, damaged: new Set([...whole, ...damagedFacts].map(line)), missing: whole[1] };
  // The Merkle root covers every character, so a copy that isn't stored exactly says nothing about the node.
  for (const [what, g, want] of [['statements', scopedData(), expected.data], ['rows', scopedMeta(), expected.meta]]) {
    const stored = new Set((await rowsIn(g)).map((r) => plainTerm(line(r)))), missing = [...want].find((r) => !stored.has(plainTerm(r)));
    if (missing || stored.size !== want.size) throw new Error(`the copies' ${what} aren't stored as written: ${stored.size} instead of ${want.size}${missing ? `, missing ${missing.slice(0, 200)}` : ''}`);
  }
  say(`copies written in ${ms(Date.now() - began)}: ${real.length} of the published assets, ${COPIES} made up as updated (one with ${LARGE} statements), 1 damaged, ${BULK} made up as never updated; ${expected.data.size} statements, ${expected.meta.size} rows`);
}

// ── Measuring and comparing ─────────────────────────────────────────────────
async function askListing(when) {
  let query;
  // The node's own text, taken from the built package; an older build has no such query, then the text is the one of 10.2.6.
  if (lib.listOldVersionCopies) await lib.listOldVersionCopies({ query: async (q) => { query = q; return { type: 'bindings', bindings: [] }; } }, { metaGraph: META().slice(1, -1), scopedMeta: scopedMeta().slice(1, -1), limit: 500 });
  else query = `SELECT DISTINCT ?ual ?assertionGraph WHERE { GRAPH ${scopedMeta()} { ?ual ${d('merkleRoot')} ?root } GRAPH ${META()} { ?ual ${d('contentScopeVersion')} ?scope ; ${d('assertionVersion')} ?version ; ${d('assertionGraph')} ?assertionGraph } FILTER(STR(?scope) = "2" && STR(?version) != "1") } LIMIT 500`;
  const took = []; let rows; for (let i = 0; i < 5; i++) { const t = performance.now(); rows = await sparql(query); took.push(performance.now() - t); }
  say(`info   the listing asked ${when}, 5 times: ${took.map((t) => Math.round(t)).join(', ')} ms for ${rows.length} assets among ${expected.meta.size / 3} copies`);
  return rows.map((r) => r.ual).sort();
}
/** Every half second /api/status and one query, until stop() is called. */
function probe() {
  const took = { status: [], query: [] }, bad = []; let on = true; const open = new Set();
  const one = async (kind, method, route, body) => { const t = performance.now(), r = await call(N, method, route, body, 60_000), v = performance.now() - t; took[kind].push(v); if (r.status !== 200) bad.push(`${kind} ${r.status} after ${ms(v)}`); };
  const loop = (async () => { while (on) { for (const p of [one('status', 'GET', '/api/status'), one('query', 'POST', '/api/query', { contextGraphId: cg, sparql: `SELECT ?name WHERE { <${plain.subject}> ${NAME} ?name }` })]) { open.add(p); p.finally(() => open.delete(p)); } await sleep(500); } })();
  return async () => { on = false; await loop; await Promise.all(open); const of = (l) => { const s = [...l].sort((a, b) => a - b); return `median ${ms(s[s.length >> 1])}, longest ${ms(s.at(-1))} of ${s.length}`; }; return { text: `status ${of(took.status)}; query ${of(took.query)}; not answered with 200: ${bad.length ? `${bad.length} (${bad.slice(0, 2).join(', ')})` : 'none'}`, longest: Math.max(...took.status, ...took.query) }; };
}
/** The graph under test row by row, and the number of rows of every other graph of the store. */
async function snapshot() {
  const own = `did:dkg:context-graph:${cg}/`, counts = await sparql('SELECT ?g (COUNT(*) AS ?n) WHERE { GRAPH ?g { ?s ?p ?o } } GROUP BY ?g');
  const others = new Map(counts.filter((r) => r.g && !r.g.startsWith(`<${own}`)).map((r) => [r.g, Number(/\d+/.exec(r.n)[0])]));
  const [data, meta, facts, assets] = await Promise.all([rowsIn(scopedData()), rowsIn(scopedMeta()), rowsIn(META()), sparql(`SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } FILTER(STRSTARTS(STR(?g), "${own}_verifiable_memory/")) }`)]);
  const set = (rows) => new Set(rows.map((r) => plainTerm(`${r.g ?? ''}${line(r)}`)));
  return { others, data: set(data), meta: set(meta), facts: set(facts), assets: set(assets) };
}
/** The line that the node writes when it is through with this graph. */
const lineOf = (since) => logSince(since, /Old copies of updated assets in/).find((l) => l.includes(`"${cg}"`))?.replace(/^.*?(Old copies of)/, '$1');
const minus = (x, y) => [...x].filter((r) => !y.has(r));
const copiesLeft = async () => { const all = [...updated, damaged, ...real]; const rows = await sparql(`SELECT ?ual WHERE { VALUES ?ual { ${all.map((a) => `<${a.ual}>`).join(' ')} } GRAPH ${scopedMeta()} { ?ual ${d('batchId')} ?b } }`); return new Set(rows.map((r) => r.ual.slice(1, -1))); };
const total = () => COPIES + 1 + real.length;
const both = (word, key = word) => [`new ${key} ${run}`, `old ${key} ${run}`];
const viewed = () => [[plain.subject, 'plain', 1], [doubtful.subject, 'doubtful', 2], [shared.subject, 'shared', 1], [shared.second, 'part', 2], [updated[4].subject, LARGE_KEY, 1]];

async function before() {
  // Every name, old and new, on the view. A managed Oxigraph node looks at the names of its graphs again after INDEX_AGE.
  const until = Date.now() + INDEX_AGE + 45_000; let seen;
  for (;;) { seen = await Promise.all(viewed().map(([subject]) => names(subject, true))); if (seen.every((s, i) => same(s, both(viewed()[i][1]))) || Date.now() > until) break; await pause(2000); }
  const left = (await copiesLeft()).size;
  check('before: the view shows old and new', 'two values for plain, doubtful, shared, its second subject and the large one', seen.map((s, i) => `${viewed()[i][1]} ${s.join(' + ') || 'nothing'}`).join('; '), seen.every((s, i) => same(s, both(viewed()[i][1]))), why(T0));
  check('before: the default query', 'only the new value of plain', (await names(plain.subject)).join(' + ') || 'nothing', same(await names(plain.subject), [`new plain ${run}`]));
  check('before: the running node leaves the copies alone', `${total()} of ${total()} there`, `${left} of ${total()}`, left === total(), why(T0));
  const listed = await askListing('before the restart'), want = [...updated, damaged, plain, doubtful, shared].map((a) => `<${a.ual}>`).sort();
  check('before: the listing', `the ${want.length} updated assets`, `${listed.length}${same(listed, want) ? ', the right ones' : ', others'}`, same(listed, want));
  const stop = probe(); await pause(8000); say(`info   answers of the node before the restart: ${(await stop()).text}`);
}

async function firstRestart(was) {
  await stopNode(); const since = Date.now(), { up, started } = await testStart(), stop = probe(), steps = Math.ceil((COPIES + 4) / STEP) + 1; // the large copy ends its step
  say(`node${N} answers ${ms(up - since)} after its start; copies are due from now on, in about ${steps} steps`);
  // Up to 4 s for a step beside the pause between two, and a minute for a slow machine.
  const until = Math.min(up + steps * (INTERVAL + 4000) + 60_000, T0 + LIMIT - 90_000), quiet = up + 30_000; let lastLeft = total(), done, line1;
  for (;;) {
    const left = (await copiesLeft()).size; if (lastLeft - left >= 80 || (left !== lastLeft && lastLeft === total())) { say(`       ${total() - left} of ${total()} copies removed, ${ms(Date.now() - up)} after the first answer`); lastLeft = left; }
    line1 = lineOf(since); if (line1) { done = Date.now(); break; }
    if (Date.now() > until || (!fixed && Date.now() > quiet)) break;
    await pause(1000);
  }
  const probes = await stop(); await started; await sleep(500);
  const now = await snapshot(), noted = requests(since), deletes = ofKind(noted, 'delete'), lists = ofKind(noted, 'list'), gone = COPIES + 1;
  if (!fixed) return old(was, now, line1, since);

  check('the clean-up is through', 'a line in the log', `${line1 ? 'a line' : 'no line'}${done ? `, ${ms(done - up)} after the first answer` : ''}`, Boolean(line1), why(since));
  const removed = [...minus(was.data, now.data), ...minus(was.meta, now.meta)], want = new Set([...expected.gone, ...expected.partly].map(plainTerm)), added = [...minus(now.data, was.data), ...minus(now.meta, was.meta)];
  const tooMuch = removed.filter((r) => !want.has(r)), tooFew = minus(want, new Set(removed));
  check('exactly the right copies are gone', `${want.size} statements and rows of plain, m1 to m${COPIES} and one subject of shared`, `${removed.length} gone, ${tooMuch.length} of them wrongly, ${tooFew.length} still there, ${added.length} new`, !tooMuch.length && !tooFew.length && !added.length, `${tooMuch[0] ? `wrongly gone: ${tooMuch[0].slice(0, 160)}; ` : ''}${tooFew[0] ? `still there: ${tooFew[0].slice(0, 160)}; ` : ''}${why(since)}`);
  const lostAssets = minus(was.assets, now.assets), lostFacts = minus(was.facts, now.facts);
  check('the assets themselves are untouched', 'nothing gone from their own graphs and from the graph\'s _meta', `${lostAssets.length} statements and ${lostFacts.length} rows gone`, !lostAssets.length && !lostFacts.length, (lostAssets[0] ?? lostFacts[0])?.slice(0, 200));
  otherGraphs(was, now, since);
  await viewAfter(since);
  const text = line1 ?? 'no line', [, late, lost] = /earlier values for (.*?)\. The stored statements don't give the Merkle root of (.*)$/.exec(text) ?? [], named = (list, a) => new RegExp(`${a.ual}(?!\\d)`).test(list ?? '');
  check('the line in the log', `${gone} removed, 3 left: doubtful and shared by name, damaged as one whose own statements are not whole`, text.slice(0, 560), text.includes(` ${gone} removed, 3 left,`) && named(late, doubtful) && named(late, shared) && !named(late, damaged) && named(lost, damaged), why(since));
  // One request per copy: each with the copy's rows, and one for shared, whose rows stay.
  // Blazegraph answers an update with 200, oxigraph-server with 204.
  const accepted = (r) => r.status >= 200 && r.status < 300, large = deletes.filter((r) => r.bytes > 1_000_000);
  check('each copy goes in one request', `${gone + 1} deletes, all accepted by the store, ${gone} with the rows of one copy, 1 larger than 1 MB`, `${deletes.length} deletes, ${deletes.filter((r) => !accepted(r)).length} not accepted, ${deletes.filter((r) => r.assets === 1).length} with the rows of one copy, ${deletes.filter((r) => r.assets > 1).length} with more; largest ${(Math.max(0, ...deletes.map((r) => r.bytes)) / 1e6).toFixed(2)} MB${large[0] ? ` in ${ms(large[0].ms)}` : ''}`,
    deletes.length === gone + 1 && deletes.every((r) => accepted(r) && r.assets <= 1) && deletes.filter((r) => r.assets === 1).length === gone && large.length === 1, noted.length ? why(since) : 'the node noted no request at all, so the module was not loaded');
  // The view's own reads name the graph too, so "read" holds a little more than the clean-up.
  const reads = ofKind(noted, 'read'), store1 = sum(noted.map((r) => r.ms));
  say(`info   inside the node: listing ${lists.map((r) => ms(r.ms)).join(', ') || '-'}; ${deletes.length} deletes in ${ms(sum(deletes.map((r) => r.ms)))}, longest ${ms(Math.max(0, ...deletes.map((r) => r.ms)))}; ${reads.length} reads that name the copies' graph in ${ms(sum(reads.map((r) => r.ms)))}, longest ${ms(Math.max(0, ...reads.map((r) => r.ms)))}`);
  if (lists.length && done) say(`info   ${gone} copies took ${ms(done - lists[0].at)}, of which the store worked ${ms(store1)} for these requests; with the usual 60 s between passes the same steps take about ${Math.round(steps)} minutes`);
  say(`info   answers of the node while it cleared: ${probes.text}`);
  await askListing('after the clean-up'); return now;
}
function otherGraphs(was, now, since) {
  const fewer = [...was.others].filter(([g, n]) => (now.others.get(g) ?? 0) < n), next = `<did:dkg:context-graph:${cg}-next/`, copies = fewer.filter(([g]) => /\/context\/\d+(\/_meta)?>$|\/_verifiable_memory\//.test(g) || g.startsWith(next));
  const show = (l) => l.slice(0, 3).map(([g, n]) => `${g} ${n} -> ${now.others.get(g) ?? 0}`).join(', '), there = [...now.others].filter(([g]) => g.startsWith(next)).length;
  check('no other graph has lost anything', `the ${was.others.size} other graphs, among them ${there} next door with old copies of their own`, copies.length ? show(copies) : 'none with published assets has fewer rows', !copies.length && there === 5, why(since));
  const rest = fewer.filter((f) => !copies.includes(f)); if (rest.length) say(`info   fewer rows in other graphs, from the node's usual work: ${show(rest)}`);
}
async function viewAfter(since) {
  const want = viewed().map(([, key, n]) => (n === 1 ? [`new ${key} ${run}`] : both(key))), until = Date.now() + INDEX_AGE + 15_000; let seen;
  for (;;) { seen = await Promise.all(viewed().map(([s]) => names(s, true))); if (seen.every((s, i) => same(s, want[i])) || Date.now() > until) break; await pause(2000); }
  check('after: the view', 'only the new value for plain, shared and the large one; two for doubtful and the second subject of shared', seen.map((s, i) => `${viewed()[i][1]} ${s.join(' + ') || 'nothing'}`).join('; '), seen.every((s, i) => same(s, want[i])), why(since));
  const other = await names(first.subject, true); check('after: an asset that was never updated', 'its value, once', other.join(' + ') || 'nothing', same(other, [`old first ${run}`]), why(since));
}
async function old(was, now, line1, since) {
  const lost = [...minus(was.data, now.data), ...minus(was.meta, now.meta)];
  check('old: nothing is cleared', 'no statement gone, no line in the log', `${lost.length} gone, ${line1 ? 'a line' : 'no line'}`, !lost.length && !line1, why(since));
  const seen = await Promise.all(viewed().map(([s]) => names(s, true)));
  check('old: the view', 'two values for every updated asset', seen.map((s, i) => `${viewed()[i][1]} ${s.join(' + ') || 'nothing'}`).join('; '), seen.every((s, i) => same(s, both(viewed()[i][1]))), why(since));
}

async function secondRestart() {
  // The damaged asset gets its statement back: the next start has to look again, and now the copy may go.
  await update(`INSERT DATA { ${block(damaged.own(), [expected.missing])} }`); const was = await snapshot();
  await stopNode(); const since = Date.now(), { up, started } = await testStart(), until = up + 60_000; let line2;
  while (!(line2 = lineOf(since)) && Date.now() < until) await pause(500);
  const took = Date.now() - up; await started; await pause(line2 ? 3 * INTERVAL : 0); // some more passes, which have to ask nothing
  const noted = requests(since), lists = ofKind(noted, 'list'), deletes = ofKind(noted, 'delete'), now = await snapshot(), gone = [...minus(was.data, now.data), ...minus(was.meta, now.meta)];
  check('second restart: little is asked', '1 listing, 1 delete, nothing twice', `${lists.length} listing(s) (${lists.map((r) => ms(r.ms)).join(', ')}), ${deletes.length} delete(s), ${ofKind(noted, 'read').length} reads that name the graph, ${ms(sum(noted.map((r) => r.ms)))} in all`, lists.length === 1 && deletes.length === 1, why(since));
  check('second restart: the copy that was the only whole place goes now', `its ${expected.damaged.size} statements and rows, nothing else; "1 removed, 2 left" in the log`, `${gone.length} gone; ${line2?.slice(0, 160) ?? 'no line'}${line2 ? `, ${ms(took)} after the first answer` : ''}`,
    gone.length === expected.damaged.size && gone.every((r) => [...expected.damaged].some((x) => plainTerm(x) === r)) && Boolean(line2?.includes(' 1 removed, 2 left,')), why(since));
  const lost = [...minus(was.assets, now.assets), ...minus(was.facts, now.facts)]; check('second restart: the assets themselves are untouched', 'nothing gone', `${lost.length} gone`, !lost.length, lost[0]?.slice(0, 200));
  otherGraphs(was, now, since);
}

// ── Putting the node back ───────────────────────────────────────────────────
async function removeWritten() {
  const next = `${cg}-next`, drop = [scopedData(), scopedMeta(), ...[...(updated ?? []), ...(damaged ? [damaged] : [])].map((a) => a.own()), at(`context/${onChainId}`, next), at(`context/${onChainId}/_meta`, next), at('_meta', next), ...(neighbours ?? []).map((a) => a.own(next))];
  for (let i = 0; i < drop.length; i += 50) await update(drop.slice(i, i + 50).map((g) => `DROP SILENT GRAPH ${g}`).join(' ;\n'));
  await update(`DELETE { GRAPH ${META()} { ?s ?p ?o } } WHERE { GRAPH ${META()} { ?s ?p ?o } FILTER(STRSTARTS(STR(?s), "${chainPrefix}/${author}/")) }`);
  const left = await sparql(`SELECT ?g WHERE { GRAPH ?g { ?s ?p ?o } FILTER(CONTAINS(STR(?s), "${author}") || ?g = ${scopedData()} || ?g = ${scopedMeta()}) } LIMIT 3`);
  if (left.length) throw new Error(`rows of this run are still in the store, e.g. in ${left[0].g}`);
  written = false;
}
let undoing, running;
const undo = () => (undoing ??= (async () => {
  await Promise.race([running?.catch(() => {}), sleep(210_000)]); // the step under way ends first (a start takes up to 200 s)
  if (phase === 'untouched' && !written) return;
  say(`putting node${N} back`); let broken;
  if (written) {
    // The managed Oxigraph server only runs with its node, so a stopped node is started first, without the test settings.
    if (phase === 'stopping' || phase === 'stopped') { const { started } = await startNode(); await started; phase = 'untouched'; }
    try { await removeWritten(); } catch (e) { broken = e; }
  }
  if (phase !== 'untouched') { if (phase !== 'stopped') await stopNode(); const { started } = await startNode(); await started; phase = 'untouched'; }
  if (broken) throw broken;
  say(`node${N} runs as usual again, the written copies are removed; plain on the view: ${(await names(plain.subject, true)).join(' + ')}`);
})());
async function finish(error) {
  try { await undo(); } catch (e) { wrong.push('putting the node back'); say(`WRONG  node${N} could not be put back: ${e.message}. Start it with: scripts/devnet.sh restart-node ${N}`); }
  if (notes && phase === 'untouched') rmSync(notes.folder, { recursive: true, force: true }); // not while a node still loads the module from there
  const pass = !error && wrong.length === 0; say(`RESULT ${pass ? 'PASS' : 'FAIL'}  expect ${expect}, node${N} (${nodes[N]?.config.store?.backend ?? '?'}): ${error ? `stopped: ${error.message ?? error}${wrong.length ? `; wrong before that: ${wrong.join(', ')}` : ''}` : pass ? `${checks} checks right` : `wrong: ${wrong.join(', ')}`}`); process.exit(pass ? 0 : 1);
}
const once = (e) => { if (!ending) { ending = true; void finish(e); } };
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => once(new Error(s)));
process.on('uncaughtException', once); process.on('unhandledRejection', once);
setTimeout(() => once(new Error(`not done after ${LIMIT / 60_000} minutes`)), LIMIT);

async function main() {
  readNodes(); findStore();
  if (await chainId() !== 31337n) throw new Error('local devnet only: the chain is not 31337');
  const status = {}; for (const n of ALL) { const r = await call(n, 'GET', '/api/status', undefined, 15_000); if (r.status !== 200) throw failed(`node${n} status`, r); if (!String(r.json.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only: node${n} is on chain ${r.json.chain?.chainId}`); status[n] = r.json; }
  // A merged copy for reading is kept up to date by the node's own writes only, so rows changed beside it would not show there.
  const merged = nodes[N].config.query?.readGraphs; if (merged && merged !== 'off') throw new Error(`node${N} has query.readGraphs ${JSON.stringify(merged)}; the script needs it off`);
  const built = join(tree, 'packages/publisher/dist/index.js'); if (!existsSync(built)) throw new Error(`the tree is not built: ${built}`);
  lib = await import(pathToFileURL(built).href); if (fixed && !lib.listOldVersionCopies) throw new Error('this build has no clean-up of old copies; use --expect old');
  say(`version ${status[N].version}, commit ${status[N].commit ?? '-'}; expect ${expect}; node${N} (${nodes[N].config.nodeRole}, ${nodes[N].config.store.backend})`);
  await publishAll(); await lookedOnce(); makeRecorder(); await writeCopies(); await before();
  const was = await snapshot(); if (ending) return;
  await firstRestart(was); if (ending || !fixed) return;
  await secondRestart();
}
running = main(); running.then(() => once(), once);
