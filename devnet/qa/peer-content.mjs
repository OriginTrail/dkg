// Which kinds of shared assets reach a second node with their content? Trial tool, run on a fresh devnet with six nodes.
import { readFileSync } from 'node:fs';
const base = Number(process.env.API_PORT_BASE || 9201);
const token = readFileSync('.devnet/node1/auth.token', 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).pop();
const PEERS = [2, 3, 5];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const t0 = Date.now(); const log = (...a) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s`, ...a);
async function call(node, path, { method = 'POST', body, form, bearer = token, tries = 12 } = {}) {
  for (let i = 1; ; i += 1) {
    const res = await fetch(`http://127.0.0.1:${base + node - 1}${path}`, {
      method, signal: AbortSignal.timeout(180_000),
      headers: { Authorization: `Bearer ${bearer}`, ...(form ? {} : { 'Content-Type': 'application/json' }) },
      ...(form ? { body: form } : body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text(); let json; try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 300) }; }
    if (res.status === 503 && json?.retryable && i < tries) { await sleep(2000); continue; }
    return { status: res.status, json };
  }
}
const num = v => Number(String(v?.value ?? v ?? 0).replace(/"/g, '').split('^')[0]) || 0;
async function ask(node, cg, sparql, extra = { includeContextGraphPartitions: true }) {
  const r = await call(node, '/api/query', { body: { sparql, contextGraphId: cg, ...extra }, tries: 3 });
  return r.status === 200 ? r.json.result?.bindings ?? [] : [{ error: `${r.status} ${JSON.stringify(r.json).slice(0, 160)}` }];
}
const countText = (node, cg, text, extra) => ask(node, cg, `SELECT (COUNT(*) AS ?n) WHERE { GRAPH ?g { ?s ?p ?o } FILTER(isLiteral(?o) && CONTAINS(STR(?o), "${text}")) }`, extra);
const stamp = Date.now();
async function agent(label) {
  const r = await call(1, '/api/agent/register', { body: { name: `peer-content-${label}-${stamp}`, framework: 'trial' } });
  if (r.status >= 300) throw new Error(`agent ${label}: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  return { address: r.json.agentAddress, bearer: r.json.authToken };
}
async function graph(label, author) {
  const id = `${author.address}/pc-${label}-${stamp}`;
  const r = await call(1, '/api/context-graph/create', { bearer: author.bearer, body: { id, name: `pc ${label}`, accessPolicy: 0, publishPolicy: 1, register: true } });
  log(label, 'graph', r.status, 'registered', r.json.registered, r.json.registerError ?? '');
  for (const p of PEERS) { const s = await call(p, '/api/context-graph/subscribe', { body: { contextGraphId: id } }); log(label, `node ${p} subscribed`, s.status, s.status === 200 ? '' : JSON.stringify(s.json).slice(0, 200)); }
  return id;
}
async function shareQuads(author, cg, name, quads) {
  const r = await call(1, '/api/knowledge-assets', { bearer: author.bearer, body: { name, contextGraphId: cg, alsoShareSwm: true, quads } });
  return `${r.status} ${r.json.status ?? r.json.code ?? ''}`;
}
async function shareMarkdown(author, cg, name, text) {
  const form = new FormData(); form.set('contextGraphId', cg);
  form.set('file', new Blob([`# Release ${text}\n\nIntro ${text} paragraph.\n\n## Sync\n\nSection body ${text} one.\n\n## Notes\n\nSection body ${text} two.\n`], { type: 'text/markdown' }), `${name}.md`);
  const i = await call(1, `/api/knowledge-assets/${name}/wm/import-file`, { bearer: author.bearer, form });
  const s = await call(1, `/api/knowledge-assets/${name}/swm/share`, { bearer: author.bearer, body: { contextGraphId: cg } });
  return `import ${i.status}, share ${s.status} ${s.json.status ?? s.json.code ?? ''}`;
}
const results = [];
async function watch(label, cg, text, seconds = 120) {
  const start = Date.now(); const seen = {};
  while (Date.now() - start < seconds * 1000 && PEERS.some(p => !seen[p])) {
    for (const p of PEERS) if (!seen[p]) {
      const [row] = await countText(p, cg, text);
      if (num(row?.n) > 0) { seen[p] = `${num(row.n)} literals after ${((Date.now() - start) / 1000).toFixed(1)} s`; }
    }
    await sleep(2000);
  }
  for (const p of [1, ...PEERS]) {
    const graphs = await ask(p, cg, 'SELECT ?g (COUNT(*) AS ?n) WHERE { GRAPH ?g { ?s ?p ?o } } GROUP BY ?g');
    const [view] = await countText(p, cg, text, { view: 'shared-working-memory' });
    log(label, `node ${p}:`, p === 1 ? 'author' : seen[p] ?? `NO CONTENT after ${seconds} s`, '| shared view:', view?.error ?? num(view?.n), '|', graphs.map(g => g.error ?? `${String(g.g?.value ?? g.g).replace(cg, '<cg>').replace('did:dkg:context-graph:', '')}=${num(g.n)}`).join(' ; '));
  }
  results.push(`${label}: ${PEERS.map(p => `node ${p} ${seen[p] ? 'ok' : 'MISSING'}`).join(', ')}`);
}
const a = await agent('author'); const own = { bearer: token };
own.address = (await call(1, '/api/status', { method: 'GET' })).json.defaultAgentAddress ?? (await call(1, '/api/agents', { method: 'GET' })).json.agents?.[0]?.agentAddress;
const q = (s, p, o) => ({ subject: s, predicate: p, object: o, graph: '' });
const cases = {
  plain: async (cg, text) => shareQuads(a, cg, `pc-plain-${stamp}`, [q(`urn:pc:${text}`, 'https://schema.org/name', `"${text} name"`), q(`urn:pc:${text}`, 'https://schema.org/description', `"${text} description"`)]),
  blank: async (cg, text) => shareQuads(a, cg, `pc-blank-${stamp}`, [q(`urn:pc:${text}`, 'https://schema.org/hasPart', '_:part'), q('_:part', 'https://schema.org/name', `"${text} part"`)]),
  markdown: async (cg, text) => shareMarkdown(a, cg, `pc-markdown-${stamp}`, text),
  'markdown-late': async (cg, text) => { await sleep(30_000); return shareMarkdown(a, cg, `pc-late-${stamp}`, text); },
};
for (const [label, share] of Object.entries(cases)) {
  try { const cg = await graph(label, a); const text = `marker${label.replace('-', '')}${stamp}`; log(label, 'shared:', await share(cg, text)); await watch(label, cg, text); }
  catch (e) { results.push(`${label}: ERROR ${e.message}`); log(label, 'ERROR', e.stack); }
}
if (own.address) {
  try { const cg = await graph('markdown-own', own); const text = `markerown${stamp}`; log('markdown-own', 'shared:', await shareMarkdown(own, cg, `pc-own-${stamp}`, text)); await watch('markdown-own', cg, text); }
  catch (e) { results.push(`markdown-own: ERROR ${e.message}`); }
} else results.push('markdown-own: node 1 names no default agent');
for (const p of PEERS) { const s = await call(p, '/api/status', { method: 'GET' }); log(`node ${p} catalog status`, JSON.stringify(s.json.rfc64PublicCatalog ?? s.json.rfc64Catalog ?? {}).slice(0, 2500)); }
console.log('\nPASS= lines'); for (const r of results) console.log(/MISSING|ERROR/.test(r) ? `FAIL ${r}` : `RESULT ok ${r}`);
process.exit(results.some(r => /MISSING|ERROR/.test(r)) ? 1 : 0);
