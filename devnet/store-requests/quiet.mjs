// quiet.mjs OUT: queries of a user on a node that is otherwise quiet, then a member who is removed and added again.
// Node 5 owns the graphs, node 6 is the member that asks. Times in ms; nothing but times and counts is written.
import { appendFileSync, readFileSync } from 'node:fs';
const out = process.argv[2], file = `${out}/quiet.jsonl`, setup = JSON.parse(readFileSync(`${out}/kpi/setup.json`, 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), record = (kind, f) => appendFileSync(file, `${JSON.stringify({ at: Date.now(), kind, ...f })}\n`);
const node = (n) => ({ port: 9200 + n, token: readFileSync(`.devnet/node${n}/auth.token`, 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim() });
const owner = node(5), member = node(6);
async function call(n, method, route, body, ms = 60_000) {
  const began = performance.now();
  try {
    const res = await fetch(`http://127.0.0.1:${n.port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${n.token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const json = await res.json().catch(() => ({})); return { status: res.status, json, ms: performance.now() - began };
  } catch (e) { return { status: 0, json: {}, why: e.name, ms: performance.now() - began }; }
}
const graphs = { public: setup.publicGraph, private: setup.privateGraph };
let wanted; // Set in part 3: a refused query is answered with 200 and no rows, so only rows tell an answer from a refusal.
async function ask(phase, which) {
  const sparql = wanted ? `SELECT ?n WHERE { <${wanted}> <http://schema.org/name> ?n }` : 'SELECT ?s WHERE { ?s <http://schema.org/name> "nothing has this name" }';
  const at = Date.now(), r = await call(member, 'POST', '/api/query', { contextGraphId: graphs[which], view: 'verifiable-memory', sparql });
  const ok = r.status === 200 && Array.isArray(r.json.result?.bindings) && !r.json.denied && (!wanted || r.json.result.bindings.length > 0);
  record('query', { phase, which, at, ok, status: r.status, ms: Math.round(r.ms * 10) / 10, ...(ok ? {} : { code: r.json.code ?? (r.json.denied ? 'denied' : r.why ?? '') }) });
  return ok;
}
// 1. One query every 400 ms for eight minutes, so that they fall on every age of the node's data.
await sleep(30_000);
for (let i = 0; i < 60; i++) { const began = Date.now(); await ask('spread', i % 2 ? 'private' : 'public'); await sleep(Math.max(0, 400 - (Date.now() - began))); }
// 2. Bursts of 40 in a row, 23 s apart: what a dashboard does.
for (let i = 0; i < 2; i++) { await sleep(23_000); for (let k = 0; k < 40; k++) await ask(`burst`, i % 2 ? 'private' : 'public'); }
// 3. An asset in the private graph that the member can read. Then the member is removed, and asks on.
{
  const subject = `urn:quiet:${Date.now().toString(36)}`, body = { contextGraphId: graphs.private }, asset = (verb) => `/api/knowledge-assets/quiet-asset/${verb}`;
  const steps = [await call(owner, 'POST', asset('wm/write'), { ...body, quads: [{ subject, predicate: 'http://schema.org/name', object: '"quiet asset"' }] }), await call(owner, 'POST', asset('swm/share'), body)];
  let paid; for (let i = 0; i < 40 && paid?.json.status !== 'confirmed'; i++) { if (i) await sleep(5_000); paid = await call(owner, 'POST', asset('vm/publish'), body, 300_000); }
  wanted = subject; const from = Date.now(); let there = false; while (!there && Date.now() - from < 300_000) { there = await ask('arrival', 'private'); await sleep(1_000); }
  record('asset', { steps: steps.map((r) => r.status), publish: paid?.status, state: paid?.json.status, there, waited: Date.now() - from }); if (!there) process.exit(3);
}
const who = (await call(member, 'GET', '/api/agent/identity')).json.agentAddress, route = (verb) => `/api/context-graph/${encodeURIComponent(graphs.private)}/${verb}`;
async function change(verb, ms) {
  let done = false; const asking = (async () => { while (!done) { await ask(verb, 'private'); await sleep(200); } })();
  await sleep(5_000); const sent = Date.now(), r = await call(owner, 'POST', route(verb), { agentAddress: who }, 180_000);
  record('change', { verb, sent, answered: Date.now(), status: r.status }); await sleep(ms); done = true; await asking;
}
for (let i = 0; i < 4; i++) { await change('remove-participant', 90_000); await change('add-participant', 90_000); }
