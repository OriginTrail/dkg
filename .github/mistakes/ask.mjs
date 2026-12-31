// Is a yes/no question with several alternatives answered right when just one of them holds?
import { createRequire } from 'node:module';
const { renderBlazegraphNamespaceXml } = createRequire(import.meta.url)('../../packages/storage/blazegraph-namespace-contract.cjs');
const [KIND, BASE] = process.argv.slice(2);
const say = text => console.log(`RESULT ${KIND} ${text}`);
const DKG = 'http://dkg.io/ontology/';
const store = { url: undefined, type: undefined, query: undefined };
let limit;
const post = async (url, type, body, accept) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': type, ...(accept ? { accept, ...(limit ? { 'X-BIGDATA-MAX-QUERY-MILLIS': String(limit) } : {}) } : {}) }, body });
  const text = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${text.slice(0, 140).replace(/\s+/g, ' ')}`);
  return text;
};
const open = async name => {
  if (KIND === 'oxigraph') { store.query = `${BASE}/query`; store.url = `${BASE}/store`; store.type = 'application/n-quads'; return; }
  await post(`${BASE}/namespace`, 'application/xml', renderBlazegraphNamespaceXml(name));
  store.query = store.url = `${BASE}/namespace/${name}/sparql`; store.type = 'text/x-nquads';
};
const ask = async sparql => JSON.parse(await post(store.query, 'application/sparql-query', sparql, 'application/sparql-results+json'));


const [NAMESPACES, REPEAT] = [6, 12];
const G = (g, body) => `{ GRAPH <${g}> { ${body} } }`;
const U = parts => parts.join(' UNION ');
/** One made-up asset: `rows` statements in its share, and whether the store knows the terms of the alternatives that don't hold. */
function asset(n, rows, known) {
  const who = `0x${(n * 7919 + rows * 131 + (known ? 17 : 0)).toString(16).padStart(8, '0')}aabbccddeeff00112233445566778899`, cg = `did:dkg:context-graph:${who}/news`;
  const a = {
    ual: `did:dkg:mock:31337/${who}/0`, cg, meta: `${cg}/_meta`, part: `${cg}/context/1/_meta`,
    share: `${cg}/_shared_memory/${who}/0`, spelled: `${cg}/_shared_memory/${who.toUpperCase().replace('0X', '0x')}/0`,
  };
  a.quads = [
    ...Array.from({ length: rows }, (_, k) => `<urn:thing:${n}:${k}> <http://schema.org/name> "the news ${k}" <${a.share}> .`),
    ...Array.from({ length: 9 }, (_, k) => `<${a.meta}#s${k % 3}> <${DKG}fact${k}> "value ${k}" <${a.meta}> .`),
    `<${cg}> <${DKG}status> "confirmed" <${a.meta}> .`,
    `<${cg}> <urn:kind> "a" <${a.meta}> .`,
    `<${cg}> <urn:member2> "m" <${a.meta}> .`,
    `<${cg}#label> <${DKG}status> "confirmed" <${a.meta}> .`,
    ...(known ? [
      `<urn:list> <urn:entry> <${a.ual}> <urn:lists> .`, `<urn:list> <urn:entry> <${a.spelled}> <urn:lists> .`, `<urn:list> <urn:entry> <${a.part}> <urn:lists> .`,
      ...['contentScopeVersion', 'kaUal', 'assertionGraph', 'type'].map(p => `<urn:other> <${DKG}${p}> "x" <urn:lists> .`),
    ] : []),
  ];
  return a;
}
const facts = a => ['contentScopeVersion', 'kaUal', 'assertionGraph'].map(p => G(a.meta, `<${a.ual}> <${DKG}${p}> ?value`));
const any = g => G(g, '?s ?p ?value');
const status = (g, x) => G(g, `<${x}> <${DKG}status> "confirmed"`);
/** Every one of these is to be answered with yes. */
const FORMS = {
  'A 3 facts, share, other spelling': a => `ASK { ${U([...facts(a), any(a.share), any(a.spelled)])} }`,
  'B 3 facts, share': a => `ASK { ${U([...facts(a), any(a.share)])} }`,
  'C 1 fact, share': a => `ASK { ${U([facts(a)[0], any(a.share)])} }`,
  'D share, other spelling': a => `ASK { ${U([any(a.share), any(a.spelled)])} }`,
  'E other spelling, share': a => `ASK { ${U([any(a.spelled), any(a.share)])} }`,
  'F share alone': a => `ASK { ${any(a.share)} }`,
  'G names in a list': a => `ASK { VALUES ?g { <${a.share}> <${a.spelled}> } GRAPH ?g { ?s ?p ?value } }`,
  'H as A, SELECT LIMIT 1': a => `SELECT ?value WHERE { ${U([...facts(a), any(a.share), any(a.spelled)])} } LIMIT 1`,
  'I as A, SELECT': a => `SELECT ?value WHERE { ${U([...facts(a), any(a.share), any(a.spelled)])} }`,
  'J two graphs, the second': a => `ASK { ${U([status(a.part, `${a.cg}#label`), status(a.meta, `${a.cg}#label`)])} }`,
  'K two graphs, the first': a => `ASK { ${U([status(a.meta, `${a.cg}#label`), status(a.part, `${a.cg}#label`)])} }`,
  'L one graph, the second': a => `ASK { GRAPH <${a.meta}> { { <${a.cg}> <${DKG}type> <urn:T> . } UNION { <${a.cg}> <${DKG}status> ?status . } } }`,
  'M one graph, the first': a => `ASK { GRAPH <${a.meta}> { { <${a.cg}> <${DKG}status> ?status . } UNION { <${a.cg}> <${DKG}type> <urn:T> . } } }`,
  'N one graph, a filter or a list': a => `ASK { GRAPH <${a.meta}> { { <${a.cg}> <urn:kind> ?kind . FILTER(LCASE(STR(?kind)) = "a") } UNION { VALUES ?gate { <urn:member1> <urn:member2> <urn:member3> } <${a.cg}> ?gate ?m . FILTER NOT EXISTS { <${a.cg}> <urn:kind> ?other . FILTER(LCASE(STR(?other)) = "a") } } } }`,
  'O one graph, only the list': a => `ASK { GRAPH <${a.meta}> { { <${a.cg}> <urn:kind> ?kind . FILTER(LCASE(STR(?kind)) = "z") } UNION { VALUES ?gate { <urn:member1> <urn:member2> <urn:member3> } <${a.cg}> ?gate ?m . FILTER NOT EXISTS { <${a.cg}> <urn:kind> ?other . FILTER(LCASE(STR(?other)) = "y") } } } }`,
};
const yes = answer => answer.boolean ?? answer.results.bindings.length > 0;
const beside = a => `SELECT ?predicate ?object WHERE { GRAPH <${a.meta}> { <${a.cg}> ?predicate ?object } }`;
let number = 0;
for (const known of [false, true]) for (const rows of [1, 2]) for (const together of [1, 2]) for (const given of [undefined, 35_000]) {
  limit = given;
  const count = Object.fromEntries(Object.keys(FORMS).map(k => [k, { asked: 0, no: 0, failed: 0 }]));
  for (let n = 0; n < NAMESPACES; n++) {
    number += 1;
    await open(`yes-no-${number}`);
    const a = asset(number, rows, known);
    await post(store.url, store.type, a.quads.join('\n'));
    for (let turn = 0; turn < REPEAT; turn++) for (const [name, form] of Object.entries(FORMS)) {
      const c = count[name]; c.asked++;
      const [answer] = await Promise.allSettled([ask(form(a)), ...Array.from({ length: together - 1 }, () => ask(beside(a)))]);
      if (answer.status === 'rejected') c.failed++; else if (!yes(answer.value)) c.no++;
    }
  }
  say(`${given ? 'time limit' : 'no limit'}, other terms ${known ? 'known' : 'unknown'}, ${rows} row(s), ${together} at a time | wrong of ${NAMESPACES * REPEAT}: ${Object.entries(count).map(([k, c]) => `${k[0]} ${c.no}${c.failed ? `!${c.failed}` : ''}`).join(', ')}`);
}
say(Object.keys(FORMS).join(' | '));
