import { expectOvertakenBuild } from './read-graph-overtaken-build.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readGraphIri, type ReadGraphKey } from '@origintrail-official/dkg-core';
import { BlazegraphStore } from '../../src/adapters/blazegraph.js';
import { OxigraphStore } from '../../src/adapters/oxigraph.js';
import { BlazegraphNamespaceManager, blazegraphNamespaceApiUrlFromSparqlEndpoint } from '../../src/blazegraph-namespace-manager.js';
import { guardReadGraphPartition } from '../../src/read-graph-partition-store.js';
import { readGraphCapabilitiesOf } from '../../src/read-graph/adapter-contract.js';
import { checkReadGraph } from '../../src/read-graph/check.js';
import { matchesGraphNameTest, readGraphMembership, workingMemoryIdentityRule, type ReadGraphRegistrySnapshot } from '../../src/read-graph/membership.js';
import { wrapReadGraphLayer } from '../../src/read-graph/read-graph-store.js';
import { buildReadGraph, readStoredReadGraphRow, type ReadGraphJobContext } from '../../src/read-graph/rebuild.js';
import { readGraphMemberPageQuery } from '../../src/read-graph/statements.js';
import type { TripleStoreConfig } from '../../src/triple-store-composition.js';
import type { Quad, TripleStore } from '../../src/triple-store.js';
import { AGENT, layerFixture, q, type LayerFixture } from './read-graph-layer-conformance.js';

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const XSD_INTEGER = 'http://www.w3.org/2001/XMLSchema#integer';
/** Plain, language-tagged, typed and ill-typed literals, which a copy by triple names by their parts. */
const LITERALS = [(i: number) => `"h${i}"`, (i: number) => `"h${i}"@en`, (i: number) => `"${i}"^^<${XSD_INTEGER}>`, (i: number) => `"x${i}"^^<${XSD_INTEGER}>`];
const SUB_GRAPH = 'http://dkg.io/ontology/SubGraph';
const CONTEXT_GRAPH = 'https://dkg.network/ontology#ContextGraph';
/** The working-memory identity rule of the fixture's default agent. */
export const IDENTITY = workingMemoryIdentityRule({ defaultAgentAddress: AGENT });

/** Registry facts that register `name` as a sub-graph of the fixture's context graph. */
export function subGraphFacts(fixture: LayerFixture, name: string): Quad[] {
  return [
    { subject: `${fixture.root}/${name}`, predicate: RDF_TYPE, object: SUB_GRAPH, graph: `${fixture.root}/_meta` },
    { subject: `${fixture.root}/${name}`, predicate: 'http://schema.org/name', object: `"${name}"`, graph: `${fixture.root}/_meta` },
  ];
}

/** The registry fact that registers `${root}/${name}` as a child context graph, in its own `_meta`. */
export function childFact(fixture: LayerFixture, name: string): Quad {
  return { subject: `${fixture.root}/${name}`, predicate: RDF_TYPE, object: CONTEXT_GRAPH, graph: `${fixture.root}/${name}/_meta` };
}

/**
 * Count, before it runs, what one copy into `readGraph` names: the solutions of its `WHERE`, its fence included. A
 * copy of triples the read graph already holds adds nothing to it, so what a copy adds would not measure it.
 */
async function namedByCopy(query: TripleStore['query'], sparql: string): Promise<number> {
  const where = sparql.slice(sparql.indexOf('WHERE {') + 'WHERE {'.length, sparql.lastIndexOf('}'));
  // A sub-select: Blazegraph counts one row for a COUNT(*) over a VALUES row join whose variables the VALUES bind.
  const result = await query(`SELECT (COUNT(*) AS ?n) WHERE {\n  { SELECT ?s ?p ?o WHERE {\n${where}\n  } }\n}`);
  if (result.type !== 'bindings') throw new Error('expected a count');
  return Number(/^"?(\d+)/.exec(result.bindings[0]!.n!)![1]);
}

/** Three triples in every fixture graph, one of them shared by all, and none of the registry facts. */
export function memberData(fixture: LayerFixture): Quad[] {
  return fixture.graphs.flatMap((graph, i) => [q('urn:s:shared', '"both"', graph), q(`urn:s:${i}`, `"v${i}"`, graph), q(`urn:s:${i}b`, `"w${i}"`, graph)]);
}

/** The triples of every graph under the fixture's root, by graph. */
async function graphsUnder(adapter: TripleStore, fixture: LayerFixture) {
  // sparql-scan-allow: R2 -- the graphs of one test context graph, freshly created for this check
  const result = await adapter.query(`SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } FILTER(STRSTARTS(STR(?g), "${fixture.root}")) }`);
  return (result.type === 'bindings' ? result.bindings : []).map(b => ({ g: b.g!, t: `${b.s} ${b.p} ${b.o}` }));
}

/**
 * Every seeded quad is still stored, in its own graph. This is checked on the adapter, apart from any
 * read graph, so a store that lost source data cannot pass as one rebuilt from all of it.
 */
export async function expectSourcesKept(adapter: TripleStore, fixture: LayerFixture, seeded: readonly Quad[], after: string): Promise<void> {
  const stored = new Set((await graphsUnder(adapter, fixture)).map(x => `${x.g} ${x.t}`));
  const missing = seeded.map(quad => `${quad.graph} ${quad.subject} ${quad.predicate} ${quad.object}`).filter(quad => !stored.has(quad));
  expect(missing, `${after}: seeded quads missing from the store`).toEqual([]);
}

/** The triples a read graph holds. */
export async function readGraphTriples(adapter: TripleStore, fixture: LayerFixture, readGraph: string): Promise<string[]> {
  return [...new Set((await graphsUnder(adapter, fixture)).filter(x => x.g === readGraph).map(x => x.t))].sort();
}

/**
 * The read graph of `key` holds exactly its members' triples under `registry`, by a direct comparison
 * on the adapter, and the full check of the layered `store` agrees. Returns the read graph's triples.
 */
export async function expectEqualToMembers(
  opened: { readonly adapter: TripleStore; readonly store: TripleStore; readonly fixture: LayerFixture },
  key: ReadGraphKey,
  registry: ReadGraphRegistrySnapshot,
  after: string,
): Promise<string[]> {
  const readGraph = readGraphIri(key);
  const membership = readGraphMembership(key, registry, IDENTITY);
  const quads = await graphsUnder(opened.adapter, opened.fixture);
  const expected = [...new Set(quads.filter(x => x.g !== readGraph && matchesGraphNameTest(membership, x.g)).map(x => x.t))].sort();
  const actual = [...new Set(quads.filter(x => x.g === readGraph).map(x => x.t))].sort();
  expect(actual, `${after}: ${readGraph}`).toEqual(expected);
  expect(await checkReadGraph(opened.store, readGraph, 'full'), after).toMatchObject({ outcome: 'consistent' });
  return actual;
}

/** One update a test can hold back: the adapter's own `update`, called after `onUpdate` sees the text. */
function watchUpdates(adapter: TripleStore): { onUpdate?: (sparql: string) => void } {
  const watch: { onUpdate?: (sparql: string) => void } = {};
  const update = adapter.update!.bind(adapter);
  adapter.update = (sparql, options) => { watch.onUpdate?.(sparql); return update(sparql, options); };
  return watch;
}

/**
 * Builder-level qualification rows on one engine, through its production adapter under the read-graph
 * layer: a build that a newer dirty mark overtakes, and registrations that change a read graph's
 * membership after its data exists. Each ends with the read graph equal to its members, as the full
 * check of #3809 and a direct comparison both say.
 */
export function readGraphBuilderQualificationSuite(backend: 'oxigraph' | 'blazegraph') {
  describe(`read-graph builder qualification (${backend})`, () => {
    let manager: BlazegraphNamespaceManager | undefined;
    let handles: Awaited<ReturnType<BlazegraphNamespaceManager['acquireMany']>> | undefined;
    let shared: { readonly url: string } | undefined;
    const run = `qualb${randomUUID().slice(0, 8)}`;
    let sequence = 0;

    beforeAll(async () => {
      if (backend !== 'blazegraph') return;
      if (!process.env.BLAZEGRAPH_TEST_URL) throw new Error('The live Blazegraph lane requires BLAZEGRAPH_TEST_URL');
      manager = new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(process.env.BLAZEGRAPH_TEST_URL) });
      handles = await manager.acquireMany([`read-graph-builder-qualification-${randomUUID()}`]);
      shared = { url: handles[0]!.sparqlUrl };
    }, 60_000);
    afterAll(async () => {
      if (manager && handles) await manager.disposeAll(handles);
    }, 60_000);

    /**
     * A fresh context graph over a fresh embedded store, or over the shared Blazegraph namespace. `generic` takes away
     * the adapter's read by position, as an endpoint behind the generic SPARQL adapter has none.
     */
    const open = async (generic = false) => {
      const fixture = layerFixture(`${run}-${sequence += 1}`);
      const adapter: TripleStore = shared ? new BlazegraphStore(shared.url, { timeout: 120_000 }) : new OxigraphStore();
      if (generic) {
        const { memberPages: _, ...capabilities } = readGraphCapabilitiesOf(adapter)!;
        Object.defineProperty(adapter, 'readGraphCapabilities', { value: capabilities });
      }
      const config: TripleStoreConfig = shared ? { backend: 'blazegraph', options: { url: shared.url } } : { backend: 'oxigraph' };
      const watch = watchUpdates(adapter);
      const layer = wrapReadGraphLayer(adapter, { ...config, readGraphs: { workingMemoryIdentity: IDENTITY } });
      const store = guardReadGraphPartition(layer);
      const context: ReadGraphJobContext = { store, batching: { graphsPerBatch: 1, maxGraphsPerBatch: 1, pauseRatio: 0.5 } };
      return { fixture, adapter, watch, layer, store, context, close: () => adapter.close() };
    };


    it('ends a build that a newer dirty mark overtakes, lands nothing of it later, and rebuilds to its members', async () => {
      const opened = await open();
      const { fixture, adapter, watch, context } = opened;
      try {
        await adapter.insert([...fixture.facts, ...memberData(fixture)]);
        const [vm] = fixture.keys as [ReadGraphKey];
        await expectOvertakenBuild({
          adapter, layer: opened.layer, context, key: vm, nonMemberGraph: fixture.graphs[9]!,
          watchUpdate: (hook) => { watch.onUpdate = hook; },
          expectMembers: async (after) => { await expectEqualToMembers(opened, vm, fixture.registry, after); },
        });
      } finally { await opened.close(); }
    }, 180_000);

    it('copies members past the copy budget in bounded operations, through deletes between windows, to its members', async () => {
      const opened = await open();
      const { fixture, adapter, store } = opened;
      try {
        const [vm] = fixture.keys as [ReadGraphKey];
        const readGraph = readGraphIri(vm);
        const budget = 10;
        // The root graph, a member each build copies on its own, holds 60 plain triples, two with a blank node and a
        // subject of 26 triples that no window holds whole, with literals of every kind; six more member graphs hold four
        // triples each, and the fixture's graphs three each.
        const root = fixture.root;
        const listed = Array.from({ length: 6 }, (_, i) => `${root}/_verifiable_memory/${AGENT}/page${i}`);
        await adapter.insert([
          ...fixture.facts, ...memberData(fixture),
          ...Array.from({ length: 57 }, (_, i) => q(`urn:s:big${i}`, `"b${i}"`, root)),
          { subject: '_:held', predicate: 'urn:p:blank', object: '"blank"', graph: root },
          { subject: 'urn:s:holder', predicate: 'urn:p:blank', object: '_:held', graph: root },
          ...Array.from({ length: 12 }, (_, i) => ({ subject: 'urn:s:heavy', predicate: 'urn:p:h1', object: LITERALS[i % 4]!(i), graph: root })),
          ...Array.from({ length: 12 }, (_, i) => ({ subject: 'urn:s:heavy', predicate: 'urn:p:h2', object: `urn:o:h${i}`, graph: root })),
          { subject: 'urn:s:heavy', predicate: 'urn:p:h2', object: '_:part', graph: root },
          { subject: '_:part', predicate: 'urn:p:h3', object: '"inner"', graph: root },
          ...listed.flatMap((graph, i) => Array.from({ length: 4 }, (_, j) => q(`urn:s:l${i}-${j}`, `"l${j}"`, graph))),
        ]);

        // Below the layer, count what each copy operation names as it is sent. After the first window of each start of
        // the root graph's copy, a write through the layer deletes a triple of that window. Between two holds it moves
        // the next window's start, so the copy starts over, and copies again what it copied; the third start copies in
        // one hold, which the write waits for.
        const firstWindowReads = new Set((['offset', 'slice'] as const).map((form) => readGraphMemberPageQuery(root, { offset: 0, limit: budget }, form)));
        let firstWindow: Array<Record<string, string>> | undefined;
        const query = adapter.query.bind(adapter);
        adapter.query = async (sparql, options) => {
          const result = await query(sparql, options);
          if (firstWindowReads.has(sparql) && result.type === 'bindings') firstWindow = result.bindings;
          return result;
        };
        // A write is queued for the read graph's lock once the layer asks for it, after its own reads.
        const locks = opened.layer.runtime.locks;
        const withLocks = locks.withLocks.bind(locks);
        let queued: (() => void) | undefined;
        locks.withLocks = (readGraphs, work) => {
          const names = [...readGraphs];
          const held = withLocks(names, work);
          if (queued && names.includes(readGraph)) { queued(); queued = undefined; }
          return held;
        };
        const queue = async (write: () => Promise<unknown>) => {
          const asked = new Promise<void>((resolve) => { queued = resolve; });
          writes.push(write());
          await asked;
        };
        const named: number[] = [];
        const writes: Promise<unknown>[] = [];
        let starts = 0;
        const update = adapter.update!.bind(adapter);
        adapter.update = async (sparql, options) => {
          if (!sparql.startsWith(`INSERT { GRAPH <${readGraph}> { ?s ?p ?o } }`)) return update(sparql, options);
          named.push(await namedByCopy(query, sparql));
          await update(sparql, options);
          if (firstWindow !== undefined && (starts += 1) <= 3) {
            const plain = firstWindow.find((row) => row.s!.startsWith('urn:s:') && row.s !== 'urn:s:holder' && !row.o!.startsWith('_:'))!;
            firstWindow = undefined;
            await queue(() => store.delete([{ subject: plain.s!, predicate: plain.p!, object: plain.o!, graph: root }]));
            await queue(() => store.insert([q(`urn:s:late${starts}`, '"late"', listed[0]!)]));
          }
        };
        const context: ReadGraphJobContext = { store, batching: { graphsPerBatch: 8, maxGraphsPerBatch: 8, triplesPerCopy: budget, pauseRatio: 0 } };
        expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        await Promise.all(writes);
        expect(starts).toBe(3);
        expect(Math.max(...named)).toBeLessThanOrEqual(budget);
        expect(named.length).toBeGreaterThan(12);
        const held = await expectEqualToMembers(opened, vm, fixture.registry, 'after a build in windows');
        expect(held).toContain('urn:s:holder urn:p:blank ' + held.find((triple) => triple.endsWith(' urn:p:blank "blank"'))!.split(' ')[0]);
        expect(held.filter((triple) => triple.startsWith('urn:s:late'))).toHaveLength(3);
      } finally { await opened.close(); }
    }, 180_000);

    it('copies a member graph past the copy budget whole where the adapter knows of no read by position that keeps its pages', async () => {
      const opened = await open(true);
      const { fixture, adapter, store } = opened;
      try {
        const [vm] = fixture.keys as [ReadGraphKey];
        const readGraph = readGraphIri(vm);
        const budget = 10;
        await adapter.insert([...fixture.facts, ...memberData(fixture), ...Array.from({ length: 40 }, (_, i) => q(`urn:s:big${i}`, `"b${i}"`, fixture.root))]);
        // Pages read in an order of their own: a page of more than one triple past the first holds as many triples as it
        // should, but the first page's, while a read of one triple stays where it is. A copy in windows of these pages
        // would pass each check at a window's edges, copy the first page's subjects only, and publish the rest missing.
        const query = adapter.query.bind(adapter);
        const pages: string[] = [];
        adapter.query = async (sparql, options) => {
          const page = /^(SELECT \?s \?p \?o WHERE \{ GRAPH <[^>]+> \{ \?s \?p \?o \} \}) OFFSET \d+ LIMIT (\d+)$/.exec(sparql);
          if (page === null || page[2] === '1') return query(sparql, options);
          pages.push(sparql);
          const read = await query(sparql, options);
          return read.type === 'bindings' ? query(`${page[1]} LIMIT ${read.bindings.length}`, options) : read;
        };
        const named: number[] = [];
        const update = adapter.update!.bind(adapter);
        adapter.update = async (sparql, options) => {
          if (sparql.startsWith(`INSERT { GRAPH <${readGraph}> { ?s ?p ?o } }`)) named.push(await namedByCopy(query, sparql));
          return update(sparql, options);
        };
        const context: ReadGraphJobContext = { store, batching: { graphsPerBatch: 8, maxGraphsPerBatch: 8, triplesPerCopy: budget, pauseRatio: 0 } };
        expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        const held = await expectEqualToMembers(opened, vm, fixture.registry, 'after a build that copied a graph whole');
        expect(held.filter((triple) => triple.startsWith('urn:s:big'))).toHaveLength(40);
        expect(pages).toEqual([]);
        expect(Math.max(...named)).toBeGreaterThan(budget);
      } finally { await opened.close(); }
    }, 180_000);

    it('copies blank-node triples past the copy budget under keys it halves until each copy fits', async () => {
      const opened = await open();
      const { fixture, adapter, store } = opened;
      try {
        const [vm] = fixture.keys as [ReadGraphKey];
        const readGraph = readGraphIri(vm);
        const budget = 10;
        // Ten blank nodes with a triple under each of three predicates: the keys of a window that holds one name 30
        // triples, which the job halves to one predicate a copy. Twenty plain triples put the root over the budget.
        await adapter.insert([
          ...fixture.facts, ...memberData(fixture),
          ...Array.from({ length: 20 }, (_, i) => q(`urn:s:plain${i}`, `"p${i}"`, fixture.root)),
          ...Array.from({ length: 10 }, (_, i) => ['urn:p:b0', 'urn:p:b1', 'urn:p:b2'].map((predicate) => ({ subject: `_:n${i}`, predicate, object: `"n${i}"`, graph: fixture.root }))).flat(),
        ]);
        // The counts of keys for blank-node subjects: one over the budget is a part the job halved.
        const counted: number[] = [];
        const query = adapter.query.bind(adapter);
        adapter.query = async (sparql, options) => {
          const result = await query(sparql, options);
          if (sparql.includes('COUNT(*)') && sparql.includes('isBlank(?s)') && result.type === 'bindings') counted.push(Number(/^"?(\d+)/.exec(result.bindings[0]!.n!)![1]));
          return result;
        };
        // What each copy operation names, counted as it is sent.
        const named: number[] = [];
        const update = adapter.update!.bind(adapter);
        adapter.update = async (sparql, options) => {
          if (sparql.startsWith(`INSERT { GRAPH <${readGraph}> { ?s ?p ?o } }`)) named.push(await namedByCopy(query, sparql));
          return update(sparql, options);
        };
        const context: ReadGraphJobContext = { store, batching: { graphsPerBatch: 8, maxGraphsPerBatch: 8, triplesPerCopy: budget, pauseRatio: 0 } };
        expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        expect(Math.max(...counted)).toBeGreaterThan(budget);
        expect(Math.max(...named)).toBeLessThanOrEqual(budget);
        expect(named.filter((n) => n > 0).length).toBeGreaterThanOrEqual(3);
        const held = await expectEqualToMembers(opened, vm, fixture.registry, 'after a build of blank-node triples in windows');
        expect(held.filter((triple) => / urn:p:b\d /.test(triple))).toHaveLength(30);
      } finally { await opened.close(); }
    }, 180_000);

    it('ends a build when one key of blank-node triples names more than one copy may move', async () => {
      const opened = await open();
      const { fixture, adapter, store } = opened;
      try {
        const [vm] = fixture.keys as [ReadGraphKey];
        await adapter.insert([
          ...fixture.facts, ...memberData(fixture),
          ...Array.from({ length: 20 }, (_, i) => q(`urn:s:plain${i}`, `"p${i}"`, fixture.root)),
          ...Array.from({ length: 11 }, (_, i) => ({ subject: `_:n${i}`, predicate: 'urn:p:b0', object: `"n${i}"`, graph: fixture.root })),
        ]);
        const context: ReadGraphJobContext = { store, batching: { graphsPerBatch: 8, maxGraphsPerBatch: 8, triplesPerCopy: 10, pauseRatio: 0 } };
        await expect(buildReadGraph(context, vm)).rejects.toThrow(/more than 10 triples that blank nodes keep under one key/);
        expect((await readStoredReadGraphRow(adapter, readGraphIri(vm))).row?.state).not.toBe('ready');
      } finally { await opened.close(); }
    }, 180_000);

    it('takes a sub-graph registered after its data exists into the whole read graph at the rebuild', async () => {
      const opened = await open();
      const { fixture, adapter, layer, store, context } = opened;
      try {
        const withoutCode: ReadGraphRegistrySnapshot = { ...fixture.registry, subGraphNames: [] };
        // The data of `code` is there, and only the child context graph is registered.
        await adapter.insert([...fixture.facts.filter(fact => fact.graph !== `${fixture.root}/_meta`), ...memberData(fixture)]);
        const [vm] = fixture.keys as [ReadGraphKey];
        const { wholeVm } = fixture.readGraphs;
        expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        const before = await expectEqualToMembers(opened, vm, withoutCode, 'before the registration');
        // Registering `code` through the layer marks the read graph whose membership it changes dirty.
        await store.insert(subGraphFacts(fixture, 'code'));
        expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('dirty');
        expect(await readStoredReadGraphRow(adapter, wholeVm)).toMatchObject({ row: { state: 'dirty' } });
        expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        const after = await expectEqualToMembers(opened, vm, fixture.registry, 'after the registration');
        expect(after.length).toBeGreaterThan(before.length);
      } finally { await opened.close(); }
    }, 180_000);

    it('takes a sub-graph that becomes a child context graph out of its parent at the rebuild', async () => {
      const opened = await open();
      const { fixture, adapter, layer, store, context } = opened;
      try {
        // `kid` starts as a sub-graph of the context graph, so its graphs are members.
        const kidAsSubGraph: ReadGraphRegistrySnapshot = { ...fixture.registry, subGraphNames: ['code', 'kid'], childContextGraphRoots: [] };
        await adapter.insert([...fixture.facts.filter(fact => fact.graph === `${fixture.root}/_meta`), ...subGraphFacts(fixture, 'kid'), ...memberData(fixture)]);
        const [vm] = fixture.keys as [ReadGraphKey];
        const { wholeVm } = fixture.readGraphs;
        expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        const before = await expectEqualToMembers(opened, vm, kidAsSubGraph, 'while kid is a sub-graph');
        // Registering `kid` as a child context graph takes its graphs out of the parent's read graph.
        await store.insert([childFact(fixture, 'kid')]);
        expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('dirty');
        expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        const asChild: ReadGraphRegistrySnapshot = { ...kidAsSubGraph, childContextGraphRoots: [`${fixture.root}/kid`] };
        const after = await expectEqualToMembers(opened, vm, asChild, 'once kid is a child context graph');
        expect(after.length).toBeLessThan(before.length);
      } finally { await opened.close(); }
    }, 180_000);
  });
}
