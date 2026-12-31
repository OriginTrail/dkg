// Is a yes/no question with several alternatives answered right when just one of them holds?
import { createRequire } from 'node:module';
const { renderBlazegraphNamespaceXml } = createRequire(import.meta.url)('../../packages/storage/blazegraph-namespace-contract.cjs');
const [KIND, BASE] = process.argv.slice(2);
const say = text => console.log(`RESULT ${KIND} ${text}`);
const DKG = 'http://dkg.io/ontology/';
const store = { url: undefined, type: undefined, query: undefined };
const post = async (url, type, body, accept) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': type, ...(accept ? { accept } : {}) }, body });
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

const hex = i => i.toString(16).padStart(6, '0');
const asset = i => {
  const lower = `0x${hex(i * 7919 + 11)}aabbccddeeff00112233445566778899aa`.slice(0, 42), cg = `did:dkg:context-graph:${lower}/news`;
  return {
    ual: `did:dkg:mock:31337/${lower}/0`, meta: `${cg}/_meta`, part: `${cg}/context/1/_meta`, shareMeta: `${cg}/_shared_memory_meta`,
    share: `${cg}/_shared_memory/${lower}/0`, spelled: `${cg}/_shared_memory/${lower.toUpperCase().replace('0X', '0x')}/0`,
  };
};
const rowsOf = (a, i) => [
  `<${a.share}#x> <http://schema.org/text> "the news ${i}" <${a.share}> .`,
  `<${a.share}#x> <http://schema.org/name> "news ${i}" <${a.share}> .`,
  ...Array.from({ length: 12 }, (_, k) => `<${a.meta}#s${k % 3}> <${DKG}fact${k}> "value ${k} ${i}" <${a.meta}> .`),
  `<${a.ual}#label> <${DKG}status> "confirmed" <${a.meta}> .`,
  ...Array.from({ length: 4 }, (_, k) => `<${a.shareMeta}#op${k}> <${DKG}publicSnapshotDigest> "sha256:${hex(i)}${k}" <${a.shareMeta}> .`),
];
const G = (g, body) => `{ GRAPH <${g}> { ${body} } }`;
const facts = a => ['contentScopeVersion', 'kaUal', 'assertionGraph'].map(n => G(a.meta, `<${a.ual}> <${DKG}${n}> ?value`));
const any = g => G(g, '?s ?p ?value');
const U = parts => parts.join(' UNION ');
const digest = (a, i, k) => [`sha256:${hex(i)}${k}`, `${hex(i)}${k}`].map(v => `{ ?s <${DKG}publicSnapshotDigest> "${v}" }`);
/** Every one of these is to be answered with yes. */
const FORMS = {
  'as the node asks: 3 facts, share, other spelling': a => `ASK { ${U([...facts(a), any(a.share), any(a.spelled)])} }`,
  'share, other spelling, 3 facts': a => `ASK { ${U([any(a.share), any(a.spelled), ...facts(a)])} }`,
  'other spelling, 3 facts, share': a => `ASK { ${U([any(a.spelled), ...facts(a), any(a.share)])} }`,
  '3 facts, share': a => `ASK { ${U([...facts(a), any(a.share)])} }`,
  '1 fact, share': a => `ASK { ${U([facts(a)[0], any(a.share)])} }`,
  'share, 1 fact': a => `ASK { ${U([any(a.share), facts(a)[0]])} }`,
  'share, other spelling': a => `ASK { ${U([any(a.share), any(a.spelled)])} }`,
  'other spelling, share': a => `ASK { ${U([any(a.spelled), any(a.share)])} }`,
  'share twice': a => `ASK { ${U([any(a.share), any(a.share)])} }`,
  'share alone': a => `ASK ${any(a.share)}`,
  'share by a list of names': a => `ASK { VALUES ?g { <${a.share}> <${a.spelled}> } GRAPH ?g { ?s ?p ?value } }`,
  'status in two graphs, the second has it': a => `ASK { ${U([G(a.part, `<${a.ual}#label> <${DKG}status> "confirmed"`), G(a.meta, `<${a.ual}#label> <${DKG}status> "confirmed"`)])} }`,
  'status in two graphs, the first has it': a => `ASK { ${U([G(a.meta, `<${a.ual}#label> <${DKG}status> "confirmed"`), G(a.part, `<${a.ual}#label> <${DKG}status> "confirmed"`)])} }`,
  'two spellings of a digest, the first has it': (a, i) => `ASK { ${G(a.shareMeta, U(digest(a, i, 1)))} }`,
  'two spellings in two graphs, the second graph has it': (a, i) => `ASK { ${U([G(a.part, U(digest(a, i, 2))), G(a.shareMeta, U(digest(a, i, 2)))])} }`,
  'SELECT with LIMIT 1, as the node asks': a => `SELECT ?value WHERE { ${U([...facts(a), any(a.share), any(a.spelled)])} } LIMIT 1`,
  'SELECT without a limit': a => `SELECT ?value WHERE { ${U([...facts(a), any(a.share), any(a.spelled)])} }`,
};
const yes = answer => answer.boolean ?? answer.results.bindings.length > 0;
const count = Object.fromEntries(Object.keys(FORMS).map(k => [k, { asked: 0, no: 0, assets: 0, mixed: 0, always: 0, failed: 0, why: '' }]));
const REPEAT = 6;
async function round(list) {
  for (const [name, form] of Object.entries(FORMS)) {
    const c = count[name];
    for (const i of list) {
      const a = asset(i); let no = 0;
      for (let n = 0; n < REPEAT; n++) {
        try { c.asked++; if (!yes(await ask(form(a, i)))) { no++; c.no++; } } catch (error) { c.failed++; c.why ||= String(error.message).slice(0, 90); }
      }
      c.assets++; if (no === REPEAT) c.always++; else if (no) c.mixed++;
    }
  }
}
const table = title => { for (const [name, c] of Object.entries(count)) { say(`${title} | ${name} | wrong ${c.no} of ${c.asked} | assets: always ${c.always}, sometimes ${c.mixed}, of ${c.assets}${c.failed ? ` | failed ${c.failed}: ${c.why}` : ''}`); Object.assign(c, { asked: 0, no: 0, assets: 0, mixed: 0, always: 0, failed: 0, why: '' }); } };

// One asset in a store of its own, as in a test.
if (KIND !== 'oxigraph') {
  for (let n = 0; n < 25; n++) { await open(`alone-${KIND.replace(/\W/g, '')}-${n}`); await post(store.url, store.type, rowsOf(asset(n), n).join('\n')); await round([n]); }
  table('a store each');
}
// Many assets in one store.
await open(`many-${KIND.replace(/\W/g, '')}`);
await post(store.url, store.type, Array.from({ length: 400 }, (_, i) => rowsOf(asset(1000 + i), 1000 + i).join('\n')).join('\n'));
await round(Array.from({ length: 60 }, (_, i) => 1000 + i * 5));
table('one store');
