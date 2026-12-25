// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BlazegraphStore, OxigraphStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { DKGQueryEngine } from '../src/dkg-query-engine.js';
import type { QueryOptions } from '../src/query-engine.js';

// CI's tornado-blazegraph lane runs this file on a live server; elsewhere it runs on Oxigraph.
const endpoint = process.env.BLAZEGRAPH_TEST_URL;
if (process.env.DKG_REQUIRE_BLAZEGRAPH === '1' && !endpoint) throw new Error('Blazegraph CI endpoint is required');

const ID = `combined-${randomUUID()}`;
const ONLY_SHARED = `${ID}-only-shared`;
const EVEN = `${ID}-even`;
const HIDDEN = `${ID}-hidden`;
const BUSY = `${ID}-busy`;
const uri = (id: string) => `did:dkg:context-graph:${id}`;
const VM = `${uri(ID)}/_verifiable_memory/a/1`;
const SWM = `${uri(ID)}/_shared_memory/a`;
const [NAME, KIND, NEXT, SIZE, NOTE] = ['urn:p:name', 'urn:p:kind', 'urn:p:next', 'urn:p:size', 'urn:p:note'];
const quad = (subject: string, predicate: string, object: string, graph: string): Quad => ({ subject, predicate, object, graph });
const [HAS, VIA, TO, LIST] = ['urn:p:has', 'urn:p:via', 'urn:p:to', 'urn:p:list'];
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const integer = (n: number) => `"${n}"^^<http://www.w3.org/2001/XMLSchema#integer>`;
const item = (name: string, kind: string, graph: string) => [
  quad(`urn:item:${name}`, NAME, `"${name}"`, graph), quad(`urn:item:${name}`, KIND, `urn:kind:${kind}`, graph),
];

const data: Quad[] = [
  // Published: a, c, e. Shared: b, d, f, and e once more. Sorted, the two parts alternate.
  ...item('a', 'x', uri(ID)), ...item('c', 'y', VM), ...item('e', 'x', VM),
  ...item('b', 'x', `${SWM}/2`), ...item('d', 'y', `${SWM}/2`), ...item('f', 'z', `${SWM}/3`), ...item('e', 'x', `${SWM}/3`),
  quad('urn:item:a', SIZE, integer(1), uri(ID)), quad('urn:item:b', SIZE, integer(10), `${SWM}/2`),
  // One half of a chain in each part.
  quad('urn:item:a', NEXT, 'urn:item:b', VM), quad('urn:item:b', NOTE, '"end"', `${SWM}/2`),
  // Never in scope.
  ...item('out', 'x', `${uri(ID)}/_shared_memory_meta`), ...item('out2', 'x', uri(`${ID}-other`)),
  ...Array.from({ length: 15 }, (_, n) => quad(`urn:s:${n}`, NAME, `"${n}"`, `${uri(ONLY_SHARED)}/_shared_memory/a/1`)),
  // The same number of different statements in each part.
  ...[0, 1, 2].map(n => quad(`urn:vm:${n}`, NAME, `"${n}"`, uri(EVEN))),
  ...[0, 1, 2].map(n => quad(`urn:swm:${n}`, NAME, `"${n}"`, `${uri(EVEN)}/_shared_memory/a/1`)),
  // One published graph in which three different matches look the same without their hidden terms.
  ...[1, 2, 3].flatMap(n => [
    quad('urn:h', HAS, `urn:hidden:${n}`, uri(HIDDEN)),
    quad('urn:h', VIA, `urn:hop:${n}`, uri(HIDDEN)), quad(`urn:hop:${n}`, TO, 'urn:end', uri(HIDDEN)),
    quad('urn:h', LIST, `urn:cell:${n}`, uri(HIDDEN)),
    quad(`urn:cell:${n}`, `${RDF}first`, 'urn:end', uri(HIDDEN)), quad(`urn:cell:${n}`, `${RDF}rest`, `${RDF}nil`, uri(HIDDEN)),
  ]),
  quad('urn:h', NAME, '"same"', uri(HIDDEN)), quad('urn:h', KIND, '"same"', uri(HIDDEN)),
  quad('urn:elsewhere', SIZE, integer(1), `${uri(HIDDEN)}/_shared_memory/a/1`),
  // More published than shared.
  ...Array.from({ length: 12 }, (_, n) => quad(`urn:busy:${n}`, NAME, '"published"', uri(BUSY))),
  quad('urn:busy:shared', NAME, '"shared"', `${uri(BUSY)}/_shared_memory/a/1`),
];

const value = (term: string | undefined) => /^"([^"]*)"/.exec(term ?? '')?.[1] ?? term;
/** The store, answering as it does and named as Blazegraph: the engine then sends it Blazegraph's query text. */
const asBlazegraph = (store: TripleStore) => new Proxy(store, { get(target, key) {
  if (key === 'sparqlEngine') return 'blazegraph';
  const found = Reflect.get(target, key, target);
  return typeof found === 'function' ? found.bind(target) : found;
} });

let store: TripleStore;
beforeAll(async () => {
  store = endpoint ? new BlazegraphStore(endpoint, { timeout: 20_000 }) : new OxigraphStore();
  await store.insert(data);
}, 30_000);
afterAll(async () => {
  for (const graph of new Set(data.map(({ graph }) => graph))) await store?.dropGraph(graph).catch(() => {});
  await store?.close().catch(() => {});
}, 30_000);

describe.each(endpoint ? ['Blazegraph'] : ['Oxigraph', 'Blazegraph query text'])('published and shared data together (%s)', (kind) => {
  const query = (sparql: string, options: QueryOptions = {}) => new DKGQueryEngine(kind === 'Blazegraph query text' ? asBlazegraph(store) : store)
    .query(sparql, { contextGraphId: ID, includeSharedMemory: true, ...options });
  const rows = async (sparql: string, options?: QueryOptions) => (await query(sparql, options)).bindings
    .map(row => Object.fromEntries(Object.entries(row).map(([key, term]) => [key, value(term)])));
  const names = async (sparql: string) => (await rows(sparql)).map(row => row.name);

  it('counts what is only shared, and equal numbers in both parts', async () => {
    expect(await rows('SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }', { contextGraphId: ONLY_SHARED })).toEqual([{ n: '15' }]);
    expect(await rows('SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }', { contextGraphId: EVEN })).toEqual([{ n: '6' }]);
    expect(await rows('SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }', { contextGraphId: ONLY_SHARED, includeSharedMemory: undefined, includeWorkspace: true }))
      .toEqual([{ n: '15' }]);
  });

  it.each([
    ['a flat pattern', `?s <${NAME}> ?name`],
    ['a pattern with OPTIONAL', `?s <${NAME}> ?name OPTIONAL { ?s <${KIND}> ?kind }`],
    ['a pattern with VALUES', `VALUES ?p { <${NAME}> } ?s ?p ?name`],
  ])('counts a match that both parts hold once, in %s', async (_name, pattern) => {
    expect(await rows(`SELECT (COUNT(*) AS ?n) WHERE { ${pattern} }`)).toEqual([{ n: '6' }]);
    expect(await rows(`SELECT * WHERE { ${pattern} }`)).toHaveLength(6);
  });

  it('adds up and compares over both parts', async () => {
    expect(await rows(`SELECT (SUM(?n) AS ?sum) (MIN(?n) AS ?min) (MAX(?n) AS ?max) WHERE { ?s <${SIZE}> ?n }`)).toEqual([{ sum: '11', min: '1', max: '10' }]);
  });

  it('gives each group once', async () => {
    expect(await rows(`SELECT ?kind (COUNT(?s) AS ?n) WHERE { ?s <${KIND}> ?kind } GROUP BY ?kind ORDER BY ?kind`))
      .toEqual([{ kind: 'urn:kind:x', n: '3' }, { kind: 'urn:kind:y', n: '2' }, { kind: 'urn:kind:z', n: '1' }]);
    expect(await rows(`SELECT ?kind WHERE { ?s <${KIND}> ?kind } GROUP BY ?kind HAVING(COUNT(?s) > 2)`)).toEqual([{ kind: 'urn:kind:x' }]);
  });

  it('sorts, limits and skips groups over both parts', async () => {
    const groups = `SELECT ?kind (COUNT(?s) AS ?n) WHERE { ?s <${KIND}> ?kind } GROUP BY ?kind ORDER BY DESC(?n)`;
    const kinds = async (sparql: string) => (await rows(sparql)).map(row => row.kind);
    expect(await kinds(`${groups} LIMIT 2`)).toEqual(['urn:kind:x', 'urn:kind:y']);
    expect(await kinds(`${groups} LIMIT 1 OFFSET 1`)).toEqual(['urn:kind:y']);
  });

  it('applies ORDER BY, LIMIT and OFFSET alone to each part, published first', async () => {
    const ordered = `SELECT ?name WHERE { ?s <${NAME}> ?name } ORDER BY ?name`;
    expect(await names(ordered)).toEqual(['a', 'c', 'e', 'b', 'd', 'f']);
    expect(await names(`${ordered} LIMIT 1`)).toEqual(['a', 'b']);
    expect(await names(`${ordered} LIMIT 1 OFFSET 1`)).toEqual(['c', 'd']);
    // A limit that the published rows fill leaves room for the shared ones, and the first row is a published one.
    const some = await rows(`SELECT ?s ?name WHERE { ?s <${NAME}> ?name } LIMIT 5`, { contextGraphId: BUSY });
    expect(some.map(row => row.name)).toEqual([...Array(5).fill('published'), 'shared']);
    // A nested SELECT with a limit and no aggregate, likewise.
    const nested = await rows(`SELECT ?s ?name WHERE { { SELECT ?s ?name WHERE { ?s <${NAME}> ?name } LIMIT 5 } }`, { contextGraphId: BUSY });
    expect(nested.filter(row => row.name === 'shared')).toHaveLength(1);
  });

  it.each([
    ['an anonymous blank node', `?s <${HAS}> [] OPTIONAL { ?s <${NOTE}> ?n }`, 3],
    ['a named blank node', `?s <${HAS}> _:b OPTIONAL { ?s <${NOTE}> ?n }`, 3],
    ['a property list', `?s <${VIA}> [ <${TO}> ?o ] OPTIONAL { ?s <${NOTE}> ?n }`, 3],
    ['a sequence path', `?s <${VIA}>/<${TO}> ?o OPTIONAL { ?s <${NOTE}> ?n }`, 3],
    ['an alternative path', `?s <${NAME}>|<${KIND}> ?o OPTIONAL { ?s <${NOTE}> ?n }`, null],
    ['a path inside OPTIONAL', `?s <${NAME}> ?name OPTIONAL { ?s <${VIA}>/<${TO}> ?o }`, 3],
    ['a collection', `?s <${LIST}> (?o) OPTIONAL { ?s <${NOTE}> ?n }`, 3],
    ['a UNION in one more pair of braces', `{ { ?s <${NAME}> ?o } UNION { ?s <${KIND}> ?o } }`, 2],
    ['a UNION beside a triple', `?s <${NAME}> ?name { { ?s <${NAME}> ?o } UNION { ?s <${KIND}> ?o } }`, 2],
    ['VALUES that repeat a row', `VALUES ?v { 1 1 } ?s <${NAME}> ?name`, 2],
    ['VALUES that repeat an IRI', `VALUES ?p { <${NAME}> p:name } ?s ?p ?o`, 2],
    ['VALUES that leave a row open', `VALUES ?p { UNDEF <${NAME}> } ?s ?p "same"`, 3],
    ['BIND of a random number', `?s <${HAS}> ?o BIND(RAND() AS ?r)`, 3],
    ['BIND of a new blank node', `?s <${HAS}> ?o BIND(BNODE() AS ?r)`, 3],
    ['EXISTS with a path', `?s <${HAS}> ?o FILTER EXISTS { ?s <${VIA}>/<${TO}> ?end }`, 3],
  ] as const)('counts every match of %s in one graph', async (_name, pattern, expected) => {
    const prefix = 'PREFIX p: <urn:p:>';
    const alone = await store.query(`${prefix} SELECT (COUNT(*) AS ?n) WHERE { GRAPH <${uri(HIDDEN)}> { ${pattern} } }`);
    const n = alone.type === 'bindings' ? value(alone.bindings[0]?.n) : undefined;
    // The stores differ on whether equal matches of an alternative path count once or twice.
    if (expected !== null) expect(n).toBe(String(expected));
    expect(await rows(`${prefix} SELECT (COUNT(*) AS ?n) WHERE { ${pattern} }`, { contextGraphId: HIDDEN })).toEqual([{ n }]);
    expect(await rows(`${prefix} SELECT ?s (COUNT(*) AS ?n) WHERE { ${pattern} } GROUP BY ?s`, { contextGraphId: HIDDEN }))
      .toEqual([{ s: 'urn:h', n }]);
  });

  it('counts a match that both parts hold twice where equal rows can be different matches', async () => {
    // Only e is held by both.
    expect(await rows(`SELECT (COUNT(*) AS ?n) WHERE { ?s <${KIND}> [] OPTIONAL { ?s <${NOTE}> ?note } }`)).toEqual([{ n: '7' }]);
  });

  it('counts in a nested SELECT over both parts', async () => {
    expect(await rows('SELECT ?n WHERE { { SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o } } }', { contextGraphId: EVEN })).toEqual([{ n: '6' }]);
    // The nested SELECT hides ?s, and each of its rows still counts.
    expect(await rows('SELECT (COUNT(*) AS ?n) WHERE { { SELECT ?p WHERE { ?s ?p ?o } } }', { contextGraphId: EVEN })).toEqual([{ n: '6' }]);
  });

  it('answers ASK and CONSTRUCT with a count over both parts', async () => {
    const holds = async (count: number) => (await query(
      `ASK { { SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o } } FILTER(?n = ${count}) }`, { contextGraphId: EVEN })).bindings;
    expect(await holds(6)).toEqual([{ result: 'true' }]);
    expect(await holds(3)).toEqual([{ result: 'false' }]);
    const built = await query(`CONSTRUCT { ?s <urn:p:total> ?n } WHERE { { SELECT ?s (COUNT(*) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?s } }`, { contextGraphId: EVEN });
    expect(built.quads).toHaveLength(6);
    expect(built.bindings).toEqual([]);
  });

  it('refuses to count a top-level UNION over both parts, and answers what the refusal suggests', async () => {
    const union = `{ ?s <${NAME}> ?o } UNION { ?s <${KIND}> ?o }`;
    await expect(query(`SELECT (COUNT(*) AS ?n) WHERE { ${union} }`)).rejects.toThrow(/^Scoped query violation: includeSharedMemory cannot be combined with a UNION/);
    await expect(query(`SELECT ?s WHERE { ${union} } GROUP BY ?s`)).rejects.toThrow(/one more pair of braces around the whole UNION.* VALUES or a property path/);
    // e is held by both parts, and its two matches count twice in a UNION.
    expect(await rows(`SELECT (COUNT(*) AS ?n) (COUNT(DISTINCT ?o) AS ?d) WHERE { { ${union} } }`)).toEqual([{ n: '14', d: '9' }]);
    expect(await rows(`SELECT DISTINCT ?s WHERE { { ${union} } }`)).toHaveLength(6);
    // A question without an aggregate is not refused.
    expect((await query(`SELECT ?s WHERE { ${union} } LIMIT 3`)).bindings).not.toEqual([]);
    expect(await rows(`SELECT (COUNT(*) AS ?n) WHERE { VALUES ?p { <${NAME}> <${KIND}> } ?s ?p ?o }`)).toEqual([{ n: '12' }]);
    expect(await rows(`SELECT (COUNT(*) AS ?n) WHERE { ?s <${NAME}>|<${KIND}> ?o }`)).toEqual([{ n: '12' }]);
  });

  it('matches a pattern inside one graph at a time, with and without a count', async () => {
    const chain = `?a <${NEXT}> ?b . ?b <${NOTE}> ?c`;
    expect(await rows(`SELECT ?a ?c WHERE { ${chain} }`)).toEqual([]);
    expect(await rows(`SELECT (COUNT(*) AS ?n) WHERE { ${chain} }`)).toEqual([{ n: '0' }]);
  });

  it('asks questions with an aggregate in one read and all others in two, over the same graphs', async () => {
    const sent = vi.spyOn(store, 'query');
    const graphsRead = async (sparql: string) => {
      sent.mockClear();
      await query(sparql);
      const texts = sent.mock.calls.map(([text]) => text).filter(text => text.includes(NAME));
      return { reads: texts.length, graphs: [...new Set(texts.flatMap(text => [...text.matchAll(/FROM NAMED <([^>]+)>/g)].map(([, graph]) => graph)))].sort() };
    };
    try {
      const plain = await graphsRead(`SELECT ?name WHERE { ?s <${NAME}> ?name }`);
      expect(plain).toEqual({ reads: 2, graphs: [uri(ID), VM, `${SWM}/2`, `${SWM}/3`].sort() });
      for (const other of [`SELECT DISTINCT ?name WHERE { ?s <${NAME}> ?name }`, `SELECT ?name WHERE { ?s <${NAME}> ?name } ORDER BY ?name LIMIT 5 OFFSET 1`]) {
        expect((await graphsRead(other)).reads, other).toBe(2);
      }
      expect(await graphsRead(`SELECT (COUNT(*) AS ?n) WHERE { ?s <${NAME}> ?name }`)).toEqual({ reads: 1, graphs: plain.graphs });
    } finally { sent.mockRestore(); }
  });
});

it('lists the graphs of both parts once in a table for Blazegraph, not in a branch for each', async () => {
  const query = (sparql: string) => new DKGQueryEngine(asBlazegraph(store)).query(sparql, { contextGraphId: ID, includeSharedMemory: true });
  const sent = vi.spyOn(store, 'query');
  try {
    await query(`SELECT (COUNT(*) AS ?n) WHERE { ?s <${NAME}> ?name }`);
    await query(`SELECT (COUNT(*) AS ?n) WHERE { ?s <${NAME}> ?name OPTIONAL { ?s <${KIND}> ?kind } }`);
    const [flat, optional] = sent.mock.calls.map(([text]) => text).filter(text => text.includes(NAME)).map(text => text.replace(/\s+/g, ' ')
      // The store lists its graphs in no fixed order.
      .replace(/(VALUES \?\w+ \{ )([^}]*)( \})/, (_all, open: string, list: string, close: string) => `${open}${list.split(' ').sort().join(' ')}${close}`));
    const table = `{ ${[uri(ID), VM, `${SWM}/2`, `${SWM}/3`].map(graph => `<${graph}>`).sort().join(' ')} }`;
    expect(flat).toContain(`{ SELECT DISTINCT ?s ?name WHERE { VALUES ?__dkgDedupGraph ${table} GRAPH ?__dkgDedupGraph { ?s <${NAME}> ?name } } }`);
    expect(optional).toContain(`{ SELECT DISTINCT ?s ?name ?kind WHERE { VALUES ?__dkgViewGraph ${table} GRAPH ?__dkgViewGraph { ?s <${NAME}> ?name OPTIONAL { ?s <${KIND}> ?kind } } } }`);
  } finally { sent.mockRestore(); }
});
