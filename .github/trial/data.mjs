// A made-up store of the size and shape of a node's: context graphs with assets of many sizes, their metadata and shared memory.
// Every property has values of one kind only.
import { random } from './lib.mjs';
export const D = 'http://dkg.io/ontology/', X = 'http://www.w3.org/2001/XMLSchema#', TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', S = 'http://schema.org/';
const scale = Number(process.env.SCALE ?? 1);
export const CGS = 40, ASSETS = Math.round(10_000 * scale), HEX = '0x5fbdb2315678afecb367f032d93f642f64180aa3';
export const cg = (i) => `did:dkg:context-graph:${HEX}/graph-${i}`;
export const metaOf = (i) => `${cg(i)}/_meta`, sharedMetaOf = (i) => `${cg(i)}/_shared_memory_meta`, sharedOf = (i) => `${cg(i)}/_shared_memory`;
export const ual = (n) => `did:dkg:base:8453/${HEX}/${n}`;
const pick = random(9);
/** One entry for each asset: number, context graph, graph, rows. */
export const assets = Array.from({ length: ASSETS }, (_, n) => {
  // The last seven are the large ones, all in context graph 0.
  const large = [100_000, 100_000, 100_000, 20_000, 20_000, 20_000, 20_000][ASSETS - 1 - n];
  const rows = large ? Math.round(large * Math.min(1, scale * 4)) : Math.round(5 * Math.exp(pick() * Math.log(400))), c = large ? 0 : n % CGS;
  return { n, c, rows, graph: `${cg(c)}/_verifiable_memory/${HEX}/${n}`, shared: !large && n % 5 === 0 };
});
const words = ['store', 'graph', 'asset', 'measure', 'river', 'čaj', 'été', 'pressure', 'sample', 'north', 'valve', 'Straße', 'record', 'blue', 'line', '日本', 'harbour', 'batch', 'clinical', 'dose'];
const pad = (n, w = 2) => String(n).padStart(w, '0');
export const day = (n) => `2026-${pad(1 + (n % 12))}-${pad(1 + (n % 28))}T${pad(n % 24)}:${pad((n * 7) % 60)}:${pad((n * 13) % 60)}.${pad((n * 37) % 1000, 3)}Z`;
/** The rows of one asset as "s p o" texts: about seven for each entity, entities linked to each other. */
export function* rowsOf(a, count = a.rows, salt = 0) {
  const r = random(a.n * 7919 + 13 + salt), e = (k) => `<urn:dkg:entity:${a.n}:${k}>`, text = (n) => Array.from({ length: n }, () => r.of(words)).join(' ');
  for (let k = 0, i = 0; i < count; k++) {
    const rows = [`<${TYPE}> <${S}${['Thing', 'Product', 'Observation', 'Person'][k % 4]}>`, `<${S}name> "${text(3)} ${a.n}-${k}${salt ? `-${salt}` : ''}"`, `<${S}position> "${k}"^^<${X}integer>`, `<${S}dateCreated> "${day(a.n + k)}"^^<${X}dateTime>`, `<${S}isPartOf> ${e(k >> 3)}`, `<${S}price> "${(r.int(100000) / 100).toFixed(1)}"^^<${X}decimal>`, `<${S}description> "${text(4 + r.int(30))}"${k % 3 ? '' : '@en'}`, `<${S}url> <https://example.org/${a.n}/${k}>`];
    for (const row of rows) { if (i++ >= count) return; yield `${e(k)} ${row}`; }
  }
}
export function* metaRows(a) {
  const s = `<${ual(a.n)}>`, p = (name, o) => `${s} <${D}${name}> ${o}`;
  yield `${s} <${TYPE}> <${D}KnowledgeAsset>`; yield p('contentScopeVersion', `"2"^^<${X}integer>`); yield p('kaUal', s); yield p('assertionVersion', `"1"^^<${X}integer>`); yield p('assertionGraph', `<${a.graph}>`);
  yield p('contextGraph', `<${cg(a.c)}>`); yield p('publicTripleCount', `"${a.rows}"^^<${X}integer>`); yield p('privateTripleCount', `"${a.n % 7 ? 0 : 3}"^^<${X}integer>`); yield p('status', a.n % 50 ? '"confirmed"' : '"tentative"');
  if (a.n % 4 === 0) yield p('subGraphName', `"part-${a.n % 3}"`); yield p('batchId', `"${a.n}"^^<${X}integer>`); yield p('kaId', `"${a.n}"^^<${X}integer>`); yield p('merkleRoot', `"0x${(BigInt(a.n + 1) * 0x9E3779B97F4A7C15F39CC0605CEDC835n).toString(16).padStart(64, 'a').slice(-64)}"`); yield p('publishedAt', `"${day(a.n)}"^^<${X}dateTime>`);
  const l = `<${cg(a.c)}/assertion/${HEX}/name-${a.n}/lifecycle>`; yield `${l} <${D}assertionName> "name-${a.n}"`; yield `${l} <${D}memoryLayer> "${['VM', 'SWM', 'WM'][a.n % 3]}"`; yield `${l} <${D}assertionGraph> <${a.graph}>`;
}
export function* sharedMetaRows(a) {
  const op = `<urn:dkg:share:op-${a.n}>`, head = `<${ual(a.n)}/head>`;
  yield `${op} <${TYPE}> <${D}WorkspaceOperation>`; yield `${op} <${D}contextGraphId> "${HEX}/graph-${a.c}"`; yield `${op} <${D}publishedAt> "${day(a.n)}"^^<${X}dateTime>`; yield `${op} <${D}rootEntity> <urn:dkg:entity:${a.n}:0>`;
  for (const s of [op, head]) { yield `${s} <${D}contentScopeVersion> "2"^^<${X}integer>`; yield `${s} <${D}kaUal> <${ual(a.n)}>`; yield `${s} <${D}assertionVersion> "1"^^<${X}integer>`; yield `${s} <${D}shareOperationId> "op-${a.n}"`; }
  yield `${head} <${D}assertionGraph> <${sharedOf(a.c)}/${HEX}/${a.n}>`;
}
/** Everything as N-Quads in parts of about `size` rows, a part ends with an asset or, in a large one, anywhere. */
export function* parts(size = 5000) {
  let lines = [];
  const put = function* (rows, graph) { for (const row of rows) { lines.push(`${row} <${graph}> .\n`); if (lines.length >= size) { yield lines; lines = []; } } };
  for (const a of assets) {
    yield* put(rowsOf(a), a.graph); yield* put(metaRows(a), metaOf(a.c));
    if (a.shared) { yield* put(rowsOf(a, Math.min(a.rows, 300), 1), `${sharedOf(a.c)}/${HEX}/${a.n}`); yield* put(sharedMetaRows(a), sharedMetaOf(a.c)); }
  }
  for (let c = 0; c < CGS; c++) yield* put([`<${cg(c)}> <${TYPE}> <${D}ContextGraph>`, `<${cg(c)}> <${D}registrationStatus> "registered"`, `<${cg(c)}> <${S}name> "graph ${c}"`], 'did:dkg:context-graph:ontology');
  if (lines.length) yield lines;
}
export const totals = () => { let rows = CGS * 3, graphs = CGS + 1; const metas = new Set(); for (const a of assets) { rows += a.rows + [...metaRows(a)].length; graphs++; if (a.shared) { rows += Math.min(a.rows, 300) + 13; graphs++; metas.add(a.c); } } return { rows, graphs: graphs + metas.size }; };
