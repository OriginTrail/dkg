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
const uri = (id: string) => `did:dkg:context-graph:${id}`;
const VM = `${uri(ID)}/_verifiable_memory/a/1`;
const SWM = `${uri(ID)}/_shared_memory/a`;
const [NAME, KIND, NEXT, SIZE, NOTE] = ['urn:p:name', 'urn:p:kind', 'urn:p:next', 'urn:p:size', 'urn:p:note'];
const quad = (subject: string, predicate: string, object: string, graph: string): Quad => ({ subject, predicate, object, graph });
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

  it('sorts, limits and skips over both parts', async () => {
    const ordered = `SELECT ?name WHERE { ?s <${NAME}> ?name } ORDER BY ?name`;
    expect(await names(ordered)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(await names(`${ordered} LIMIT 3`)).toEqual(['a', 'b', 'c']);
    expect(await names(`${ordered} LIMIT 2 OFFSET 3`)).toEqual(['d', 'e']);
    expect(await names(`${ordered} OFFSET 4`)).toEqual(['e', 'f']);
    expect(new Set(await names(`SELECT ?name WHERE { ?s <${NAME}> ?name } LIMIT 4`)).size).toBe(4);
    expect(await names(`SELECT DISTINCT ?name WHERE { ?s <${NAME}> ?name OPTIONAL { ?s <${KIND}> ?kind } } ORDER BY DESC(?name) LIMIT 2`)).toEqual(['f', 'e']);
  });

  it('counts, sorts and limits in a nested SELECT over both parts', async () => {
    expect(await rows('SELECT ?n WHERE { { SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o } } }', { contextGraphId: EVEN })).toEqual([{ n: '6' }]);
    // The nested SELECT hides ?s, and each of its rows still counts.
    expect(await rows('SELECT (COUNT(*) AS ?n) WHERE { { SELECT ?p WHERE { ?s ?p ?o } } }', { contextGraphId: EVEN })).toEqual([{ n: '6' }]);
  });

  it('answers ASK and CONSTRUCT with modifiers over both parts', async () => {
    const holds = async (count: number) => (await query(
      `ASK { { SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o } } FILTER(?n = ${count}) }`, { contextGraphId: EVEN })).bindings;
    expect(await holds(6)).toEqual([{ result: 'true' }]);
    expect(await holds(3)).toEqual([{ result: 'false' }]);
    const built = await query(`CONSTRUCT { ?s <${NAME}> ?name } WHERE { ?s <${NAME}> ?name } ORDER BY ?name LIMIT 3`);
    expect(built.quads?.map(({ object }) => value(object)).sort()).toEqual(['a', 'b', 'c']);
    expect(built.bindings).toEqual([]);
  });

  it('refuses a UNION that it cannot count, sort or limit over both parts', async () => {
    const union = `{ ?s <${NAME}> ?o } UNION { ?s <${KIND}> ?o }`;
    await expect(query(`SELECT (COUNT(*) AS ?n) WHERE { ${union} }`)).rejects.toThrow(/^Scoped query violation: includeSharedMemory cannot be combined with a UNION/);
    await expect(query(`SELECT ?s WHERE { ${union} } LIMIT 3`)).rejects.toThrow(/VALUES or a property path/);
    // What the refusal suggests.
    expect(await rows(`SELECT (COUNT(*) AS ?n) WHERE { VALUES ?p { <${NAME}> <${KIND}> } ?s ?p ?o }`)).toEqual([{ n: '12' }]);
    expect(await rows(`SELECT (COUNT(*) AS ?n) WHERE { ?s <${NAME}>|<${KIND}> ?o }`)).toEqual([{ n: '12' }]);
  });

  it('matches a pattern inside one graph at a time, with and without a count', async () => {
    const chain = `?a <${NEXT}> ?b . ?b <${NOTE}> ?c`;
    expect(await rows(`SELECT ?a ?c WHERE { ${chain} }`)).toEqual([]);
    expect(await rows(`SELECT (COUNT(*) AS ?n) WHERE { ${chain} }`)).toEqual([{ n: '0' }]);
  });

  it('asks plain questions in two reads and the others in one, over the same graphs', async () => {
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
      expect((await graphsRead(`SELECT DISTINCT ?name WHERE { ?s <${NAME}> ?name }`)).reads).toBe(2);
      expect(await graphsRead(`SELECT (COUNT(*) AS ?n) WHERE { ?s <${NAME}> ?name }`)).toEqual({ reads: 1, graphs: plain.graphs });
    } finally { sent.mockRestore(); }
  });

  it.runIf(kind === 'Blazegraph query text')('lists the graphs once in a table, not in a branch for each', async () => {
    const sent = vi.spyOn(store, 'query');
    try {
      await query(`SELECT (COUNT(*) AS ?n) WHERE { ?s <${NAME}> ?name }`);
      await query(`SELECT (COUNT(*) AS ?n) WHERE { ?s <${NAME}> ?name OPTIONAL { ?s <${KIND}> ?kind } }`);
      const [flat, optional] = sent.mock.calls.map(([text]) => text).filter(text => text.includes(NAME)).map(text => text.replace(/\s+/g, ' '));
      const table = `{ <${[uri(ID), VM, `${SWM}/2`, `${SWM}/3`].join('> <')}> }`;
      expect(flat).toContain(`{ SELECT DISTINCT ?s ?name WHERE { VALUES ?__dkgDedupGraph ${table} GRAPH ?__dkgDedupGraph { ?s <${NAME}> ?name } } }`);
      expect(optional).toContain(`{ SELECT DISTINCT ?s ?name ?kind WHERE { VALUES ?__dkgViewGraph ${table} GRAPH ?__dkgViewGraph { ?s <${NAME}> ?name OPTIONAL { ?s <${KIND}> ?kind } } } }`);
    } finally { sent.mockRestore(); }
  });
});
