// Where does which way of counting win: one question over many graphs, or a count of its own for each, few or many in a request?
const [KIND, QUERY, UPLOAD, TYPE] = process.argv.slice(2);
const say = text => console.log(`RESULT ${KIND} ${text}`);
const ask = async sparql => {
  const r = await fetch(QUERY, { method: 'POST', headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: sparql });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 160).replace(/\s+/g, ' ')}`);
  return (await r.json()).results.bindings;
};
const SIZES = [5, 50, 100, 200, 300, 500, 1000, 2000, 5000];
const G = (size, i) => `did:dkg:context-graph:held-${size}/_verifiable_memory/0xabc/${i}`;
let quads = [];
const flush = async () => { const r = await fetch(UPLOAD, { method: 'POST', headers: { 'content-type': TYPE }, body: quads.join('\n') }); if (!r.ok) throw new Error(`upload ${r.status}`); await r.text(); quads = []; };
for (const size of SIZES) for (let i = 0; i < 100; i++) {
  for (let k = 0; k < size; k++) quads.push(`<urn:held:${size}:${i}:${k % 50}> <urn:value> "value ${k}" <${G(size, i)}> .`);
  if (quads.length > 40000) await flush();
}
await flush();
const own = graphs => `SELECT * WHERE { ${graphs.map((g, i) => `{ SELECT (COUNT(*) AS ?c${i}) WHERE { GRAPH <${g}> { ?s ?p ?o } } }`).join(' UNION ')} }`;
const ownJoined = graphs => `SELECT * WHERE { ${graphs.map((g, i) => `{ SELECT (COUNT(*) AS ?c${i}) WHERE { GRAPH <${g}> { ?s ?p ?o } } }`).join(' ')} }`;
const named = graphs => `SELECT ?g ?n WHERE { ${graphs.map(g => `{ SELECT (<${g}> AS ?g) (COUNT(*) AS ?n) WHERE { GRAPH <${g}> { ?s ?p ?o } } }`).join(' UNION ')} }`;
const together = graphs => `SELECT ?g (COUNT(*) AS ?n) WHERE { { SELECT ?g ?s ?p ?o WHERE { VALUES ?g { ${graphs.map(g => `<${g}>`).join(' ')} } GRAPH ?g { ?s ?p ?o } } } } GROUP BY ?g`;
const forms = { 'a count each': own, 'a count each, joined': ownJoined, 'a count each, with its name': named, 'all together': together };
const middle = v => v.sort((a, b) => a - b)[Math.floor(v.length / 2)];
const take = async (form, per, size) => {
  const all = Array.from({ length: 100 }, (_, i) => G(size, i)), times = [];
  let wrong = 0;
  for (let round = 0; round < 4; round++) {
    const at = performance.now(); let total = 0;
    for (let i = 0; i < 100; i += per) for (const row of await ask(forms[form](all.slice(i, i + per)))) for (const [name, b] of Object.entries(row)) if (name !== 'g') total += Number(b.value);
    times.push(performance.now() - at);
    if (total !== 100 * size) wrong++;
  }
  return `${middle(times.slice(1)).toFixed(0)}${wrong ? ` WRONG ${wrong}` : ''}`;
};
for (const [form, pers] of [['all together', [100, 25]], ['a count each', [100, 50, 25, 10, 5, 1]], ['a count each, joined', [25, 10]], ['a count each, with its name', [100, 25, 10]]]) for (const per of pers) {
  const row = [];
  for (const size of SIZES) { try { row.push(await take(form, per, size)); } catch (error) { row.push(String(error.message).slice(0, 60)); } }
  say(`${form}, ${per} in a request | ${row.join(' | ')}`);
}
say(`sizes | ${SIZES.join(' | ')} (ms for 100 assets)`);
