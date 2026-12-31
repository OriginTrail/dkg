// How long a page of the last old paged readers takes, sorted by value (before) and by letters (after), and how long it takes to list graph names.
import { cpus } from 'node:os';
const [KIND, QUERY, UPLOAD, TYPE] = process.argv.slice(2);
const say = text => console.log(`RESULT ${KIND} ${text}`);
const ask = async sparql => {
  const from = performance.now();
  const r = await fetch(QUERY, { method: 'POST', headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: sparql });
  if (!r.ok) { await r.text(); throw new Error(`status ${r.status}`); }
  const rows = (await r.json()).results.bindings;
  return { rows, ms: performance.now() - from };
};
const upload = async quads => { for (let i = 0; i < quads.length; i += 20000) { const r = await fetch(UPLOAD, { method: 'POST', headers: { 'content-type': TYPE }, body: quads.slice(i, i + 20000).join('\n') }); if (!r.ok) throw new Error(`upload ${r.status}`); await r.arrayBuffer(); } };
const sorted = list => [...list].sort((a, b) => a - b);
const median = list => sorted(list)[list.length >> 1];
const show = list => `median ${median(list).toFixed(0)} best ${sorted(list)[0].toFixed(0)}`;
const compare = async (title, forms, times) => {
  const took = Object.fromEntries(Object.keys(forms).map(k => [k, []])), rows = {};
  for (let i = 0; i < times; i++) for (const k of i % 2 ? Object.keys(forms) : Object.keys(forms).reverse()) {
    try { const a = await ask(forms[k]); took[k].push(a.ms); rows[k] = a.rows.map(b => JSON.stringify(b)).sort().join(); rows[`${k}#`] = a.rows.length; } catch (error) { took[k].push(NaN); rows[`${k}#`] = error.message; }
  }
  const [first] = Object.keys(forms);
  say(`${title} | ${Object.keys(forms).map(k => `${k}: ${show(took[k])} ms, ${rows[`${k}#`]} rows${k === first ? '' : rows[k] === rows[first] ? ' (the same)' : ' (OTHERS)'}`).join(' | ')}`);
};
say(`machine ${cpus()[0].model} x${cpus().length}`);
const VALUE = '?o', LETTERS = 'STR(?o) DATATYPE(?o) LANG(?o) ?o';
const P = 'http://dkg.io/ontology/', XSD = 'http://www.w3.org/2001/XMLSchema#';
const pages = make => ({ before: make(VALUE), after: make(LETTERS) });

// What a node keeps about shares, in many small graphs.
const M = Array.from({ length: 200 }, (_, i) => `urn:cg/${i}/_shared_memory_meta`);
await upload(M.flatMap((g, i) => Array.from({ length: 240 }, (_, n) => `<urn:share:${i}:${n >> 3}> <${P}p${n & 7}> ${n & 1 ? `"value ${n} of ${i}"` : `"${n}"^^<${XSD}integer>`} <${g}> .`)));
const VM = M.map(g => `<${g}>`).join(' ');
for (const offset of [0, 24000, 47500]) await compare(`about shares, 48,000 rows, page of 500 at ${offset}`, pages(o => `SELECT DISTINCT ?g ?s ?p ?o WHERE { VALUES ?g { ${VM} } GRAPH ?g { ?s ?p ?o . } } ORDER BY ?g ?s ?p ${o} OFFSET ${offset} LIMIT 500`), 15);

// One share that is read back by its root.
for (const [size, page] of [[2000, 1000], [20000, 1000]]) {
  const g = `urn:cg/_shared_memory/${size}`, root = `urn:root:${size}`;
  await upload(Array.from({ length: size }, (_, n) => `<${root}/.well-known/genid/${Math.floor(n / 50)}> <${P}p${n % 50}> "value number ${n} of this entity" <${g}> .`));
  for (const offset of [0, size - page]) await compare(`one share, ${size} rows, page of ${page} at ${offset}`, pages(o => `SELECT DISTINCT ?s ?p ?o WHERE { VALUES ?g { <${g}> <${g}/other> } GRAPH ?g { VALUES ?root { <${root}> } ?s ?p ?o . FILTER(?s = ?root || STRSTARTS(STR(?s), CONCAT(STR(?root), "/.well-known/genid/"))) } } ORDER BY ?s ?p ${o} OFFSET ${offset} LIMIT ${page}`), 15);
}

// What came since a batch, over two graphs.
const D = ['urn:cg/data/1', 'urn:cg/data/2'], meta = 'urn:cg/_meta';
await upload([...D.flatMap(g => Array.from({ length: 10000 }, (_, n) => `<urn:e:${Math.floor(n / 10)}> <${P}p${n % 10}> "value ${n}" <${g}> .`)),
  ...Array.from({ length: 1000 }, (_, e) => [`<urn:a:${e}> <${P}rootEntity> <urn:e:${e}> <${meta}> .`, `<urn:a:${e}> <${P}batchId> "${e % 10}"^^<${XSD}integer> <${meta}> .`]).flat()]);
await compare('since a batch, 20,000 rows, page of 500 at 5,000', pages(o => `SELECT ?g ?s ?p ?o WHERE { VALUES ?g { ${D.map(g => `<${g}>`).join(' ')} } GRAPH ?g { ?s ?p ?o . } OPTIONAL { GRAPH <${meta}> { ?ka <${P}rootEntity> ?s ; <${P}batchId> ?batch } } } GROUP BY ?g ?s ?p ?o HAVING(COUNT(?batch) = 0 || MAX(?batch) > 5) ORDER BY ?g ?s ?p ${o} OFFSET 5000 LIMIT 500`), 9);

// The names of the graphs that hold something.
const names = async (title, graphs, times) => {
  const from = graphs.map(g => `FROM NAMED <${g}>`).join(' '), list = `VALUES ?g { ${graphs.map(g => `<${g}>`).join(' ')} }`;
  await compare(title, {
    'any triple of each': `SELECT DISTINCT ?g ${from} WHERE { ${list} GRAPH ?g { ?s ?p ?o } }`,
    'EXISTS': `SELECT ?g ${from} WHERE { ${list} FILTER EXISTS { GRAPH ?g { ?s ?p ?o } } }`,
    'one property of each': `SELECT DISTINCT ?g ${from} WHERE { ${list} GRAPH ?g { ?s <${P}p1> ?o } }`,
    'empty block': `SELECT ?g ${from} WHERE { ${list} GRAPH ?g {} }`,
  }, times);
};
const small = Array.from({ length: 5000 }, (_, i) => `did:dkg:context-graph:0x1111111111111111111111111111111111111111/names/_shared_memory/0x2222222222222222222222222222222222222222/${i}`);
await upload(small.flatMap((g, i) => Array.from({ length: 10 }, (_, n) => `<urn:small:${i}> <${P}p${n}> "value ${n} of ${i}" <${g}> .`)));
for (const count of [100, 1000, 3000, 5000]) await names(`names of ${count} graphs with 10 rows`, small.slice(0, count), 7);
const large = [1, 2, 3, 4].map(i => `urn:large/${i}`);
await upload(large.flatMap(g => Array.from({ length: 50000 }, (_, n) => `<urn:large:${Math.floor(n / 10)}> <${P}p${n % 10}> "${n}" <${g}> .`)));
await names('names of 4 graphs with 50,000 rows', large, 7);
