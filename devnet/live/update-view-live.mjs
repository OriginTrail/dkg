// update-view-live.mjs --devnet <.devnet> --expect old|fixed   Local devnet only (#4425): after an update, does the node that published
// a Knowledge Asset still answer the verifiable-memory view with the old value next to the new one?
// Needs a running six-node devnet. Node 1 (Core, Oxigraph server) makes one public graph with open publishing; node 5 (Edge), node 3 (Core,
// Blazegraph) and node 1 each publish an asset that is then updated, and one that stays. Node 6 (Edge) only receives. Nothing is restarted.
// --expect old (10.2.5): passes when a publishing node shows both values on the view while its default query shows the new one only.
// --expect fixed: passes when neither a publishing node nor node 6 shows the old value in any of the three queries.
// Proofs (one per Core after the updates) are printed and counted on the last line; they do not decide PASS or FAIL.
import { existsSync, readFileSync } from 'node:fs'; import { join } from 'node:path';

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
const dir = arg('devnet'), expect = arg('expect');
const ALL = [1, 2, 3, 4, 5, 6], OWNER = 1, PUBLISHERS = [5, 3, 1], RECEIVER = 6;
const NAME = 'http://schema.org/name', NOTE = 'http://schema.org/description', OLD = 'Old name', NEW = 'New name', KEPT = 'Kept name';
const T0 = Date.now(), LIMIT = 11.5 * 60_000, run = T0.toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), secs = () => `${((Date.now() - T0) / 1000).toFixed(0).padStart(4)} s`;
const tokens = new Set();
const say = (text) => { let t = String(text); for (const k of tokens) t = t.split(k).join('<token>'); console.log(`${secs()}  ${t}`); };
const end = (pass, why) => { say(`RESULT ${pass ? 'PASS' : 'FAIL'}  ${why}`); process.exit(pass ? 0 : 1); };
process.on('uncaughtException', (e) => end(false, `stopped: ${e?.message ?? e}`));
process.on('unhandledRejection', (e) => end(false, `stopped: ${e?.message ?? e}`));
setTimeout(() => end(false, `not done after ${LIMIT / 60_000} minutes`), LIMIT);
if (!dir || !['old', 'fixed'].includes(expect)) end(false, 'usage: node update-view-live.mjs --devnet <.devnet folder> --expect old|fixed');

const home = (n) => join(dir, `node${n}`);
const nodes = Object.fromEntries(ALL.map((n) => {
  const config = JSON.parse(readFileSync(join(home(n), 'config.json'), 'utf8'));
  const token = readFileSync(join(home(n), 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim();
  tokens.add(token);
  return [n, { token, port: config.apiPort ?? 9200 + n, role: config.nodeRole, store: config.store?.backend ?? 'default' }];
}));

async function call(n, method, route, body, ms = 60_000) {
  try {
    const res = await fetch(`http://127.0.0.1:${nodes[n].port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${nodes[n].token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw); } catch { json = { text: raw }; }
    return { status: res.status, json, raw };
  } catch (e) { return { status: 0, json: {}, raw: String(e.message) }; }
}
const failed = (what, r) => new Error(`${what}: ${r.status} ${r.raw.slice(0, 300)}`);
/** Calls again while the node answers "503, retryable"; anything else is returned as it is. */
async function steady(n, route, body, ms) {
  let r; for (let i = 0; i < 6; i++) { r = await call(n, 'POST', route, body, ms); if (!(r.status === 503 && r.json.retryable)) break; await sleep(3000); }
  return r;
}

// ── Devnet and graph ────────────────────────────────────────────────────────
const statuses = {};
for (const n of ALL) {
  const r = await call(n, 'GET', '/api/status', undefined, 15_000);
  if (r.status !== 200) throw failed(`node${n} status`, r);
  if (!String(r.json.chain?.chainId).endsWith(':31337')) end(false, `local devnet only: node${n} is on chain ${r.json.chain?.chainId}`);
  statuses[n] = r.json;
}
say(`version ${statuses[OWNER].version}, commit ${statuses[OWNER].commit ?? '-'}; expect ${expect}; ${ALL.map((n) => `node${n} ${nodes[n].role}/${nodes[n].store}`).join(', ')}`);

const made = await call(OWNER, 'POST', '/api/context-graph/create', { id: `update-view-${run}`, name: `update-view-${run}`, accessPolicy: 0, publishPolicy: 1, register: true }, 150_000);
const cg = made.json.created ?? made.json.contextGraphId ?? made.json.id;
if (made.status >= 300 || made.status < 200 || !cg || made.json.registered === false) throw failed('create graph', made);
say(`graph ${cg}, on chain as ${made.json.onChainId ?? '?'} (public, open publishing)`);
await Promise.all(ALL.filter((n) => n !== OWNER).map(async (n) => {
  let r; for (let i = 0; i < 20; i++) { r = await call(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg }, 60_000); if (r.status < 300 && r.status >= 200) return; if (r.status === 409) return; await sleep(3000); }
  throw failed(`node${n} subscribe`, r);
}));
await Promise.all([...PUBLISHERS, RECEIVER].map(async (n) => {
  const t = Date.now();
  for (;;) {
    const r = await call(n, 'GET', '/api/context-graph/list', undefined, 20_000);
    if ((r.json.contextGraphs ?? []).some((g) => g.id === cg && g.onChainId)) return;
    if (Date.now() - t > 90_000) throw new Error(`node${n} never saw the graph's on-chain id`);
    await sleep(2000);
  }
}));
say('every node subscribes; the publishing nodes and node6 know the on-chain id');

// ── Publish and update ──────────────────────────────────────────────────────
const statements = (subject, name) => [{ subject, predicate: NAME, object: `"${name}"` }, { subject, predicate: NOTE, object: '"Stays the same"' }];
const route = (asset, verb) => `/api/knowledge-assets/${encodeURIComponent(asset)}/${verb}`;

async function shareAndPublish(n, asset, subject, name) {
  const create = () => call(n, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name: asset, quads: statements(subject, name), alsoShareSwm: true }, 90_000);
  // A node knows the on-chain id of a graph it subscribed to before it holds the graph's own description, and takes no write until then.
  const began = Date.now(); let r = await create(), early = 0;
  while (r.status === 400 && r.json.code === 'CONTEXT_GRAPH_NOT_FOUND' && Date.now() - began < 120_000) { early++; await sleep(2000); r = await create(); }
  if (early) say(`node${n}: writes refused with CONTEXT_GRAPH_NOT_FOUND for ${((Date.now() - began) / 1000).toFixed(0)} s after it subscribed (${early} times)`);
  for (let i = 0; i < 20 && (r.status === 207 || (r.status === 503 && r.json.retryable)); i++) { await sleep(2000); r = await call(n, 'POST', route(asset, 'swm/share'), { contextGraphId: cg }, 90_000); }
  if (r.status < 200 || r.status >= 300 || r.status === 207) throw failed(`node${n} create/share ${asset}`, r);
  const pub = await steady(n, route(asset, 'vm/publish'), { contextGraphId: cg }, 150_000);
  if (pub.status !== 200) throw failed(`node${n} publish ${asset} (not confirmed)`, pub);
  return String(pub.json.kaId);
}

async function update(n, asset, subject) {
  // pull-from unlocks the published asset; discard drops the copied old statements, so that the new draft holds the new ones only.
  const pulled = await steady(n, route(asset, 'wm/pull-from'), { contextGraphId: cg, layer: 'vm', onConflict: 'replace' }, 60_000);
  if (pulled.status !== 200) throw failed(`node${n} pull-from ${asset}`, pulled);
  const dropped = await steady(n, route(asset, 'wm/discard'), { contextGraphId: cg }, 60_000);
  if (dropped.status !== 200) throw failed(`node${n} discard ${asset}`, dropped);
  return shareAndPublish(n, asset, subject, NEW);
}

const assets = PUBLISHERS.map((n) => ({
  n, name: `changed-${n}-${run}`, subject: `urn:update-view:${run}:changed-${n}`,
  control: `kept-${n}-${run}`, controlSubject: `urn:update-view:${run}:kept-${n}`, problems: [],
}));
const problem = (a, text) => { a.problems.push(text); say(`PROBLEM  node${a.n}: ${text}`); };

await Promise.all(assets.map(async (a) => {
  try {
    a.kaId = await shareAndPublish(a.n, a.name, a.subject, OLD);
    say(`node${a.n} published ${a.name}, confirmed (kaId ${a.kaId})`);
    a.controlKaId = await shareAndPublish(a.n, a.control, a.controlSubject, KEPT);
    say(`node${a.n} published ${a.control}, confirmed (kaId ${a.controlKaId})`);
    a.published = true;
  } catch (e) { problem(a, e.message); }
}));

// ── Queries ─────────────────────────────────────────────────────────────────
const plain = (v) => String(v ?? '').replace(/^"(.*)"(\^\^<[^>]*>|@[\w-]+)?$/s, '$1');
async function ask(n, sparql, view) {
  const r = await call(n, 'POST', '/api/query', { contextGraphId: cg, sparql, ...(view ? { view } : {}) }, 20_000);
  return r.status === 200 ? { rows: r.json.result?.bindings ?? [] } : { error: `HTTP ${r.status} ${String(r.json.code ?? r.json.error ?? r.raw).slice(0, 160)}` };
}
const names = async (n, subject, view) => { const q = await ask(n, `SELECT ?name WHERE { <${subject}> <${NAME}> ?name }`, view); return q.error ? q : { values: q.rows.map((row) => plain(row.name)).sort() }; };
const byGraph = async (n, subject) => {
  const q = await ask(n, `SELECT ?g ?p ?o WHERE { GRAPH ?g { <${subject}> ?p ?o } }`, 'verifiable-memory');
  if (q.error) return q;
  const graphs = {}; for (const row of q.rows) (graphs[String(row.g).replace(`did:dkg:context-graph:${cg}/`, '')] ??= []).push(plain(row.o));
  return { graphs };
};
const shown = (q) => (q.error ? q.error : q.values ? `[${q.values.join(', ')}]` : Object.entries(q.graphs).map(([g, o]) => `${g} {${o.sort().join(', ')}}`).join('; ') || '[]');
const is = (q, value) => q.values?.length === 1 && q.values[0] === value;

/** Waits (at most 3 minutes) until the view and the default query both hold `value`, then returns what the node answers. */
async function look(n, subject, value, until) {
  for (;;) {
    const [view, dflt] = await Promise.all([names(n, subject, 'verifiable-memory'), names(n, subject)]);
    const arrived = Boolean(view.values?.includes(value) && dflt.values?.includes(value));
    if (arrived || Date.now() > until) return { view, dflt, arrived, graph: await byGraph(n, subject) };
    await sleep(2000);
  }
}

async function check(phase, value, ready) {
  const until = Math.min(Date.now() + 180_000, T0 + LIMIT - 60_000);
  await Promise.all(assets.filter(ready).flatMap((a) => [a.n, RECEIVER].map(async (n) => {
    const role = n === a.n ? 'publisher' : `receiver of node${a.n}`;
    const [main, control] = await Promise.all([look(n, a.subject, value, until), look(n, a.controlSubject, KEPT, until)]);
    (a[phase] ??= {})[n === a.n ? 'own' : 'other'] = { ...main, control };
    say(`${phase.padEnd(13)} node${n} (${role}): view ${shown(main.view)} | default ${shown(main.dflt)} | GRAPH ?g ${shown(main.graph)}${main.arrived ? '' : ` | "${value}" did not arrive`}`);
    say(`${phase.padEnd(13)} node${n} (${role}), not updated: view ${shown(control.view)} | default ${shown(control.dflt)}`);
  })));
}

await check('after publish', OLD, (a) => a.published);

await Promise.all(assets.filter((a) => a.published).map(async (a) => {
  try {
    const kaId = await update(a.n, a.name, a.subject);
    if (kaId !== a.kaId) throw new Error(`the update minted another asset (kaId ${kaId}, was ${a.kaId})`);
    a.updated = true; say(`node${a.n} updated ${a.name}, confirmed (same kaId)`);
  } catch (e) { problem(a, e.message); }
}));

// Proof counts from here on are proofs sent after the updates.
const updatedAt = Date.now(), cores = ALL.filter((n) => nodes[n].role === 'core');
const proofs = async (n) => (await call(n, 'GET', '/api/random-sampling/status', undefined, 10_000)).json;
const before = {}; for (const n of cores) before[n] = await proofs(n);

await check('after update', NEW, (a) => a.updated);

// ── One proof on each Core ──────────────────────────────────────────────────
// The devnet's proof period is 100 blocks at one block a second, so 6 minutes hold about three periods.
const provenKa = (n) => {
  const file = join(home(n), 'random-sampling.wal'); if (!existsSync(file)) return undefined;
  for (const line of readFileSync(file, 'utf8').split('\n').reverse()) { try { const row = JSON.parse(line); if (row.status === 'submitted') return String(row.kaId); } catch { /* partial or empty line */ } }
  return undefined;
};
const whose = (kaId) => { const a = assets.find((x) => x.kaId === kaId); if (a) return `the updated asset of node${a.n}`; const c = assets.find((x) => x.controlKaId === kaId); return c ? `the other asset of node${c.n}` : 'an asset from outside this run'; };
const waiting = new Set(cores.filter((n) => before[n]?.enabled && before[n]?.loop));
for (const n of cores) if (!waiting.has(n)) say(`node${n}: no prover running (${JSON.stringify(before[n]).slice(0, 160)})`);
const proofEnd = Math.min(updatedAt + 360_000, T0 + LIMIT - 30_000); let proven = 0;
while (waiting.size && Date.now() < proofEnd) {
  for (const n of [...waiting]) {
    const now = await proofs(n);
    if ((now.loop?.submittedCount ?? 0) > (before[n].loop.submittedCount ?? 0)) {
      waiting.delete(n); proven++; const kaId = provenKa(n);
      say(`node${n} sent a proof ${((Date.now() - updatedAt) / 1000).toFixed(0)} s after the updates: kaId ${kaId ?? '?'}, ${whose(kaId)}, tx ${now.loop.lastSubmittedTxHash}`);
    }
  }
  if (waiting.size) await sleep(5000);
}
for (const n of waiting) say(`node${n}: no proof after the updates; last tick ${JSON.stringify((await proofs(n)).loop?.lastOutcome ?? null).slice(0, 240)}`);

// ── Verdict ─────────────────────────────────────────────────────────────────
const proofText = `proofs after the updates on ${proven} of ${cores.length} Cores`;
const controlsWrong = assets.flatMap((a) => Object.entries(a['after update'] ?? {}).filter(([, s]) => !is(s.control.view, KEPT) || !is(s.control.dflt, KEPT)).map(([who]) => `node${who === 'own' ? a.n : RECEIVER} (asset of node${a.n})`));
if (controlsWrong.length) end(false, `an asset that was not updated does not show its one value on ${controlsWrong.join(', ')}; ${proofText}`);
const graphHasOld = (s) => Object.values(s.graph.graphs ?? {}).some((o) => o.includes(OLD));
const graphSkipped = assets.some((a) => Object.values(a['after update'] ?? {}).some((s) => s.graph.error)) ? '; GRAPH ?g was refused somewhere, see above' : '';

if (expect === 'old') {
  const both = assets.filter((a) => { const s = a['after update']?.own; return s?.view.values?.includes(OLD) && s.view.values.includes(NEW) && is(s.dflt, NEW); }).map((a) => `node${a.n}`);
  end(both.length > 0, `${both.length ? `old and new value on the view after the update, new only by default, on ${both.join(', ')}` : 'no publishing node shows both values on the view with the new one only by default'}; ${proofText}${graphSkipped}`);
}
const wrong = [];
for (const a of assets) {
  if (!a.updated) { wrong.push(`node${a.n}: ${a.problems.join('; ') || 'not updated'}`); continue; }
  for (const [who, s] of Object.entries(a['after update'])) {
    const n = who === 'own' ? a.n : RECEIVER;
    if (s.view.values?.includes(OLD) || s.dflt.values?.includes(OLD) || graphHasOld(s)) wrong.push(`node${n} still shows the old value of node${a.n}'s asset`);
    else if (!is(s.view, NEW) || !is(s.dflt, NEW)) wrong.push(`node${n} does not show the new value of node${a.n}'s asset (view ${shown(s.view)}, default ${shown(s.dflt)})`);
  }
}
end(wrong.length === 0, `${wrong.length ? wrong.join('; ') : 'no node shows the old value; publishing nodes and node6 show the new one'}; ${proofText}${graphSkipped}`);
