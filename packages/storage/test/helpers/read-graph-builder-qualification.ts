import { expectOvertakenBuild } from './read-graph-overtaken-build.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readGraphIri, type ReadGraphKey } from '@origintrail-official/dkg-core';
import { BlazegraphStore } from '../../src/adapters/blazegraph.js';
import { OxigraphStore } from '../../src/adapters/oxigraph.js';
import { BlazegraphNamespaceManager, blazegraphNamespaceApiUrlFromSparqlEndpoint } from '../../src/blazegraph-namespace-manager.js';
import { guardReadGraphPartition } from '../../src/read-graph-partition-store.js';
import { readGraphCapabilitiesOf, streamingAdapterOf, type ReadGraphStreamingAdapter, type SelectRowStream } from '../../src/read-graph/adapter-contract.js';
import { checkReadGraph } from '../../src/read-graph/check.js';
import { matchesGraphNameTest, readGraphMembership, workingMemoryIdentityRule, type ReadGraphRegistrySnapshot } from '../../src/read-graph/membership.js';
import { wrapReadGraphLayer } from '../../src/read-graph/read-graph-store.js';
import { buildReadGraph, readStoredReadGraphRow, type ReadGraphJobContext } from '../../src/read-graph/rebuild.js';
import { readGraphHeldTripleCount, readGraphMemberPageQuery, readGraphMemberStreamQuery } from '../../src/read-graph/statements.js';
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

/**
 * Give an adapter without a streamed read one, as Blazegraph declares it (`memberPages: 'stream'`): the answer of one
 * query, handed out a batch at a time as the reader takes it.
 */
export function streamAsBlazegraphDoes(adapter: TripleStore): void {
  Object.defineProperty(adapter, 'readGraphCapabilities', { value: { ...readGraphCapabilitiesOf(adapter)!, memberPages: 'stream' } });
  const streaming: ReadGraphStreamingAdapter = {
    async streamSelect(sparql, options) {
      const result = await adapter.query(sparql, options);
      const rows = result.type === 'bindings' ? result.bindings : [];
      let stopped = false;
      return {
        async read(size, consume) {
          for (let at = 0; at < rows.length && !stopped; at += size) await consume(rows.slice(at, at + size));
          return rows.length;
        },
        async cancel() { stopped = true; },
      };
    },
    async longSelect(sparql, options) {
      const result = await adapter.query(sparql, options);
      if (result.type !== 'bindings') throw new Error('A SELECT expected bindings');
      return result;
    },
  };
  Object.assign(adapter, streaming);
}

/**
 * Make the next `times` streamed reads of `graph` stop after `rows` rows, handed out five at a time as the copy takes
 * them: by breaking off, as a store closes a read that waited too long, or by ending as if the graph ended there.
 * Counts the reads, and those stopped from outside.
 */
function interruptReads(adapter: TripleStore, graph: string, rows: number, times: number, how: 'break' | 'cut') {
  const seen = { reads: 0, cancelled: 0 };
  const streamSelect = streamingAdapterOf(adapter)!.streamSelect.bind(adapter);
  let left = times;
  (adapter as TripleStore & ReadGraphStreamingAdapter).streamSelect = async (sparql, options) => {
    const stream = await streamSelect(sparql, options);
    if (sparql !== readGraphMemberStreamQuery(graph)) return stream;
    seen.reads += 1;
    const cancel = async () => { seen.cancelled += 1; await stream.cancel(); };
    if (left === 0) return { read: (size, consume) => stream.read(size, consume), cancel };
    left -= 1;
    const stop = new Error('stopped by the test');
    const interrupted: SelectRowStream = {
      async read(size, consume) {
        let handed = 0;
        try {
          await stream.read(size, async (batch) => {
            for (let at = 0; at < batch.length; at += 5) {
              const part = batch.slice(at, at + Math.min(5, rows - handed));
              if (part.length === 0) throw stop;
              handed += part.length;
              await consume(part);
            }
          });
        } catch (error) {
          if (error !== stop) throw error;
          if (how === 'break') throw new TypeError('terminated', { cause: new Error('other side closed') });
        }
        return handed;
      },
      cancel,
    };
    return interrupted;
  };
  return seen;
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
     * A fresh context graph over a fresh embedded store, or over the shared Blazegraph namespace. How a build reads a
     * member graph to take windows from: as the adapter declares (`own`); not at all, as behind the generic SPARQL
     * adapter (`generic`); or in one streamed read, as Blazegraph does (`streamed`), which the embedded store is given.
     */
    const open = async (reads: 'own' | 'generic' | 'streamed' = 'own') => {
      const fixture = layerFixture(`${run}-${sequence += 1}`);
      const adapter: TripleStore = shared ? new BlazegraphStore(shared.url, { timeout: 120_000 }) : new OxigraphStore();
      if (reads === 'generic') {
        const { memberPages: _, ...capabilities } = readGraphCapabilitiesOf(adapter)!;
        Object.defineProperty(adapter, 'readGraphCapabilities', { value: capabilities });
      }
      if (reads === 'streamed' && streamingAdapterOf(adapter) === undefined) streamAsBlazegraphDoes(adapter);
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
        // the root graph's copy, a write through the layer deletes a triple of that window. A copy by pages: between two
        // holds it moves the next window's start, so the copy starts over, and copies again what it copied; the third
        // start copies in one hold, which the write waits for. A copy from one streamed read (Blazegraph) has no start to
        // move: it goes on, and its copies leave out the triple the write removed.
        const streaming = streamingAdapterOf(adapter);
        const firstWindowRead = readGraphMemberPageQuery(root, { offset: 0, limit: budget });
        let firstWindow: Array<Record<string, string>> | undefined;
        const query = adapter.query.bind(adapter);
        adapter.query = async (sparql, options) => {
          const result = await query(sparql, options);
          if (sparql === firstWindowRead && result.type === 'bindings') firstWindow = result.bindings;
          return result;
        };
        if (streaming) {
          const streamSelect = streaming.streamSelect.bind(adapter);
          (adapter as TripleStore & ReadGraphStreamingAdapter).streamSelect = async (sparql, options) => {
            const stream = await streamSelect(sparql, options);
            const first: Array<Record<string, string>> = [];
            return {
              read: (size, consume) => stream.read(size, async (rows) => {
                if (sparql === readGraphMemberStreamQuery(root) && first.length < budget) {
                  first.push(...rows);
                  if (first.length >= budget) firstWindow = first.slice(0, budget);
                }
                await consume(rows);
              }),
              cancel: () => stream.cancel(),
            };
          };
        }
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
        expect(starts).toBe(streaming ? 1 : 3);
        expect(Math.max(...named)).toBeLessThanOrEqual(budget);
        expect(named.length).toBeGreaterThan(12);
        const held = await expectEqualToMembers(opened, vm, fixture.registry, 'after a build in windows');
        expect(held).toContain('urn:s:holder urn:p:blank ' + held.find((triple) => triple.endsWith(' urn:p:blank "blank"'))!.split(' ')[0]);
        expect(held.filter((triple) => triple.startsWith('urn:s:late'))).toHaveLength(starts);
      } finally { await opened.close(); }
    }, 180_000);

    it.each(backend === 'oxigraph' ? ['own', 'streamed'] as const : ['own'] as const)('copies a member graph in windows to its members while graphs that sort before it change (%s read)', async (reads) => {
      const opened = await open(reads);
      const { fixture, adapter, store } = opened;
      try {
        const [vm] = fixture.keys as [ReadGraphKey];
        const readGraph = readGraphIri(vm);
        const budget = 10;
        // A graph outside every read graph, and the read graph's own name, are written before the member, so both sort
        // before it in an index ordered by graph. Each copy into the read graph, and each write to the other graph
        // between windows, moves where the member's triples start in that index. Each triple has a subject of its own,
        // so no key of a subject covers a triple that a window left out.
        const older = `urn:test:older:${randomUUID()}`;
        await adapter.insert([
          ...Array.from({ length: 6 }, (_, i) => q(`urn:s:older${i}`, `"o${i}"`, older)),
          { subject: 'urn:s:names', predicate: 'urn:p:names', object: readGraph, graph: older },
        ]);
        await adapter.insert([...fixture.facts, ...memberData(fixture), ...Array.from({ length: 40 }, (_, i) => q(`urn:s:wide${i}`, `"w${i}"`, fixture.root))]);
        const query = adapter.query.bind(adapter);
        const named: number[] = [];
        let copies = 0;
        const update = adapter.update!.bind(adapter);
        adapter.update = async (sparql, options) => {
          if (!sparql.startsWith(`INSERT { GRAPH <${readGraph}> { ?s ?p ?o } }`)) return update(sparql, options);
          named.push(await namedByCopy(query, sparql));
          await update(sparql, options);
          // Between windows, another writer adds to the other graph, then takes more away.
          copies += 1;
          if (copies <= 2) await adapter.insert(Array.from({ length: 3 }, (_, i) => q(`urn:s:later${copies}-${i}`, '"later"', older)));
          else if (copies <= 4) await adapter.delete(Array.from({ length: 3 }, (_, i) => q(`urn:s:older${(copies - 3) * 3 + i}`, `"o${(copies - 3) * 3 + i}"`, older)));
        };
        const context: ReadGraphJobContext = { store, batching: { graphsPerBatch: 8, maxGraphsPerBatch: 8, triplesPerCopy: budget, pauseRatio: 0 } };
        expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        expect(copies).toBeGreaterThan(4);
        const held = await expectEqualToMembers(opened, vm, fixture.registry, 'after a build in windows while graphs before the member changed');
        expect(held.filter((triple) => triple.startsWith('urn:s:wide'))).toHaveLength(40);
        expect(Math.max(...named)).toBeLessThanOrEqual(budget);
      } finally { await opened.close(); }
    }, 180_000);

    /**
     * The fixture with 60 more triples in its root graph, 63 in all, each with a subject of its own: a build copies it in
     * seven windows of ten, one copy each. Counts the copies into the read graph, and those of the root graph.
     */
    const streamedRoot = async () => {
      const opened = await open('streamed');
      const { fixture, adapter } = opened;
      const [vm] = fixture.keys as [ReadGraphKey];
      const readGraph = readGraphIri(vm);
      await adapter.insert([...fixture.facts, ...memberData(fixture), ...Array.from({ length: 60 }, (_, i) => q(`urn:s:row${i}`, `"r${i}"`, fixture.root))]);
      const counted = { root: 0, named: [] as number[] };
      const query = adapter.query.bind(adapter);
      const update = adapter.update!.bind(adapter);
      adapter.update = async (sparql, options) => {
        if (sparql.startsWith(`INSERT { GRAPH <${readGraph}> { ?s ?p ?o } }`)) {
          counted.named.push(await namedByCopy(query, sparql));
          if (sparql.includes(`GRAPH <${fixture.root}> { ?s ?p ?o }`)) counted.root += 1;
        }
        return update(sparql, options);
      };
      const context: ReadGraphJobContext = { store: opened.store, batching: { graphsPerBatch: 8, maxGraphsPerBatch: 8, triplesPerCopy: 10, pauseRatio: 0 } };
      return { opened, vm, readGraph, counted, context };
    };

    it('reads a member graph again when its streamed read breaks off, and leaves out what it copied before', async () => {
      const { opened, vm, counted, context } = await streamedRoot();
      try {
        // The read breaks off after 35 rows: the copy has copied three windows, and breaks off at the fourth.
        const reads = interruptReads(opened.adapter, opened.fixture.root, 35, 1, 'break');
        expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        expect(reads.reads).toBe(2);
        // Seven windows, one copy each: the second read leaves out the three the first one copied.
        expect(counted.root).toBe(7);
        expect(Math.max(...counted.named)).toBeLessThanOrEqual(10);
        await expectEqualToMembers(opened, vm, opened.fixture.registry, 'after a streamed read broke off');
      } finally { await opened.close(); }
    }, 180_000);

    it('ends a build when its streamed read breaks off again and again before any copy', async () => {
      const { opened, vm, context } = await streamedRoot();
      try {
        const reads = interruptReads(opened.adapter, opened.fixture.root, 0, 10, 'break');
        await expect(buildReadGraph(context, vm)).rejects.toThrow(/broke off 3 times with no copy between/);
        expect(reads.reads).toBe(3);
        expect((await readStoredReadGraphRow(opened.adapter, readGraphIri(vm))).row?.state).not.toBe('ready');
      } finally { await opened.close(); }
    }, 180_000);

    it('starts a copy over when the read graph holds less of the member than it read, and ends the build after two starts', async () => {
      const { opened, vm, context } = await streamedRoot();
      try {
        // Each read ends early, as if the graph held 35 triples: the count at the end finds 28 missing.
        const reads = interruptReads(opened.adapter, opened.fixture.root, 35, 10, 'cut');
        await expect(buildReadGraph(context, vm)).rejects.toThrow(/left 28 of its 63 triples out of the read graph, in each of 2 starts/);
        expect(reads.reads).toBe(2);
      } finally { await opened.close(); }
    }, 180_000);

    it('stops its streamed read when the job ends before the end of the graph', async () => {
      const { opened, vm, counted, context } = await streamedRoot();
      try {
        const reads = interruptReads(opened.adapter, opened.fixture.root, 60, 0, 'break');
        const controller = new AbortController();
        const update = opened.adapter.update!.bind(opened.adapter);
        opened.adapter.update = async (sparql, options) => {
          await update(sparql, options);
          if (counted.root === 2) controller.abort(new Error('the job ends'));
        };
        const failure = await buildReadGraph({ ...context, signal: controller.signal }, vm).then(() => undefined, (error: unknown) => error);
        expect(failure).toBeInstanceOf(Error);
        expect(counted.root).toBe(2);
        expect(reads).toEqual({ reads: 1, cancelled: 1 });
      } finally { await opened.close(); }
    }, 180_000);

    it('ends a build whose adapter declares a streamed read it does not have', async () => {
      const opened = await open('streamed');
      const { fixture, adapter, store } = opened;
      try {
        const [vm] = fixture.keys as [ReadGraphKey];
        Object.defineProperty(adapter, 'streamSelect', { value: undefined });
        await adapter.insert([...fixture.facts, ...memberData(fixture), ...Array.from({ length: 20 }, (_, i) => q(`urn:s:big${i}`, `"b${i}"`, fixture.root))]);
        const context: ReadGraphJobContext = { store, batching: { graphsPerBatch: 8, maxGraphsPerBatch: 8, triplesPerCopy: 10, pauseRatio: 0 } };
        await expect(buildReadGraph(context, vm)).rejects.toThrow(/declares streamed reads of member graphs but has none/);
      } finally { await opened.close(); }
    }, 180_000);

    it('ends a copy from a streamed read with an ordinary count under the lock where the adapter has no long read', async () => {
      const opened = await open('streamed');
      const { fixture, adapter, store } = opened;
      try {
        const [vm] = fixture.keys as [ReadGraphKey];
        Object.defineProperty(adapter, 'longSelect', { value: undefined });
        await adapter.insert([...fixture.facts, ...memberData(fixture), ...Array.from({ length: 20 }, (_, i) => q(`urn:s:big${i}`, `"b${i}"`, fixture.root))]);
        const count = readGraphHeldTripleCount(readGraphIri(vm), fixture.root);
        const query = adapter.query.bind(adapter);
        const ended: string[] = [];
        let writing: Promise<unknown> | undefined;
        adapter.query = async (sparql, options) => {
          // The full check below sends the same count.
          if (sparql !== count || writing !== undefined) return query(sparql, options);
          // Hold the count until a write has asked for the same lock. Its
          // critical section must not start before the answer, even on a slow store.
          const locks = opened.layer.runtime.locks;
          const target = readGraphIri(vm);
          expect(locks.isLocked(target)).toBe(true);
          const take = locks.withLocks.bind(locks);
          let requested!: () => void;
          const queued = new Promise<void>(resolve => { requested = resolve; });
          locks.withLocks = (graphs, work) => {
            const names = [...graphs];
            if (!names.includes(target)) return take(names, work);
            locks.withLocks = take;
            const pending = take(names, () => {
              ended.push('dispatch');
              return work();
            });
            requested();
            return pending;
          };
          writing = store.insert([q('urn:s:meanwhile', '"meanwhile"', fixture.root)]).then(() => ended.push('write'));
          await Promise.race([queued, writing]);
          expect(ended).toEqual([]);
          const answer = await query(sparql, options);
          ended.push('count');
          return answer;
        };
        const context: ReadGraphJobContext = { store, batching: { graphsPerBatch: 8, maxGraphsPerBatch: 8, triplesPerCopy: 10, pauseRatio: 0 } };
        expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
        await writing;
        expect(ended).toEqual(['count', 'dispatch', 'write']);
        await expectEqualToMembers(opened, vm, fixture.registry, 'after a count under the lock');
      } finally { await opened.close(); }
    }, 180_000);

    it('copies a member graph past the copy budget whole where the adapter declares no read to take windows from', async () => {
      const opened = await open('generic');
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
