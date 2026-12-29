// The embedded store, from 0.5.14 back to 0.5.5: the node's own questions and writes, and the event questions, at several sizes.
import { writeFileSync, appendFileSync } from 'node:fs';
import { TMP, say, middle } from './lib.mjs';
import { Embedded } from './embeds.mjs';
const NOW = '0.5.14', BACK = '0.5.5', PART = process.env.PART, FILE = `${TMP}/rows.nq`, f = (ms) => (ms < 1 ? ms.toFixed(3) : ms < 10 ? ms.toFixed(2) : ms < 100 ? ms.toFixed(1) : String(Math.round(ms)));
const E = { now: new Embedded(NOW, FILE), back: new Embedded(BACK, FILE), control: new Embedded(BACK, FILE) }, names = Object.keys(E), LIMIT = 30_000;
const range = (l) => { const s = [...l].sort((a, b) => a - b); return `${f(s[Math.floor(s.length * 0.1)])}-${f(s[Math.min(s.length - 1, Math.floor(s.length * 0.9))])}`; };
async function compare(name, make, { memory = false } = {}) {
  const first = {}; for (const n of ['now', 'back']) first[n] = await E[n].send({ q: make(0), key: true }, LIMIT);
  const [a, b] = [first.now, first.back];
  if (a.no || b.no) { say(`NO END | ${name} | ${NOW}: ${a.no ?? `${a.n} rows, ${f(a.ms)} ms`} | ${BACK}: ${b.no ?? `${b.n} rows, ${f(b.ms)} ms`} | memory at most ${a.most} and ${b.most} MB`); return first; }
  const loose = /LIMIT/.test(make(0)) && !/ORDER/.test(make(0)), other = !loose && a.key !== b.key, slow = Math.max(a.ms, b.ms), turns = Math.max(3, Math.min(400, Math.round(4000 / slow))), ms = { now: [], back: [], control: [] };
  for (let i = 0; i < Math.min(5, turns); i++) for (const n of names) if (slow < 2000) await E[n].send({ q: make(i % 20) }, LIMIT);
  for (let i = 0; i < turns; i++) for (let k = 0; k < 3; k++) { const n = names[(i + k) % 3], r = await E[n].send({ q: make(i % 20) }, LIMIT); ms[n].push(r.ms); if (r.no) say(`no answer once: ${name}, ${n}: ${r.no}`); }
  const x = middle(ms.now), y = middle(ms.back), z = middle(ms.control), both = Math.min(y, z);
  say(`${both > x * 1.1 ? 'SLOWER' : Math.max(y, z) < x / 1.1 ? 'faster' : 'same'} | ${name} | ${a.n} rows | ${f(x)} (${range(ms.now)}) | ${f(y)} (${range(ms.back)}) | ${(y / x).toFixed(2)} | control ${f(z)}, ${(z / x).toFixed(2)} | ${turns}${memory ? ` | memory at most ${a.most} and ${b.most} MB` : ''}${other ? ' | OTHER ROWS' : ''}`); return first;
}
if (PART === 'named') {
  // Questions that name their subjects with VALUES, over records of a realistic shape: one value for each property of an asset.
  const { parts, D, X } = await import('./data.mjs'), { start, copy } = await import('./lib.mjs'); writeFileSync(FILE, ''); for (const p of parts(20_000)) appendFileSync(FILE, p.join(''));
  const A = '0x3333333333333333333333333333333333333333', metaG = (n) => `did:dkg:context-graph:${A}/records-${n}/_meta`, life = (n, i) => `urn:dkg:assertion:${A}/records-${n}:${A}:name-${i}`, root = (n, i) => `urn:made:${n}:thing-${i}`, read = (c, i) => `did:dkg:context-graph:${A}/read-${c}/_~read/cg/set-${i}`, int = (v) => `"${v}"^^<${X}integer>`;
  for (const n of [2000, 10_000]) { const l = []; for (let i = 0; i < n; i++) { const s = `<${life(n, i)}>`, u = `<did:dkg:base:8453/${A}/${n + i}>`, put = (a, p, o) => l.push(`${a} <${D}${p}> ${o} <${metaG(n)}> .\n`);
    put(s, 'state', '"published"'); put(s, 'memoryLayer', '"VM"'); put(s, 'shareOperationId', `"share-${i}"`); put(s, 'vmCurrentAssertion', `"0x${String(i).padStart(64, 'a')}"`); put(s, 'assertionName', `"name-${i}"`); put(s, 'agentAddress', `"${A}"`); put(s, 'kaUal', u); put(s, 'assertionVersion', int(1));
    put(u, 'status', i % 20 ? '"confirmed"' : '"tentative"'); put(u, 'batchId', int(i)); put(u, 'assertionVersion', int(1)); if (i % 2) put(u, 'rootEntity', `<${root(n, i)}>`); else { const k = `<did:dkg:base:8453/${A}/${n + i}/1>`; put(k, 'partOf', u); put(k, 'rootEntity', `<${root(n, i)}>`); } if (i % 4 === 0) put(u, 'subGraphName', '"part-1"'); } appendFileSync(FILE, l.join('')); }
  const states = (c, m) => { const l = []; for (let i = 0; i < m; i++) for (const [p, o] of [['State', '"ready"'], ['Generation', int(1000 + i)], ['MemberRevision', int(i)], ['RuleVersion', int(1)], ['BuilderVersion', int(2)]]) l.push(`<${read(c, i)}> <${D}readGraph${p}> ${o} <did:dkg:context-graph:${A}/read-${c}/_~read/state> .\n`); return l; };
  { const l = []; for (let c = 0; c < 200; c++) l.push(...states(c, c < 10 ? 20 : 2)); appendFileSync(FILE, l.join('')); }
  for (const n of names) await E[n].start(); say(`${PART}: ${E.now.size} rows; memory after loading ${names.map((n) => E[n].loaded).join(', ')} MB`);
  const S = {}; for (const v of ['0.5.8', '0.5.14']) S[v] = await start(v, `${TMP}/s-${v}`, {}); { const { readFileSync } = await import('node:fs'), l = readFileSync(FILE, 'utf8').split('\n'); for (const v of Object.keys(S)) for (let i = 0; i < l.length; i += 20_000) await S[v].load(`${l.slice(i, i + 20_000).join('\n')}\n`); }
  const V = (n, count, of) => Array.from({ length: count }, (_, k) => of(n, (k * 37 + 11) % n)), list = {};
  for (const n of [2000, 10_000]) for (const count of [1, 16, 128]) list[`own records, ${count} of ${n} assets`] = `SELECT DISTINCT ?s ?state ?layer ?share ?published WHERE { VALUES ?s { ${V(n, count, life).map((x) => `<${x}>`).join(' ')} } GRAPH <${metaG(n)}> { ?s ?p ?o . OPTIONAL { ?s <${D}state> ?state } OPTIONAL { ?s <${D}memoryLayer> ?layer } OPTIONAL { ?s <${D}shareOperationId> ?share } OPTIONAL { ?s <${D}vmCurrentAssertion> ?published } } }`;
  for (const n of [2000, 10_000]) for (const count of [1, 20]) list[`confirmed roots, ${count} of ${n} assets`] = `SELECT DISTINCT ?root WHERE { GRAPH <${metaG(n)}> { VALUES ?rootValue { ${V(n, count, root).map((x) => `"${x}"`).join(' ')} } { ?ka <${D}rootEntity> ?root ; <${D}partOf> ?kc . } UNION { ?kc <${D}rootEntity> ?root . } ?kc <${D}status> "confirmed" . FILTER NOT EXISTS { ?kc <${D}subGraphName> ?subGraphName } FILTER(STR(?root) = ?rootValue) } }`;
  const F = ['State', 'Generation', 'MemberRevision', 'RuleVersion', 'BuilderVersion'], low = (x) => x[0].toLowerCase() + x.slice(1);
  list['state of one read graph, 580 read graphs in 200 context graphs'] = `SELECT DISTINCT ?stateGraph ?readGraph ?state ?generation ?memberRevision ?ruleVersion ?builderVersion WHERE { VALUES ?readGraph { <${read(3, 7)}> } GRAPH ?stateGraph { ${F.map((x) => `{ ?readGraph <${D}readGraph${x}> ?readGraphRowField }`).join(' UNION ')} ${F.map((x) => `OPTIONAL { ?readGraph <${D}readGraph${x}> ?${low(x)} }`).join(' ')} } FILTER(STRSTARTS(STR(?stateGraph), "did:dkg:context-graph:") && STRENDS(STR(?stateGraph), "/_~read/state")) }`;
  for (const [name, q] of Object.entries(list)) { await compare(name, () => q); const ms = { '0.5.8': [], '0.5.14': [] }, n = {}; for (let i = 0; i < 25; i++) for (const v of i % 2 ? ['0.5.8', '0.5.14'] : ['0.5.14', '0.5.8']) { const b = performance.now(), body = await S[v].query(q); if (i > 4) ms[v].push(performance.now() - b); n[v] = JSON.parse(body).results.bindings.length; } say(`   server | ${name} | rows ${n['0.5.8']} and ${n['0.5.14']} | 0.5.8 ${f(middle(ms['0.5.8']))} ms | 0.5.14 ${f(middle(ms['0.5.14']))} ms | ${(middle(ms['0.5.14']) / middle(ms['0.5.8'])).toFixed(2)}`); }
  for (const v of Object.keys(S)) await S[v].stop();
} else if (PART === 'shares') {
  // Shared memory with 1,000, 4,000 and 16,000 shares in one graph each, beside the store of the list; and one join that did not end within 30 s.
  const { parts, sharedMetaRows, sharedMetaOf, D, X, TYPE } = await import('./data.mjs'), { Q } = await import('./questions.mjs'); writeFileSync(FILE, ''); for (const p of parts(20_000)) appendFileSync(FILE, p.join(''));
  for (const n of [1000, 4000, 16_000]) appendFileSync(FILE, Array.from({ length: n }, (_, k) => [...sharedMetaRows({ n: 1_000_000 + n * 10 + k, c: `m${n}` })]).flat().map((r) => `${r} <${sharedMetaOf(`m${n}`)}> .\n`).join(''));
  for (const n of names) await E[n].start(); say(`${PART}: ${E.now.size} rows; memory after loading ${names.map((n) => E[n].loaded).join(', ')} MB`);
  const heads = (g, since) => `SELECT DISTINCT ?s WHERE { GRAPH <${g}> { ?s <${D}contentScopeVersion> 2 ; <${D}kaUal> ?headUal ; <${D}assertionVersion> ?headVersion ; <${D}shareOperationId> ?shareId . ?headOperation <${TYPE}> <${D}WorkspaceOperation> ; <${D}contentScopeVersion> 2 ; <${D}kaUal> ?headUal ; <${D}assertionVersion> ?headVersion ; <${D}shareOperationId> ?shareId ; <${D}publishedAt> ?ts . FILTER(?ts >= "${since}"^^<${X}dateTime>) } } LIMIT 100001`;
  for (const n of [1000, 4000, 16_000]) for (const [t, since] of [['half of them', '2026-06-01T00:00:00.000Z'], ['the newest twelfth', '2026-12-01T00:00:00.000Z']]) await compare(`heads of fresh shares, ${n} shares, ${t}`, () => heads(sharedMetaOf(`m${n}`), since));
  const q = Q['user: join over 250 graphs, VALUES'](0), long = await E.back.send({ q }, 1_800_000); say(`the join over 250 graphs with VALUES on ${BACK}: ${long.no ?? `${long.n} rows after ${Math.round(long.ms / 1000)} s`}, memory at most ${long.most} MB`);
} else if (PART.startsWith('list')) {
  const { parts, totals } = await import('./data.mjs'), { Q, W } = await import('./questions.mjs'); writeFileSync(FILE, ''); for (const p of parts(20_000)) appendFileSync(FILE, p.join(''));
  for (const n of names) await E[n].start(); say(`${PART}: ${E.now.size} rows in ${totals().graphs} graphs; loading ${names.map((n) => f(E[n].load)).join(', ')} ms; memory after loading ${names.map((n) => E[n].loaded).join(', ')} MB (0.5.14, 0.5.5, 0.5.5)`);
  for (const [name, make] of Object.entries(Q)) { let ok = true; try { for (let i = 0; i < 20; i++) make(i); } catch { ok = false; } if (!ok) { say(`left out at this size: ${name}`); continue; } await compare(name, (i) => [make(i)].flat()[0]); }
  for (const n of names) { await E[n].stop(); await E[n].start(); }
  for (const [name, make] of Object.entries(W)) { const ms = { now: [], back: [], control: [] }; for (let i = 0; i < 40; i++) { let w; try { w = make(i); } catch { break; } if (!w) break; for (let k = 0; k < 3; k++) { const n = names[(i + k) % 3], r = await E[n].send(Buffer.isBuffer(w) ? { load: w.toString() } : { update: w[0] }, 60_000); if (r.no) throw new Error(`${name}: ${n} ${r.no}`); ms[n].push(r.ms); } } if (!ms.now.length) continue; const [x, y, z] = names.map((n) => middle(ms[n])); say(`${Math.min(y, z) > x * 1.1 ? 'SLOWER' : Math.max(y, z) < x / 1.1 ? 'faster' : 'same'} | write: ${name} | | ${f(x)} (${range(ms.now)}) | ${f(y)} (${range(ms.back)}) | ${(y / x).toFixed(2)} | control ${f(z)}, ${(z / x).toFixed(2)} | ${ms.now.length}`); }
} else {
  const { capture, graphs, open, cg, ASK, named, TYPES } = await import('./events.mjs'), { buildEpcisQuery, buildEpcisPageQuery } = await import('./epcis-build.mjs');
  const [, where, count] = PART.split('-'), n = Number(count), c = open(n, where !== 'own', where === 'long'); { const rows = []; for (let i = 0; i < n; i++) rows.push(...capture(c, i, where !== 'own', where === 'long')); writeFileSync(FILE, `${rows.join('\n')}\n`); }
  for (const x of names) await E[x].start(); say(`${PART}: ${E.now.size} rows, ${n} events ${where === 'own' ? 'with a graph for each asset' : 'in one graph'}${where === 'long' ? ', one in five with 60 inputs and 60 outputs' : ''}; memory after loading ${names.map((x) => E[x].loaded).join(', ')} MB`);
  const ids = (rows) => rows, memory = { memory: true };
  for (const [name, given] of Object.entries(ASK(n))) for (const limit of where === 'long' ? [31] : [31, 101]) {
    const p = { ...given, limit }; if ('eventID' in p) { if (limit > 31) continue; p.eventID = `urn:uuid:${c.length}-55`; await compare(`${name}, only step`, () => named(buildEpcisQuery(p, c), c), memory); continue; }
    const q = named(buildEpcisPageQuery(p, c), c); await compare(`${name}, page of ${limit - 1}, step 1`, () => q, memory);
    const found = await E.now.send({ q, events: true }, LIMIT); if (found.events?.length) { const q2 = named(buildEpcisQuery(p, c, [...new Set(found.events)]), c); await compare(`${name}, page of ${limit - 1}, step 2`, () => q2, memory); }
    if (limit === 31) { const q3 = named(buildEpcisQuery(p, c), c); await compare(`${name}, page of ${limit - 1}, one step for all`, () => q3, memory); }
  }
}
for (const n of names) await E[n].stop(); say(`${PART}: done`); process.exit(0);
