// union-live.mjs --devnet <.devnet> [--nodes 3,1,5] [--expect fixed|old]   Local devnet only (#4480, #4468): do questions with a UNION, an alternative
// path, a step that may be left out, a repeated group and arithmetic on counts read every graph of the scope, on every route of the query API?
// Node 3 runs Blazegraph, node 1 the managed Oxigraph server, node 5 an Oxigraph over sparql-http. Each makes one public graph of its own with four
// assets of made-up data: 1 and 2 are published, 3 and 4 stay shared. The right answers are worked out here from the plain rows of the same route.
// --expect fixed (default): PASS when every answer is right. --expect old (10.2.5): PASS when the plain UNION without a view misses assets on every node.
// Counts and short values of the made-up data only are printed. About 2 minutes, at most 8.
import { readFileSync } from 'node:fs'; import { join } from 'node:path';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
const dir = arg('devnet'), expect = arg('expect', 'fixed'), NODES = arg('nodes', '3,1,5').split(',').map(Number);
const T0 = Date.now(), LIMIT = 8 * 60_000, run = T0.toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), secs = () => `${((Date.now() - T0) / 1000).toFixed(0).padStart(4)} s`;
const tokens = new Set();
const say = (text) => { let t = String(text); for (const k of tokens) t = t.split(k).join('<token>'); console.log(`${secs()}  ${t}`); };
const end = (pass, why) => { say(`RESULT ${pass ? 'PASS' : 'FAIL'}  ${why}`); process.exit(pass ? 0 : 1); };
process.on('uncaughtException', (e) => end(false, `stopped: ${e?.message ?? e}`));
process.on('unhandledRejection', (e) => end(false, `stopped: ${e?.message ?? e}`));
setTimeout(() => end(false, `not done after ${LIMIT / 60_000} minutes`), LIMIT).unref();
if (!dir || !['old', 'fixed'].includes(expect)) end(false, 'usage: node union-live.mjs --devnet <.devnet folder> [--nodes 3,1,5] [--expect fixed|old]');

const nodes = Object.fromEntries(NODES.map((n) => {
  const config = JSON.parse(readFileSync(join(dir, `node${n}`, 'config.json'), 'utf8'));
  const token = readFileSync(join(dir, `node${n}`, 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim();
  tokens.add(token);
  return [n, { token, port: config.apiPort ?? 9200 + n, store: config.store?.backend ?? 'default' }];
}));
async function call(n, method, route, body, ms = 60_000) {
  try {
    const res = await fetch(`http://127.0.0.1:${nodes[n].port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${nodes[n].token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw); } catch { /* not JSON */ }
    return { status: res.status, json, raw };
  } catch (e) { return { status: 0, json: {}, raw: String(e.message) }; }
}
const failed = (what, r) => new Error(`${what}: ${r.status} ${r.raw.slice(0, 300)}`);
/** Calls again while the node answers "503, retryable"; anything else is returned as it is. */
async function steady(n, route, body, ms) {
  let r; for (let i = 0; i < 6; i++) { r = await call(n, 'POST', route, body, ms); if (!(r.status === 503 && r.json.retryable)) break; await sleep(3000); }
  return r;
}

// ── Data: four assets, two of them published ────────────────────────────────
const [P, Q, N] = ['urn:union-live:value', 'urn:union-live:kind', 'urn:union-live:next'];
const item = (n, k) => `urn:union-live:${run}:${n}:${k}`;
/** `next` leads inside the asset to its part, and to the first item of the next asset, which is in another graph. */
const quads = (n, k) => [
  { subject: item(n, k), predicate: P, object: `"Value ${k}"` }, { subject: item(n, k), predicate: Q, object: `"Kind ${k % 2}"` },
  { subject: item(n, k), predicate: N, object: `${item(n, k)}:part` }, { subject: `${item(n, k)}:part`, predicate: P, object: `"Part ${k}"` },
  { subject: `${item(n, k)}:part`, predicate: N, object: item(n, k + 1) },
];
const ASSETS = [1, 2, 3, 4], PUBLISHED = [1, 2];
const plain = (v) => String(v ?? '(unbound)').replace(/^"(.*)"(\^\^<?[^>]*>?|@[\w-]+)?$/s, '$1').replace(/^<|>$/g, '');

async function prepare(n) {
  const status = await call(n, 'GET', '/api/status', undefined, 15_000);
  if (status.status !== 200) throw failed('status', status);
  if (!String(status.json.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only: it is on chain ${status.json.chain?.chainId}`);
  say(`node${n}: version ${status.json.version}, commit ${status.json.commit ?? '-'}, store ${nodes[n].store}; expect ${expect}`);
  const id = `union-${n}-${run}`;
  const made = await call(n, 'POST', '/api/context-graph/create', { id, name: id, accessPolicy: 0, publishPolicy: 1, register: true }, 150_000);
  const cg = made.json.created ?? made.json.contextGraphId ?? made.json.id;
  if (made.status < 200 || made.status >= 300 || !cg || made.json.registered === false) throw failed('create graph', made);
  for (const k of ASSETS) {
    const name = `asset-${k}-${run}`, route = (verb) => `/api/knowledge-assets/${encodeURIComponent(name)}/${verb}`;
    let r = await call(n, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name, quads: quads(n, k), alsoShareSwm: true }, 90_000);
    for (let i = 0; i < 20 && (r.status === 207 || (r.status === 503 && r.json.retryable)); i++) { await sleep(2000); r = await call(n, 'POST', route('swm/share'), { contextGraphId: cg }, 90_000); }
    if (r.status < 200 || r.status >= 300 || r.status === 207) throw failed(`share asset ${k}`, r);
    if (!PUBLISHED.includes(k)) continue;
    const pub = await steady(n, route('vm/publish'), { contextGraphId: cg }, 180_000);
    if (pub.status !== 200) throw failed(`publish asset ${k}`, pub);
  }
  // Both published assets must be readable on the published view and both shares on the shared view before the questions start.
  for (let last = 'nothing yet'; ; await sleep(1500)) {
    const [published, shared] = [await placement(n, cg, { view: 'verifiable-memory' }), await placement(n, cg, { view: 'shared-working-memory' })];
    const has = (p, k) => p.graphs?.some((g) => g.some((q) => q.s === item(n, k)));
    if (!published.error && !shared.error && PUBLISHED.every((k) => has(published, k)) && [3, 4].every((k) => has(shared, k))) {
      say(`node${n}: published in ${published.graphs.length} graphs, shared in ${shared.graphs.length}`); return cg;
    }
    last = published.error ?? shared.error ?? 'some assets are not readable yet';
    if (Date.now() - T0 > LIMIT - 180_000) throw new Error(`the assets did not all arrive (${last})`);
  }
}
async function ask(n, cg, sparql, options) {
  const r = await steady(n, '/api/query', { contextGraphId: cg, sparql, ...options }, 20_000);
  if (r.status !== 200 || !Array.isArray(r.json.result?.bindings)) return { error: `HTTP ${r.status} ${String(r.json.code ?? r.json.error ?? r.raw).slice(0, 200)}` };
  return { rows: r.json.result.bindings.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, plain(v)]))) };
}
/** Which of our statements each graph of a route holds. */
async function placement(n, cg, options) {
  const read = await ask(n, cg, `SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } FILTER(STRSTARTS(STR(?p), "urn:union-live:")) }`, options);
  if (read.error) return read;
  const graphs = new Map(); for (const { g, s, p, o } of read.rows) { if (!graphs.has(g)) graphs.set(g, new Map()); graphs.get(g).set(`${s} ${p} ${o}`, { s, p, o }); }
  return { graphs: [...graphs.values()].map((g) => [...g.values()]) };
}

// ── Questions, and their right answers from the placement ───────────────────
const of = (g, ...predicates) => g.filter((q) => predicates.includes(q.p));
/** What a path of one or more steps along these predicates reaches from every subject, inside one graph, each target once per start. */
const reach = (g, ...predicates) => {
  const edges = of(g, ...predicates), out = [];
  for (const start of new Set(edges.map((e) => e.s))) {
    const seen = new Set(), open = [start];
    while (open.length) { const at = open.pop(); for (const e of edges) if (e.s === at && !seen.has(e.o)) { seen.add(e.o); open.push(e.o); } }
    for (const o of seen) out.push({ s: start, o });
  }
  return out;
};
const once = (rows) => [...new Map(rows.map((r) => [JSON.stringify(Object.entries(r).sort()), r])).values()];
const pick = (rows, ...keys) => rows.map((r) => Object.fromEntries(keys.map((k) => [k, r[k]])));
const UNION = `{ ?s <${P}> ?o } UNION { ?s <${Q}> ?o }`, REPEATED = `?s (<${N}>|<${P}>)+ ?o`;
const n1 = (value) => [{ n: String(value) }];
// `want(graphs, both)`: graphs is the placement; with both parts together a statement that both hold counts once, so it gets one graph list without copies.
const union = (graphs) => graphs.flatMap((g) => of(g, P, Q)), closure = (graphs) => graphs.flatMap((g) => reach(g, N, P));
const grouped = (graphs) => { const m = new Map(); for (const g of graphs) for (const kind of of(g, Q)) m.set(kind.o, (m.get(kind.o) ?? 0) + of(g, P, Q).filter((q) => q.s === kind.s).length); return [...m].map(([k, n]) => ({ k, n: String(n) })); };
const ordered = (graphs) => pick(union(graphs).sort((a, b) => (a.o < b.o ? -1 : 1)), 'o').slice(0, 3);
const QUESTIONS = [
  ['UNION', `SELECT ?s ?o WHERE { ${UNION} }`, (g) => pick(union(g), 's', 'o')],
  ['UNION in more braces', `SELECT ?s ?o WHERE { { ${UNION} } }`, (g) => pick(union(g), 's', 'o')],
  ['UNION, DISTINCT', `SELECT DISTINCT ?s WHERE { ${UNION} }`, (g) => once(pick(union(g), 's'))],
  // Over both parts, ORDER BY and LIMIT still apply to each part on its own (#4471).
  ['UNION, ORDER BY and LIMIT', `SELECT ?o WHERE { ${UNION} } ORDER BY ?o LIMIT 3`, ordered, { not: ['both'], order: true }],
  ['UNION, COUNT(*)', `SELECT (COUNT(*) AS ?n) WHERE { ${UNION} }`, (g) => n1(union(g).length)],
  ['UNION, COUNT(*) + 1', `SELECT (COUNT(*) + 1 AS ?n) WHERE { ${UNION} }`, (g) => n1(union(g).length + 1)],
  ['UNION, COUNT(*) * 2', `SELECT (COUNT(*) * 2 AS ?n) WHERE { ${UNION} }`, (g) => n1(union(g).length * 2)],
  ['UNION, COUNT(DISTINCT ?s)', `SELECT (COUNT(DISTINCT ?s) AS ?n) WHERE { ${UNION} }`, (g) => n1(once(pick(union(g), 's')).length)],
  ['UNION, GROUP BY', `SELECT ?k (COUNT(*) AS ?n) WHERE { ?s <${Q}> ?k . ${UNION} } GROUP BY ?k`, grouped],
  ['no UNION, COUNT(*) + 1', `SELECT (COUNT(*) + 1 AS ?n) WHERE { ?s <${P}> ?o }`, (g) => n1(g.flatMap((x) => of(x, P)).length + 1)],
  ['alternative path', `SELECT ?s ?o WHERE { ?s <${P}>|<${Q}> ?o }`, (g) => pick(union(g), 's', 'o')],
  ['a step that may be left out', `SELECT ?s ?o WHERE { ?s <${N}>?/<${P}> ?o }`, (g) => pick(g.flatMap((x) => of(x, P).flatMap((p) => [p, ...of(x, N).filter((e) => e.o === p.s).map((e) => ({ s: e.s, o: p.o }))])), 's', 'o')],
  ['a repeated group', `SELECT ?s ?o WHERE { ${REPEATED} }`, (g) => pick(closure(g), 's', 'o')],
  ['a repeated group, COUNT(*)', `SELECT (COUNT(*) AS ?n) WHERE { ${REPEATED} }`, (g) => n1(closure(g).length), { not: ['both'] }],
  ['a nested COUNT(*) of a UNION', `SELECT ?n WHERE { { SELECT (COUNT(*) AS ?n) WHERE { ${UNION} } } }`, (g) => n1(union(g).length), { not: ['both'] }],
  ['a nested COUNT(*) * 2 of a UNION', `SELECT ?n WHERE { { SELECT (COUNT(*) * 2 AS ?n) WHERE { ${UNION} } } }`, (g) => n1(union(g).length * 2), { not: ['both'] }],
  // On shared memory without a view this one still gives a row for each share, except on Oxigraph.
  ['a nested COUNT(*) of a repeated group', `SELECT ?n WHERE { { SELECT (COUNT(*) AS ?n) WHERE { ${REPEATED} } } }`, (g) => n1(closure(g).length), { not: ['both', 'suffix'] }],
];
const ROUTES = [
  { id: 'plain', name: 'no view', options: {} },
  { id: 'published', name: 'published view', options: { view: 'verifiable-memory' } },
  { id: 'shared', name: 'shared view', options: { view: 'shared-working-memory' } },
  { id: 'suffix', name: 'shared, no view', options: { graphSuffix: '_shared_memory' }, placed: { view: 'shared-working-memory' } },
  { id: 'both', name: 'no view + shared', options: { includeSharedMemory: true } },
];
const key = (rows, order) => { const list = rows.map((r) => JSON.stringify(Object.entries(r).sort())); return (order ? list : list.sort()).join('\n'); };
const brief = (rows) => (rows.length === 1 && rows[0].n !== undefined ? `count ${rows[0].n}` : `${rows.length} rows`);

async function questions(n, cg) {
  const tally = { right: 0, wrong: [], refused: [] };
  for (const route of ROUTES) {
    const where = `node${n} | ${route.name}`, placed = await placement(n, cg, route.placed ?? route.options);
    if (placed.error || !placed.graphs.length) { say(`${where}: no plain rows (${placed.error ?? 'none'})`); tally.refused.push(`${route.name}, plain rows`); continue; }
    // Both parts together are one set of statements: a statement that two graphs hold is taken once.
    let graphs = placed.graphs;
    if (route.id === 'both') { const seen = new Set(); graphs = graphs.map((g) => g.filter((q) => !seen.has(`${q.s} ${q.p} ${q.o}`) && seen.add(`${q.s} ${q.p} ${q.o}`))); }
    let right = 0;
    for (const [name, sparql, want, { not = [], order = false } = {}] of QUESTIONS) {
      if (not.includes(route.id)) continue;
      const expected = want(graphs), got = await ask(n, cg, sparql, route.options);
      if (got.error) { tally.refused.push(`${route.name}, ${name}`); say(`${where} | ${name}: REFUSED ${got.error}`); continue; }
      if (key(got.rows, order) === key(expected, order)) { right++; tally.right++; continue; }
      tally.wrong.push(`${route.name}, ${name}`); say(`${where} | ${name}: WRONG ${brief(got.rows)}, expected ${brief(expected)}`);
    }
    for (const [name, pattern, answer] of [['ASK with a match', UNION, 'true'], ['ASK without a match', `{ ?s <${P}:none> ?o } UNION { ?s <${Q}:none> ?o }`, 'false']]) {
      const got = await ask(n, cg, `ASK { ${pattern} }`, route.options), value = String(Object.values(got.rows?.[0] ?? {})[0] ?? got.error);
      if (value === answer) { right++; tally.right++; } else { tally.wrong.push(`${route.name}, ${name}`); say(`${where} | ${name}: WRONG ${value.slice(0, 160)}`); }
    }
    say(`${where}: ${right} right, in ${graphs.length} graphs with ${graphs.flat().length} statements`);
  }
  await bounded(n, cg, tally);
  return tally;
}
/** The bounded route: a complete result over all graphs, the same in pages, and one row over the limit. */
async function bounded(n, cg, tally) {
  const info = await call(n, 'GET', '/api/query/bounded'), placed = await placement(n, cg, {});
  if (info.status !== 200 || placed.error) { tally.refused.push('bounded route'); say(`node${n} | bounded: REFUSED ${info.status} ${placed.error ?? ''}`); return; }
  const all = pick(union(placed.graphs), 's', 'o'), base = { version: info.json.version, contextGraphId: cg, timeoutMs: 2000 };
  const rows = (r) => (r.json.result?.bindings ?? []).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, plain(v)])));
  const complete = await steady(n, '/api/query/bounded', { ...base, sparql: `SELECT ?s ?o WHERE { ${UNION} }`, maxRows: 100 }, 20_000);
  const over = await steady(n, '/api/query/bounded', { ...base, sparql: `SELECT ?s ?o WHERE { ${UNION} }`, maxRows: all.length - 1 }, 20_000);
  const pages = []; for (let offset = 0, more = true; more && pages.length < 200;) {
    const page = await steady(n, '/api/query/bounded', { ...base, sparql: `SELECT ?s ?o WHERE { ${UNION} } ORDER BY ?o ?s`, mode: 'page', maxRows: 3, offset }, 20_000);
    if (page.status !== 200) { pages.push({ s: `HTTP ${page.status}` }); break; }
    pages.push(...rows(page)); more = page.json.hasMore; offset = page.json.nextOffset;
  }
  const checks = [
    ['a complete result', complete.status === 200 && complete.json.resultComplete === true && key(rows(complete)) === key(all), `HTTP ${complete.status}, ${rows(complete).length} of ${all.length} rows`],
    ['one row over the limit', over.status === 422, `HTTP ${over.status}`], ['pages', key(pages) === key(all), `${pages.length} of ${all.length} rows`],
  ];
  for (const [name, ok, detail] of checks) { if (ok) tally.right++; else { tally.wrong.push(`bounded, ${name}`); say(`node${n} | bounded | ${name}: WRONG ${detail}`); } }
  say(`node${n} | bounded: ${checks.filter((c) => c[1]).length} of 3 right`);
}

const results = await Promise.all(NODES.map(async (n) => {
  try { const cg = await prepare(n); return { n, tally: await questions(n, cg) }; } catch (e) { say(`PROBLEM  node${n}: ${e.message}`); return { n, problem: e.message }; }
}));
const text = results.map((r) => `node${r.n} (${nodes[r.n].store}) ${r.problem ? 'not asked' : `${r.tally.right} right, ${r.tally.wrong.length} wrong, ${r.tally.refused.length} refused`}`).join('; ');
const asked = results.every((r) => r.tally);
end(asked && (expect === 'fixed' ? results.every((r) => !r.tally.wrong.length && !r.tally.refused.length) : results.every((r) => r.tally.wrong.includes('no view, UNION'))),
  `expect ${expect}; ${text}${results.some((r) => r.tally?.wrong.length) ? `; wrong: ${[...new Set(results.flatMap((r) => r.tally?.wrong ?? []))].join(' / ')}` : ''}`);
