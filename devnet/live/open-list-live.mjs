// open-list-live.mjs --devnet <.devnet> --tree <built tree> [--part 1|2] [--assets 40000] [--special 300]   Local devnet only (#4522): `dkg ka list-open-private`.
// open-list-live.mjs --tree <built tree> --try 200                                                            Part 1 alone, small, on an in-memory store.
//   1  A namespace of its own on the devnet's Blazegraph and an Oxigraph server of its own get the same made-up assets: many with a public policy and no
//      private part, some that belong in the list in every way the query knows, and as many that nearly do. The list has to be the right one on both, in
//      pages of 200 and of 1,000, with no asset twice and no page over 20 s (the store's own limit is 30 s).
//   2  Node 3 (Blazegraph) and node 5 (Oxigraph over HTTP) each make assets with a private part: published with policy "public" and "ownerOnly", and shared
//      with "public" and without a policy (mining is paused meanwhile, so that they stay shares). The command has exactly the assets that node 1 gets from
//      them. An agent's token is refused. After two updates over HTTP, without and with the private part, the asset is not in the list any more.
// The HTTP API takes a private part and its policy in an EPCIS capture, so the assets of part 2 are captures. Needs DEVNET_ENABLE_PUBLISHER=1.
// One "RESULT ok" or "WRONG" line per check. Made-up data, counts and short messages only are printed. At most 9.5 minutes; exit 0 only when all is right.
import { execFile, spawn } from 'node:child_process'; import { accessSync, constants, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net'; import { tmpdir } from 'node:os'; import { join, resolve } from 'node:path'; import { pathToFileURL } from 'node:url';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
const TRY = Number(arg('try', 0)), dir = arg('devnet') && resolve(arg('devnet')), tree = arg('tree') && resolve(arg('tree')), PART = arg('part');
const ASSETS = TRY || Number(arg('assets', 40_000)), SPECIAL = Number(arg('special', TRY ? 60 : 300));
const T0 = Date.now(), LIMIT = 9.5 * 60_000, PAGE_LIMIT = 20_000, run = T0.toString(36), CHAIN = 'http://127.0.0.1:8545', BLAZEGRAPH = 'http://127.0.0.1:19999/bigdata';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), secs = () => `${((Date.now() - T0) / 1000).toFixed(0).padStart(4)} s`, s1 = (ms) => `${(ms / 1000).toFixed(1)} s`;
const secrets = new Set(), undo = []; let bad = 0, ending = false;
const clean = (text) => { let t = String(text); for (const k of secrets) t = t.split(k).join('<secret>'); return t.replace(/\s+/g, ' ').slice(0, 420); };
const say = (text) => console.log(`${secs()}  ${clean(text)}`);
/** One line per check. */
const check = (ok, what, seen = '') => { if (!ok) bad++; say(`${ok ? 'RESULT ok ' : 'WRONG  '}  ${what}${seen === '' ? '' : `: ${seen}`}`); return ok; };
async function end(why) {
  if (ending) return; ending = true; if (why) { bad++; say(`WRONG    ${why}`); }
  setTimeout(() => { say('RESULT FAIL  the clean-up took over 30 s'); process.exit(1); }, 30_000).unref();
  for (const step of undo.reverse()) await Promise.resolve().then(step).catch((e) => { bad++; say(`WRONG    clean-up: ${e.message}`); });
  say(`RESULT ${bad ? 'FAIL' : 'PASS'}  ${bad ? `${bad} thing(s) wrong` : 'every check is right'}`); process.exit(bad ? 1 : 0);
}
process.on('uncaughtException', (e) => end(`stopped: ${e?.message ?? e}`)); process.on('unhandledRejection', (e) => end(`stopped: ${e?.message ?? e}`));
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => end(`stopped by ${signal}`));
setTimeout(() => end(`not done after ${LIMIT / 60_000} minutes`), LIMIT).unref();
if (!tree || !(TRY || dir)) { console.log('usage: node open-list-live.mjs --devnet <.devnet folder> --tree <built tree> | --tree <built tree> --try 200'); process.exit(2); }

const load = (name) => import(pathToFileURL(join(tree, 'packages', name, 'dist/index.js')));
const [core, storage, publisher] = await Promise.all(['core', 'storage', 'publisher'].map(load));
if (!publisher.listPrivateContentOpenToAll) { console.log('RESULT FAIL  this tree does not have the list'); process.exit(1); }

// ── Part 1: made-up assets ──────────────────────────────────────────────────
const DKG = 'http://dkg.io/ontology/', CHAIN_ID = 'evm:31337', PEER = 'peer-of-this-node', GRAPHS = 8;
const iri = (cg) => `did:dkg:context-graph:${cg}`, text = (v) => `"${v}"`, integer = (v) => `"${v}"^^<http://www.w3.org/2001/XMLSchema#integer>`;
const authors = Array.from({ length: 5 }, (_, i) => `0x${String(i + 1).repeat(40)}`);
const root = (n, salt) => Uint8Array.from({ length: 32 }, (_, i) => (i < 4 ? n >>> (8 * i) : salt) & 255);
const hex = (bytes) => `0x${Buffer.from(bytes).toString('hex')}`;
/** Asset `n`: its graph, address and number are spread, so that the kinds are mixed in the order of the list. */
const asset = (n) => { const cg = `open-list-${n % GRAPHS}`; return { n, cg, meta: `${iri(cg)}/_meta`, ual: `did:dkg:${CHAIN_ID}/${authors[(n * 7) % 5]}/${n + 1}`, member: `urn:open-list:item:${n}` }; };
const publicPart = (a, graph, count) => Array.from({ length: count }, (_, i) => ({ subject: a.member, predicate: `urn:open-list:value:${i}`, object: text(`public ${a.n} ${i}`), graph }));
/** A root-scoped asset: its policy is in the metadata, and its private part is found by the member. `whole`: the policy is on the asset it is part of. */
function rootScoped(a, { policy = 'public', withRoot = false, withPart = true, whole = false, count = 1 } = {}) {
  const row = (subject, name, object) => ({ subject, predicate: DKG + name, object, graph: a.meta }), top = a.ual;
  if (whole) a.ual = `${top}/1`;
  return [row(a.ual, 'rootEntity', a.member), row(top, 'contextGraph', iri(a.cg)), row(top, 'accessPolicy', text(policy)), row(top, 'publisherPeerId', text(PEER)),
    row(top, 'publicTripleCount', integer(count)), row(top, 'merkleRoot', text(hex(root(a.n, 1)))), ...(whole ? [row(a.ual, 'partOf', top)] : []),
    ...(policy === 'allowList' ? [row(top, 'allowedPeer', text('another-peer'))] : []), ...publicPart(a, iri(a.cg), count),
    ...(withRoot ? [row(a.ual, 'privateMerkleRoot', text(hex(root(a.n, 2)))), row(a.ual, 'privateTripleCount', integer(1))] : []),
    ...(withPart ? [{ subject: a.member, predicate: 'urn:open-list:private', object: text(`private ${a.n}`), graph: `${iri(a.cg)}/_private` }] : [])];
}
/** The metadata of an asset of the present kind, `version` 1 or later. The metadata calls each of them public. */
function present(a, { privatePart = true, version = 1, count = 1, salt = 1 } = {}) {
  const scope = core.createGraphKnowledgeAssetScope(a.ual, version), assertionGraph = core.knowledgeAssetLayerGraphUri(a.cg, core.MemoryLayer.VerifiableMemory, scope);
  return [...publisher.generateGraphKnowledgeAssetMetadata({
    ual: a.ual, contextGraphId: a.cg, merkleRoot: root(a.n, salt), publisherPeerId: PEER, accessPolicy: 'public', timestamp: new Date(0), assertionVersion: version,
    publicTripleCount: count, privateTripleCount: privatePart ? 1 : 0, ...(privatePart ? { privateMerkleRoot: root(a.n, 2) } : {}), assertionGraph,
  }, { status: 'tentative' }), ...publicPart(a, assertionGraph, count)];
}
/** Fills one store and returns what belongs in the list. `add` takes any number of rows, `store` is the node's own access to the store. */
async function fill(store, add) {
  const graphManager = new storage.GraphManager(store), privateStore = new storage.PrivateContentStore(store, graphManager), given = [], nearly = [];
  const privateGraph = (a, version = 1) => privateStore.knowledgeAssetPrivateGraphUri(a.cg, core.createGraphKnowledgeAssetScope(a.ual, version));
  const hold = (a, version) => [{ subject: a.member, predicate: 'urn:open-list:private', object: text(`private ${a.n}`), graph: privateGraph(a, version) }];
  const record = (a, policy, version) => [['accessPolicy', policy], ['publisherPeerId', PEER], ...(policy === 'allowList' ? [['allowedPeer', 'another-peer']] : [])]
    .map(([name, value]) => ({ subject: privateGraph(a, version), predicate: DKG + name, object: text(value), graph: storage.LOCAL_TRUSTED_KA_CONTROLS_GRAPH }));
  const earlier = (a, metadata) => publisher.replaceLocallyTrustedKnowledgeAssetControls(store, a.ual, metadata.filter((q) => q.graph === a.meta));
  /** A share of the present kind, not published. */
  const shared = async (a, policy) => {
    const common = { store, graphManager, contextGraphId: a.cg, kaUal: a.ual, assertionVersion: 1, shareOperationId: `open-list-${a.n}` };
    await publisher.storeKnowledgeAssetOperationPublicQuads({ ...common, quads: publicPart(a, '', 1), privateMerkleRoot: root(a.n, 2), privateTripleCount: 1, publisherPeerId: PEER, accessPolicy: 'public' });
    await publisher.storeKnowledgeAssetWorkspaceHead(common); return [...hold(a), ...record(a, policy)];
  };
  await add(Array.from({ length: GRAPHS }, (_, k) => ({ subject: iri(`open-list-${k}`), predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: 'https://dkg.network/ontology#ContextGraph', graph: `${iri(`open-list-${k}`)}/_meta` })));
  for (let n = 0; n < ASSETS; n++) { const a = asset(n); await add(n % 2 ? present(a, { privatePart: false, count: 10 }) : rootScoped(a, { withPart: false, whole: n % 8 === 0, count: 10 })); }
  const belongs = [
    ['a record of this node', (a) => [...present(a), ...hold(a), ...record(a, 'public')]],
    ['a setting of an earlier release', async (a) => { const rows = present(a); await earlier(a, rows); return [...rows, ...hold(a)]; }],
    ['a share', (a) => shared(a, 'public')],
    ['root-scoped, with a private root', (a) => rootScoped(a, { withRoot: true })],
    ['root-scoped, without one', (a) => rootScoped(a)],
    ['part of an asset, with a private root', (a) => rootScoped(a, { whole: true, withRoot: true })],
    ['part of an asset, without one', (a) => rootScoped(a, { whole: true })],
  ];
  const almost = [
    ['public in the metadata only', (a) => [...present(a), ...hold(a)]],
    ['recorded for the owner', (a) => [...present(a), ...hold(a), ...record(a, 'ownerOnly')]],
    ['recorded for some', (a) => [...present(a), ...hold(a), ...record(a, 'allowList')]],
    ['a record, but the private part is elsewhere', (a) => [...present(a), ...record(a, 'public')]],
    ['a record of an older version', (a) => [...present(a, { version: 2 }), ...hold(a, 1), ...hold(a, 2), ...record(a, 'public', 1)]],
    ['a setting for another content', async (a) => { await earlier(a, present(a, { salt: 9 })); return [...present(a), ...hold(a)]; }],
    ['a share for the owner', (a) => shared(a, 'ownerOnly')],
    ['root-scoped, no private part here', (a) => rootScoped(a, { withRoot: true, withPart: false })],
    ['root-scoped, for the owner', (a) => rootScoped(a, { policy: 'ownerOnly', withRoot: true })],
    ['root-scoped, for some', (a) => rootScoped(a, { policy: 'allowList' })],
  ];
  let n = ASSETS;
  for (const [kinds, to] of [[belongs, given], [almost, nearly]]) for (let i = 0; i < SPECIAL; i++) {
    const [kind, rows] = kinds[i % kinds.length], a = asset(n++); await add(await rows(a)); to.push([a.ual, kind]);
  }
  await add(null);
  return { given: new Map(given), nearly: new Map(nearly) };
}
const nquad = (q) => `${storage.quadToNQuad(q)}\n`;
/** Rows in lots of 20,000, as N-Quads straight into the store. */
function loader(url, type) {
  let lot = [], total = 0;
  const send = async () => {
    const body = lot.join(''); total += lot.length; lot = [];
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': type }, body, signal: AbortSignal.timeout(120_000) }), answer = await r.text();
    if (!r.ok) throw new Error(`loading rows: ${r.status} ${answer.slice(0, 200)}`);
  };
  return { add: async (rows) => { if (rows) for (const q of rows) lot.push(nquad(q)); if (lot.length >= 20_000 || (!rows && lot.length)) await send(); }, total: () => total };
}
async function blazegraph() {
  const namespace = `open-list-${run}`, { renderBlazegraphNamespaceXml } = (await import(pathToFileURL(join(tree, 'packages/cli/blazegraph-image-metadata.cjs')))).default;
  const r = await fetch(`${BLAZEGRAPH}/namespace`, { method: 'POST', headers: { 'content-type': 'application/xml' }, body: renderBlazegraphNamespaceXml(namespace), signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`Blazegraph did not make the namespace: ${r.status} ${(await r.text()).slice(0, 200)}`);
  const drop = async () => { const d = await fetch(`${BLAZEGRAPH}/namespace/${namespace}`, { method: 'DELETE', signal: AbortSignal.timeout(25_000) }); if (!d.ok && d.status !== 404) throw new Error(`the namespace was not removed: ${d.status}`); };
  undo.push(drop);
  const url = `${BLAZEGRAPH}/namespace/${namespace}/sparql`; return { store: new storage.BlazegraphStore(url), rows: loader(url, 'text/x-nquads'), drop };
}
async function oxigraph() {
  let binary; for (const n of [1, 2, 5, 6, 3, 4]) { const at = join(dir, `node${n}`, 'oxigraph'); let files = []; try { files = readdirSync(at); } catch { /* none here */ }
    binary ??= files.filter((f) => /^oxigraph-v/.test(f)).map((f) => join(at, f)).find((f) => { try { accessSync(f, constants.X_OK); return true; } catch { return false; } }); }
  if (!binary) throw new Error('no Oxigraph program in the folders of the devnet');
  const port = await new Promise((r, no) => { const s = createServer().on('error', no); s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => r(p)); }); });
  const at = mkdtempSync(join(tmpdir(), 'open-list-')), url = `http://127.0.0.1:${port}`; undo.push(() => rmSync(at, { recursive: true, force: true }));
  const child = spawn(binary, ['serve', '--location', join(at, 'store'), '--bind', `127.0.0.1:${port}`], { stdio: 'ignore' }), gone = new Promise((r) => { child.on('exit', r); child.on('error', r); });
  const stop = async () => { child.kill('SIGTERM'); await Promise.race([gone, sleep(8_000).then(() => child.kill('SIGKILL'))]); };
  undo.push(stop);
  for (let i = 0; ; i++) { if (await fetch(`${url}/query?query=${encodeURIComponent('ASK {}')}`, { signal: AbortSignal.timeout(2_000) }).then((r) => r.ok, () => false)) break; if (i > 60) throw new Error('the Oxigraph server did not start'); await sleep(500); }
  return { store: new storage.SparqlHttpStore({ queryEndpoint: `${url}/query`, updateEndpoint: `${url}/update` }), rows: loader(`${url}/store`, 'application/n-quads'), drop: stop };
}
/** The whole list, page by page, with the time of every page. */
async function pages(store, pageSize) {
  const assets = [], unchecked = [], times = []; let cursor;
  do {
    const from = Date.now(), page = await publisher.listPrivateContentOpenToAll({ store, eventBus: new core.TypedEventBus(), chainId: CHAIN_ID, pageSize, ...(cursor === undefined ? {} : { cursor }) });
    times.push(Date.now() - from); assets.push(...page.assets); unchecked.push(...page.unchecked);
    if (page.nextCursor !== undefined && cursor !== undefined && !(page.nextCursor > cursor)) throw new Error('a page starts where the page before it did'); cursor = page.nextCursor;
  } while (cursor !== undefined);
  return { assets, unchecked, times };
}
async function measure(name, { store }, { given, nearly }) {
  const answers = [];
  for (const pageSize of [200, 1_000]) {
    const what = `${name}, pages of ${pageSize}`; let list;
    try { list = await pages(store, pageSize); } catch (e) { check(false, what, e.message); continue; }
    const uals = list.assets.map((a) => a.ual), has = new Set(uals), missing = [...given].filter(([ual]) => !has.has(ual)), extra = uals.filter((ual) => !given.has(ual));
    const kinds = (kind) => [...new Set(kind)].join('; ');
    check(!missing.length && !extra.length && !list.unchecked.length, `${what}: the right assets`, `${has.size} of ${given.size}, missing ${missing.length}${missing.length ? ` (${kinds(missing.map(([, k]) => k))})` : ''}, too many ${extra.length}${extra.length ? ` (${kinds(extra.map((u) => nearly.get(u) ?? 'no private part'))})` : ''}, not checked ${list.unchecked.length}${list.unchecked.length ? ` (${list.unchecked[0].reason})` : ''}`);
    check(uals.length === has.size, `${what}: no asset twice`, `${uals.length - has.size} twice`);
    const slowest = Math.max(...list.times); check(slowest <= PAGE_LIMIT, `${what}: time per page`, `${list.times.map(s1).join(', ')}; at most ${s1(PAGE_LIMIT)}`);
    answers.push(JSON.stringify(list.assets));
  }
  return answers;
}
async function part1() {
  const names = TRY ? ['in-memory Oxigraph'] : ['Blazegraph', 'Oxigraph server'], stores = [];
  if (TRY) { const store = new storage.OxigraphStore(); let total = 0; stores.push({ store, rows: { add: async (rows) => { if (rows) { total += rows.length; await store.insert(rows); } }, total: () => total }, drop: () => store.close() }); }
  else stores.push(await blazegraph(), await oxigraph());
  const filled = await Promise.all(stores.map(async (s, i) => { const from = Date.now(), wanted = await fill(s.store, s.rows.add); say(`${names[i]}: ${s.rows.total()} rows loaded in ${s1(Date.now() - from)}: ${ASSETS} public assets, ${wanted.given.size} for the list, ${wanted.nearly.size} that nearly are`); return wanted; }));
  const answers = []; for (const [i, s] of stores.entries()) answers.push(...await measure(names[i], s, filled[i]));
  if (!TRY) check(answers.length === 4 && new Set(answers).size === 1, 'the same list on both stores and in both page sizes', `${answers.length} lists, ${new Set(answers).size} different`);
  // They must not slow the devnet down in part 2. Removing them again at the end does no harm.
  for (const s of stores) await s.drop();
}

// ── Part 2: two nodes of the devnet ─────────────────────────────────────────
const READER = 1, OWNERS = [3, 5], nodes = {};
async function call(n, method, route, body, ms = 60_000, token = nodes[n].token) {
  try {
    const res = await fetch(`http://127.0.0.1:${nodes[n].port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw) ?? {}; } catch { /* not JSON */ } return { status: res.status, json, raw };
  } catch (e) { return { status: 0, json: {}, raw: e.message }; }
}
const failed = (what, r) => new Error(`${what}: ${r.status} ${r.raw.slice(0, 250)}`);
async function rpc(method, params = []) {
  const res = await fetch(CHAIN, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
  const answer = await res.json(); if (answer.error) throw new Error(`${method}: ${answer.error.message}`); return answer.result;
}
let paused = false;
const pause = async () => { paused = true; await rpc('evm_setIntervalMining', [0]); await rpc('evm_setAutomine', [false]); };
const resume = async () => { if (!paused) return; await rpc('evm_setAutomine', [true]); await rpc('evm_setIntervalMining', [Number(process.env.HARDHAT_BLOCK_INTERVAL_MS || 1000)]); await rpc('evm_mine'); paused = false; };
const program = (file, args, env = {}) => new Promise((done) => {
  const { DKG_AUTH_TOKEN: _t, DKG_API_PORT: _p, ...rest } = process.env;
  // Never the error's own message: it repeats the arguments, and one of them can be a key.
  execFile(process.execPath, [join(tree, file), ...args], { env: { ...rest, REPO_ROOT: tree, ...env }, timeout: 90_000, maxBuffer: 16 * 1024 * 1024 }, (error, out, err) => { let json; try { json = JSON.parse(out); } catch { /* not JSON */ } done({ code: error ? error.code ?? 1 : 0, json, err: err.trim().split('\n').at(-1) }); });
});
async function open() {
  for (const n of [READER, ...OWNERS]) {
    const home = join(dir, `node${n}`), config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')), token = readFileSync(join(home, 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim();
    secrets.add(token); nodes[n] = { home, token, port: config.apiPort ?? 9200 + n, store: config.store?.backend ?? 'default' };
    const status = await call(n, 'GET', '/api/status', undefined, 15_000); if (status.status !== 200) throw failed(`node${n} status`, status);
    if (!String(status.json.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only: node${n} is on another chain`);
    nodes[n].peer = status.json.peerId; if (!nodes[n].peer) throw new Error(`node${n} does not say its peer id`); say(`node${n}: version ${status.json.version}, commit ${status.json.commit ?? '-'}, store ${nodes[n].store}`);
  }
}
const capture = (id) => ({
  '@context': { '@vocab': 'https://gs1.github.io/EPCIS/', eventID: '@id', type: 'https://example.org/type' }, type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-01-01T08:00:00Z',
  epcisBody: { eventList: [{ type: 'ObjectEvent', eventID: id, eventTime: '2026-01-01T08:00:00Z', eventTimeZoneOffset: '+00:00', action: 'OBSERVE', epcList: [] }] },
});
/** An asset with a public and a private part. Without `policy` nobody names one. */
async function make(n, label, policy) {
  const id = `urn:open-list:${run}:${n}:${label.replace(/\W/g, '-')}`, body = { contextGraphId: nodes[n].cg, epcisDocument: { public: capture(`${id}:public`), private: capture(`${id}:private`) }, ...(policy ? { publishOptions: { accessPolicy: policy } } : {}) };
  const r = await call(n, 'POST', '/api/epcis/capture', body, 120_000); if (r.status !== 202 || !r.json.captureID) throw failed(`node${n}, ${label}`, r);
  const a = { label, job: r.json.captureID }; a.ual = (await job(n, a)).request?.knowledgeAssetVmPublish?.kaUal; if (!a.ual) throw new Error(`node${n}, ${label}: the job does not name its asset`);
  nodes[n].made.push(a); return a;
}
async function job(n, a) { const r = await call(n, 'GET', `/api/publisher/job?id=${encodeURIComponent(a.job)}`, undefined, 20_000); if (r.status !== 200 || !r.json.job) throw failed(`node${n}, job of ${a.label}`, r); return r.json.job; }
async function published(n, assets, ms = 120_000) {
  for (const last = Date.now() + ms; ; await sleep(1_000)) {
    const jobs = await Promise.all(assets.map((a) => job(n, a))); if (jobs.every((j) => j.status === 'finalized')) return;
    if (Date.now() > last) throw new Error(`node${n}: not published after ${ms / 1000} s: ${jobs.map((j, i) => `${assets[i].label} ${j.status}${j.failure ? ` (${j.failure.code ?? ''} ${j.failure.message ?? ''})` : ''}`).join(', ')}`);
  }
}
/** What node 1 gets when it asks the owner for the private part. */
async function ask(n, ual) {
  let r; for (let i = 0; i < 6; i++) { r = await call(READER, 'POST', '/api/access/request', { publisherPeerId: nodes[n].peer, kaUal: ual }, 60_000); if (![0, 429, 503, 504].includes(r.status)) break; await sleep(2_000); }
  if (r.status === 200 && r.json.granted === true && r.json.quads?.length > 0) return true; if (r.status === 403 && r.json.code === 'ACCESS_DENIED') return false; throw failed(`node${READER} asks node${n}`, r);
}
/** The command's list against what node 1 gets: of every asset made here and of every other one in the list. */
async function compare(n, when, open) {
  const r = await program('packages/cli/dist/cli.js', ['ka', 'list-open-private', '--json'], { DKG_HOME: nodes[n].home });
  if (!Array.isArray(r.json?.assets)) { check(false, `node${n}, ${when}: the command`, `exit ${r.code}, ${r.err || 'no list'}`); return []; }
  const listed = new Map(r.json.assets.map((a) => [a.ual, a])), label = (ual) => nodes[n].made.find((a) => a.ual === ual)?.label ?? 'another asset', given = [];
  for (const ual of new Set([...nodes[n].made.map((a) => a.ual), ...listed.keys()])) if (await ask(n, ual)) given.push(ual);
  const names = (uals) => [...uals].map(label).sort().join(', ') || 'none';
  check(r.code === 0 && !r.json.unchecked?.length && listed.size === r.json.assets.length && given.length === listed.size && given.every((ual) => listed.has(ual)), `node${n}, ${when}: the list has what another node gets`, `in the list ${names(listed.keys())}; node${READER} gets ${names(given)}; exit ${r.code}`);
  const wanted = open.map((a) => a.ual); check(given.length === wanted.length && wanted.every((ual) => given.includes(ual)), `node${n}, ${when}: node${READER} gets what the policies say`, `${names(given)}; wanted ${names(wanted)}`);
  return listed;
}
/** The owner's key for the update. The devnet's wallets are made up for this run; no key is printed. */
async function ownerKey(kaId) {
  const owner = (await program('scripts/devnet-chain-call.mjs', ['DKGKnowledgeAssets', 'ownerOf', '--json', JSON.stringify([kaId])])).json?.result; if (!owner) throw new Error('the chain does not name the owner of the asset');
  for (const n of [...OWNERS, 1, 2, 4, 6]) for (const file of ['wallets.json', 'publisher-wallets.json']) {
    let list; try { const w = JSON.parse(readFileSync(join(dir, `node${n}`, file), 'utf8')); list = Array.isArray(w) ? w : [...(w.wallets ?? []), ...(w.adminWallet ? [w.adminWallet] : [])]; } catch { continue; }
    for (const w of list) if (w.privateKey) secrets.add(w.privateKey); const own = list.find((w) => w.address?.toLowerCase() === String(owner).toLowerCase()); if (own?.privateKey) return own.privateKey;
  }
  throw new Error('the owner of the asset is not one of the devnet\'s wallets');
}
async function update(n, a, kaId, version, privatePart) {
  const quads = (part) => [{ subject: `urn:open-list:${run}:${n}:update`, predicate: `urn:open-list:${part}`, object: text(`${part} ${version}`), graph: '' }], what = `node${n}, update ${version} ${privatePart ? 'with' : 'without'} the private part`;
  const seal = await program('scripts/devnet-update-seal.mjs', ['--key', await ownerKey(kaId), '--ka-id', kaId, '--quads-json', JSON.stringify(quads('public')), ...(privatePart ? ['--private-quads-json', JSON.stringify(quads('private'))] : [])]);
  if (!seal.json?.ok) throw new Error(`${what}: no signature: ${seal.json?.error ?? seal.err}`);
  const r = await call(n, 'POST', '/api/update', { kaId, contextGraphId: nodes[n].cg, quads: quads('public'), ...(privatePart ? { privateQuads: quads('private') } : {}), precomputedUpdateAttestation: seal.json.precomputedUpdateAttestation }, 180_000);
  if (!check(r.status === 200 && r.json.status === 'confirmed', what, `${r.status} ${r.json.status ?? r.raw.slice(0, 200)}`)) throw new Error(`${what}: not confirmed`);
}
async function part2() {
  await open(); check(nodes[3].store === 'blazegraph', 'node3 runs on Blazegraph', nodes[3].store); check(/oxigraph|sparql-http/.test(nodes[5].store), 'node5 runs on an Oxigraph server', nodes[5].store);
  const both = (step) => Promise.all(OWNERS.map(step)), named = {};
  await both(async (n) => {
    const id = `open-list-${n}-${run}`, r = await call(n, 'POST', '/api/context-graph/create', { id, name: id, accessPolicy: 0, publishPolicy: 1, register: true }, 150_000); nodes[n].cg = r.json.created ?? r.json.contextGraphId ?? r.json.id; nodes[n].made = [];
    if (r.status < 200 || r.status >= 300 || !nodes[n].cg || r.json.registered === false) throw failed(`node${n}, create graph`, r);
    named[n] = { open: await make(n, 'published public', 'public') }; await make(n, 'published ownerOnly', 'ownerOnly'); await published(n, nodes[n].made);
  });
  for (const n of OWNERS) await compare(n, 'published', [named[n].open]);
  undo.push(resume); await pause(); say('mining paused: what is shared now stays a share');
  await both(async (n) => { named[n].shared = await make(n, 'shared public', 'public'); await make(n, 'shared without a policy'); });
  for (const n of OWNERS) { const listed = await compare(n, 'with shares', [named[n].open, named[n].shared]); const state = listed.get?.(named[n].shared.ual)?.state; check(state === 'shared', `node${n}: the share is listed as one`, state ?? 'not listed'); }
  await resume(); say('mining on again');
  await both((n) => published(n, nodes[n].made)); for (const n of OWNERS) await compare(n, 'shares published', [named[n].open, named[n].shared]);
  for (const n of OWNERS) {
    const r = await call(n, 'POST', '/api/agent/register', { name: `open-list-${run}`, framework: 'open-list-live' }), token = r.json.authToken; if (r.json.privateKey) secrets.add(r.json.privateKey); if (!token) throw new Error(`node${n}: no token for an agent: ${r.status}`);
    secrets.add(token); const refused = await call(n, 'GET', '/api/access/open-private', undefined, 30_000, token), own = await call(n, 'GET', '/api/access/open-private', undefined, 60_000);
    check(refused.status === 403 && own.status === 200, `node${n}: an agent's token is refused`, `agent ${refused.status}, node ${own.status}`);
  }
  await both(async (n) => {
    const [address, number] = named[n].open.ual.split('/').slice(-2), kaId = String((BigInt(address) << 96n) | BigInt(number));
    await update(n, named[n].open, kaId, 2, false); await update(n, named[n].open, kaId, 3, true);
  });
  for (const n of OWNERS) await compare(n, 'after the two updates', [named[n].shared]);
}

for (const [name, part] of [['1', part1], ...(TRY ? [] : [['2', part2]])]) {
  if (PART && PART !== name) continue; say(`part ${name}`); try { await part(); } catch (e) { check(false, `part ${name} stopped`, e.message); }
}
await end();
