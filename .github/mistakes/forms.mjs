// How long several ways to count and to read many small graphs take, and whether each gives the right answer.
const [KIND, QUERY, UPLOAD, TYPE] = process.argv.slice(2);
const say = text => console.log(`RESULT ${KIND} ${text}`);
const ask = async (sparql) => {
  const r = await fetch(QUERY, { method: 'POST', headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: sparql });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 160).replace(/\s+/g, ' ')}`);
  return (await r.json()).results.bindings;
};
const X = 'http://www.w3.org/2001/XMLSchema#';
const term = b => b.type === 'uri' ? `<${b.value}>` : JSON.stringify(b.value) + (b['xml:lang'] ? `@${b['xml:lang']}` : b.datatype && b.datatype !== `${X}string` ? `^^<${b.datatype}>` : '');
const G = i => `did:dkg:context-graph:forms/_shared_memory/0xabc/${i}`;
const META = 'did:dkg:context-graph:forms/_shared_memory_meta';
const objects = i => [
  `"caf\u00e9 ${i}"`, `"\u010daj ${i}"`, `"\u{1F600} ${i}"`, `"zebra"`, `"Zebra"`, `"apple"@en`, `"apple"@de`, `"apple"`, `"10"^^<${X}integer>`, `"9"^^<${X}integer>`,
  `"9.5"^^<${X}decimal>`, `"1e1"^^<${X}double>`, `"-3"^^<${X}integer>`, `"true"^^<${X}boolean>`, `"2026-12-29T10:00:00Z"^^<${X}dateTime>`, `"2026-12-29T09:00:00.5Z"^^<${X}dateTime>`,
  `<urn:caf\u00e9:${i}>`, `<urn:zebra:${i}>`, `<http://example.org/a>`, `"a\\"quote\\n line"`,
];
const N = 1000, counts = new Map();
let quads = [];
const flush = async () => { const r = await fetch(UPLOAD, { method: 'POST', headers: { 'content-type': TYPE }, body: quads.join('\n') }); if (!r.ok) throw new Error(`upload ${r.status}`); await r.text(); quads = []; };
for (let i = 0; i < N; i++) {
  const rows = i % 100 === 99 ? objects(i).map(o => [`urn:s${i}:caf\u00e9`, 'urn:many', o]) : Array.from({ length: 1 + (i % 20) }, (_, k) => [`urn:s${i}:${k}`, 'urn:value', `"v ${k}"`]);
  counts.set(G(i), rows.length);
  for (const [s, p, o] of rows) quads.push(`<${s}> <${p}> ${o} <${G(i)}> .`);
  for (let k = 0; k < 12; k++) quads.push(`<urn:dkg:share:forms:op-${i}> <urn:p${k}> "m ${i} ${k}" <${META}> .`);
}
for (let i = 0; i < 8000; i++) quads.push(`<urn:large:${i}> <urn:value> "v ${i}" <${G('large')}> .`);
for (let i = 0; i < 60000; i++) quads.push(`<urn:other:${i}> <urn:value> "v ${i}" <urn:other-graph:${i % 3000}> .`);
while (quads.length) { const rest = quads.splice(50000); await flush(); quads = rest; }
const names = [...counts.keys()], list = g => g.map(x => `<${x}>`).join(' ');
const some = (from, n) => names.slice(from, from + n);
const missing = Array.from({ length: 3 }, (_, i) => G(`missing-${i}`));
const forms = {
  'today: one sub-select per graph': g => `SELECT ?g ?count WHERE { ${g.map(x => `{ SELECT (<${x}> AS ?g) (COUNT(*) AS ?count) WHERE { GRAPH <${x}> { ?s ?p ?o } } }`).join(' UNION ')} } ORDER BY ?g`,
  'inner select, outer groups': g => `SELECT ?g (COUNT(*) AS ?count) WHERE { { SELECT ?g ?s ?p ?o WHERE { VALUES ?g { ${list(g)} } GRAPH ?g { ?s ?p ?o } } } } GROUP BY ?g`,
  'COUNT(*) beside VALUES': g => `SELECT ?g (COUNT(*) AS ?count) WHERE { VALUES ?g { ${list(g)} } GRAPH ?g { ?s ?p ?o } } GROUP BY ?g`,
  'COUNT(?s) beside VALUES': g => `SELECT ?g (COUNT(?s) AS ?count) WHERE { VALUES ?g { ${list(g)} } GRAPH ?g { ?s ?p ?o } } GROUP BY ?g`,
  'another name for the graph': g => `SELECT ?h (COUNT(*) AS ?count) WHERE { VALUES ?g { ${list(g)} } GRAPH ?g { ?s ?p ?o } BIND(?g AS ?h) } GROUP BY ?h`,
};
const subjects = {
  'today: one branch per subject': s => `SELECT ?s (COUNT(*) AS ?count) WHERE { GRAPH <${META}> { ${s.map(x => `{ <${x}> ?p ?o BIND(<${x}> AS ?s) }`).join(' UNION ')} } } GROUP BY ?s`,
  'inner select, outer groups': s => `SELECT ?s (COUNT(*) AS ?count) WHERE { { SELECT ?s ?p ?o WHERE { VALUES ?s { ${list(s)} } GRAPH <${META}> { ?s ?p ?o } } } } GROUP BY ?s`,
  'COUNT(*) beside VALUES': s => `SELECT ?s (COUNT(*) AS ?count) WHERE { VALUES ?s { ${list(s)} } GRAPH <${META}> { ?s ?p ?o } } GROUP BY ?s`,
};
const middle = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
const time = async (label, make, inputs, check) => {
  const times = []; let wrong = 0, note = '';
  for (const input of inputs) {
    const at = performance.now();
    try { const rows = await ask(make(input)); times.push(performance.now() - at); if (!check(rows, input)) wrong++; } catch (error) { wrong++; note = String(error.message).slice(0, 160); }
  }
  say(`${label}: ${times.length ? middle(times).toFixed(1) : '-'} ms, wrong ${wrong} of ${inputs.length} ${note}`);
};
const right = expected => (rows, input) => {
  const got = new Map(rows.map(r => [(r.g ?? r.h ?? r.s)?.value, Number(r.count?.value)]));
  return input.every(x => (got.get(x) ?? 0) === expected(x)) && [...got.keys()].every(x => input.includes(x) || (x === undefined && rows.length === 1 && Number(rows[0].count?.value) === 0));
};
const parts = n => Array.from({ length: 7 }, (_, i) => some(i * n, n));
for (const n of [100, 10, 1]) for (const [name, form] of Object.entries(forms)) await time(`count ${n} graphs, ${name}`, form, parts(n), right(x => counts.get(x) ?? 0));
for (const [name, form] of Object.entries(forms)) await time(`count 97 graphs and 3 that are not there, ${name}`, form, [[...some(0, 97), ...missing]], right(x => counts.get(x) ?? 0));
for (const [name, form] of Object.entries(forms)) await time(`count 3 graphs that are not there, ${name}`, form, [missing], right(() => 0));
for (const [name, form] of Object.entries(forms)) await time(`count 99 small and one of 8,000, ${name}`, form, [[...some(0, 99), G('large')], [...some(100, 99), G('large')], [...some(200, 99), G('large')]], right(x => counts.get(x) ?? 8000));
for (const n of [50, 200]) for (const [name, form] of Object.entries(subjects)) await time(`count ${n} subjects, ${name}`, form, Array.from({ length: 5 }, (_, i) => Array.from({ length: n }, (__, k) => `urn:dkg:share:forms:op-${i * n + k}`)), right(() => 12));
// The rows of each graph: one sorted question for all of them against one for each, in the same order?
const one = g => `SELECT DISTINCT ?s ?p ?o WHERE { GRAPH <${g}> { ?s ?p ?o } } ORDER BY ?s ?p ?o OFFSET 0 LIMIT 500`;
const wanted = new Map();
let at = performance.now();
for (const g of some(0, 192)) wanted.set(g, (await ask(one(g))).map(r => [r.s, r.p, r.o].map(term).join(' ')));
say(`read 192 graphs one by one: ${((performance.now() - at) / 192).toFixed(1)} ms each`);
const order = (rows, input) => {
  const got = new Map(input.map(g => [g, []]));
  for (const r of rows) got.get(r.g.value)?.push([r.s, r.p, r.o].map(term).join(' '));
  return input.every(g => JSON.stringify(got.get(g)) === JSON.stringify(wanted.get(g)));
};
const three = [some(0, 64), some(64, 64), some(128, 64)];
const total = g => g.reduce((sum, x) => sum + counts.get(x), 0);
await time('read 64 graphs, ORDER BY ?s ?p ?o', g => `SELECT ?g ?s ?p ?o WHERE { VALUES ?g { ${list(g)} } GRAPH ?g { ?s ?p ?o } } ORDER BY ?s ?p ?o LIMIT ${total(g) + 1}`, three, order);
await time('read 64 graphs, ORDER BY ?g ?s ?p ?o', g => `SELECT ?g ?s ?p ?o WHERE { VALUES ?g { ${list(g)} } GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o LIMIT ${total(g) + 1}`, three, order);
await time('read 64 graphs, not sorted (wrong is expected)', g => `SELECT ?g ?s ?p ?o WHERE { VALUES ?g { ${list(g)} } GRAPH ?g { ?s ?p ?o } } LIMIT ${total(g) + 1}`, three, order);
say(`one graph with mixed values, as sorted: ${(wanted.get(G(99)) ?? []).map(x => x.split('<urn:many> ')[1]).join(' | ')}`);
for (let i = 0; i < 3; i++) { at = performance.now(); const rows = await ask(one(G('large')).replace('LIMIT 500', 'LIMIT 8001')); say(`read one graph of 8,000 sorted: ${(performance.now() - at).toFixed(0)} ms, ${rows.length} rows`); }
