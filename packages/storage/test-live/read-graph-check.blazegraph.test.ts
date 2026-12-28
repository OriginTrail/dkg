import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';
import { BlazegraphNamespaceManager, blazegraphNamespaceApiUrlFromSparqlEndpoint } from '../src/blazegraph-namespace-manager.js';
import { checkReadGraph, type ReadGraphCheckOptions } from '../src/read-graph/check.js';
import { readGraphStateCompareAndSet } from '../src/read-graph/state.js';
import type { TripleStoreConfig } from '../src/triple-store-composition.js';
import type { Quad, TripleStore } from '../src/triple-store.js';
import { readGraphCheckConformance } from '../test/helpers/read-graph-check-conformance.js';
import { AGENT, layerFixture, layeredStore, readyRow } from '../test/helpers/read-graph-layer-conformance.js';

readGraphCheckConformance('blazegraph');

/**
 * The checks of a read graph with a large root member graph: as many triples
 * as DKG_READ_GRAPH_CHECK_SCALE_TRIPLES says (100,000 unless set), a member
 * graph with a copy of a tenth of them, and another with 60% as many triples,
 * all of one subject. The checks count joins, and run an anti-join, which
 * Blazegraph runs by holding its outer side in memory, only over the head of
 * a sampled subject, of at most 50,000 triples. Set to 1,000,000 against a
 * server with a 256 MB heap, the checks run in it.
 */
describe('read-graph checks of a large member graph (blazegraph)', () => {
  const triples = Number(process.env.DKG_READ_GRAPH_CHECK_SCALE_TRIPLES ?? 100_000);
  const hubTriples = Math.floor(triples * 0.6);
  const HEAD = 50_000;
  // Generous: a large run on a small heap takes minutes; the default takes seconds.
  const TIMEOUT = 900_000;
  let manager: BlazegraphNamespaceManager | undefined;
  let handles: Awaited<ReturnType<BlazegraphNamespaceManager['acquireMany']>> | undefined;
  let adapter: BlazegraphStore;
  let store: TripleStore;
  let layer: Awaited<ReturnType<typeof layeredStore>>['layer'];
  let readGraph: string;
  let root: string;
  let hub: string;
  const alerts: string[] = [];

  beforeAll(async () => {
    if (!process.env.BLAZEGRAPH_TEST_URL) throw new Error('The live Blazegraph lane requires BLAZEGRAPH_TEST_URL');
    manager = new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(process.env.BLAZEGRAPH_TEST_URL) });
    handles = await manager.acquireMany([`read-graph-check-scale-${randomUUID()}`]);
    const url = handles[0]!.sparqlUrl;
    adapter = new BlazegraphStore(url, { timeout: 300_000 });
    const fixture = layerFixture(`check-scale-${randomUUID().slice(0, 8)}`);
    ({ layer, store } = await layeredStore(adapter, { backend: 'blazegraph', options: { url } } as TripleStoreConfig, fixture));
    readGraph = fixture.readGraphs.wholeVm;
    root = fixture.root;
    hub = `${root}/_verifiable_memory/${AGENT}/9`;
    // Below the layer, as a finished build leaves them: each triple in its member graph and in the read graph.
    let batch: Quad[] = [];
    const add = async (subject: string, predicate: string, object: string, graph: string) => {
      batch.push({ subject, predicate, object, graph }, { subject, predicate, object, graph: readGraph });
      if (batch.length >= 20_000) {
        await adapter.insert(batch);
        batch = [];
      }
    };
    for (let i = 0; i < triples; i += 1) await add(`urn:scale:s${Math.floor(i / 10)}`, `urn:scale:p${i % 10}`, `"made-up value ${i}"`, root);
    // A member graph after the root in code-point order with a copy of the root's first tenth: its triples an earlier member holds.
    for (let i = 0; i < triples / 10; i += 1) await add(`urn:scale:s${Math.floor(i / 10)}`, `urn:scale:p${i % 10}`, `"made-up value ${i}"`, `${root}/_verifiable_memory/${AGENT}/8`);
    for (let i = 0; i < hubTriples; i += 1) await add('urn:scale:hub', `urn:scale:q${i}`, `"made-up hub value ${i}"`, hub);
    await adapter.insert(batch);
    await adapter.update!(readGraphStateCompareAndSet(undefined, readyRow(readGraph)));
  }, TIMEOUT);

  afterAll(async () => {
    await adapter?.close();
    if (manager && handles) await manager.disposeAll(handles);
  }, 120_000);

  /** Run a check, with the queries it sent. */
  async function check(mode: 'sampled' | 'full', options: ReadGraphCheckOptions = {}) {
    const sent = vi.spyOn(adapter, 'query');
    try {
      const result = await checkReadGraph(store, readGraph, mode, { sampleGraphs: 100, alert: (message) => alerts.push(message), ...options });
      return { result, queries: sent.mock.calls.map(([sparql]) => sparql) };
    } finally {
      sent.mockRestore();
    }
  }

  /** No read by position, and no anti-join but over the head of a subject, of at most HEAD triples, which Blazegraph reads first. */
  function expectBounded(queries: readonly string[]) {
    expect(queries.filter((sparql) => /OFFSET|bigdata\.com\/rdf#slice|MINUS/.test(sparql))).toEqual([]);
    const head = /\{ SELECT \?p \?o WHERE \{ GRAPH <[^>]+> \{ <[^>]+> \?p \?o \} \} LIMIT (\d+) \} <http:\/\/www\.bigdata\.com\/queryHints#Prior> <http:\/\/www\.bigdata\.com\/queryHints#runFirst> true \.\n {4}FILTER NOT EXISTS /;
    for (const sparql of queries.filter((query) => query.includes('NOT EXISTS'))) {
      expect(sparql).toMatch(head);
      expect(Number(head.exec(sparql)![1])).toBeLessThanOrEqual(HEAD);
    }
  }

  /** The read graph back to ready at a new generation after a check marked it dirty, as a rebuild leaves it. */
  async function ready() {
    const row = layer.runtime.mirror.get(readGraph)!;
    if (row.state === 'ready') return;
    const next = readyRow(readGraph, row.generation + 1);
    await adapter.update!(readGraphStateCompareAndSet(row, next));
    layer.runtime.mirror.set(next);
  }

  it('finds the read graph consistent with a full check that counts joins over every member graph', async () => {
    const { result, queries } = await check('full');
    expect(result).toEqual({ readGraph, mode: 'full', outcome: 'consistent' });
    expectBounded(queries);
    // The root graph is counted twice: its triples the read graph holds, and its triples an earlier member holds.
    expect(queries.filter((sparql) => sparql.includes(`GRAPH <${root}> { ?s ?p ?o } GRAPH <${readGraph}> { ?s ?p ?o }`))).toHaveLength(1);
    expect(queries.filter((sparql) => sparql.includes(`SELECT DISTINCT ?s ?p ?o WHERE {\n    GRAPH <${root}> { ?s ?p ?o }`))).toHaveLength(1);
    expect(alerts).toEqual([]);
  }, TIMEOUT);

  it('finds it consistent with a sampled check that probes the subject of the other member graph on a head', async () => {
    const { result, queries } = await check('sampled');
    expect(result).toEqual({ readGraph, mode: 'sampled', outcome: 'consistent' });
    expectBounded(queries);
    // The subject is probed once for its member graph, and again if the read graph's own sample of rows holds it.
    const hubProbes = queries.filter((sparql) => sparql.includes(`GRAPH <${readGraph}> { <urn:scale:hub> ?p ?o } } LIMIT ${HEAD} }`)).length;
    expect([1, 2]).toContain(hubProbes);
    expect(alerts).toEqual([]);
  }, TIMEOUT);

  it('finds a triple only the read graph holds: the full check anywhere, the sampled check in the head of its subject', async () => {
    const before = alerts.length;
    // Lost below the layer from the only member graph that held it. Blazegraph orders a subject's triples by when their
    // terms were first written: this one's predicate was the subject's first, so the head reads it.
    const early: Quad = { subject: 'urn:scale:hub', predicate: 'urn:scale:q0', object: '"made-up hub value 0"', graph: hub };
    await adapter.delete([early]);
    try {
      const sampled = await check('sampled');
      expect(sampled.result).toEqual({ readGraph, mode: 'sampled', outcome: 'mismatch', direction: 'unheld' });
      expectBounded(sampled.queries);
      await ready();
      expect((await check('full')).result).toEqual({ readGraph, mode: 'full', outcome: 'mismatch', direction: 'unheld' });
    } finally {
      await adapter.insert([early]);
      await ready();
    }
    // Only in the read graph, with a predicate written last: past the head of a subject with more triples than it.
    const ghost: Quad = { subject: 'urn:scale:hub', predicate: 'urn:scale:ghost', object: '"only in the read graph"', graph: readGraph };
    await adapter.insert([ghost]);
    try {
      const full = await check('full');
      expect(full.result).toEqual({ readGraph, mode: 'full', outcome: 'mismatch', direction: 'unheld' });
      expectBounded(full.queries);
      await ready();
      expect((await check('sampled')).result.outcome).toBe(hubTriples >= HEAD ? 'consistent' : 'mismatch');
    } finally {
      await adapter.delete([ghost]);
      await ready();
    }
    expect(alerts.length - before).toBe(hubTriples >= HEAD ? 3 : 4);
  }, TIMEOUT);

  it('finds a triple of the root graph that the read graph lacks, by count and by sample', async () => {
    const before = alerts.length;
    const extra: Quad = { subject: `urn:scale:s${Math.floor(triples / 20)}`, predicate: 'urn:scale:extra', object: '"only in the root graph"', graph: root };
    await adapter.insert([extra]);
    try {
      const full = await check('full');
      expect(full.result).toEqual({ readGraph, mode: 'full', outcome: 'mismatch', direction: 'missing' });
      expectBounded(full.queries);
      await ready();
      const sampled = await check('sampled');
      expect(sampled.result).toEqual({ readGraph, mode: 'sampled', outcome: 'mismatch', direction: 'missing' });
      expectBounded(sampled.queries);
    } finally {
      await adapter.delete([extra]);
      await ready();
    }
    expect(alerts.length - before).toBe(2);
    expect((await check('full')).result.outcome).toBe('consistent');
  }, TIMEOUT);
});
