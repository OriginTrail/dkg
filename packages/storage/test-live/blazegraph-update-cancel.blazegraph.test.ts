import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';
import { BlazegraphNamespaceManager, blazegraphNamespaceApiUrlFromSparqlEndpoint } from '../src/blazegraph-namespace-manager.js';

/**
 * An update the client gives up on, on a live Blazegraph. Without a cancel, Blazegraph runs it to its end and
 * commits it, and every update after it waits on the store's one writer. The adapter cancels it by the ID it
 * carries (`src/adapters/blazegraph-update-cancel.ts`), so it never lands and the next update goes first.
 */
describe('a Blazegraph update its client gave up on (live)', () => {
  let manager: BlazegraphNamespaceManager | undefined;
  let handles: Awaited<ReturnType<BlazegraphNamespaceManager['acquireMany']>> | undefined;
  let url: string;

  beforeAll(async () => {
    if (!process.env.BLAZEGRAPH_TEST_URL) throw new Error('The live Blazegraph lane requires BLAZEGRAPH_TEST_URL');
    manager = new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(process.env.BLAZEGRAPH_TEST_URL) });
    handles = await manager.acquireMany([`update-cancel-${randomUUID()}`]);
    url = handles[0]!.sparqlUrl;
  }, 60_000);
  afterAll(async () => {
    if (manager && handles) await manager.disposeAll(handles);
  }, 60_000);

  async function fill(store: BlazegraphStore, graph: string, triples: number): Promise<void> {
    for (let at = 0; at < triples; at += 1_000) {
      const lines = Array.from({ length: Math.min(1_000, triples - at) }, (_, i) => `<urn:cancel:s${at + i}> <urn:cancel:p> "v${at + i}"`);
      await store.update(`INSERT DATA { GRAPH <${graph}> { ${lines.join(' . ')} } }`);
    }
  }

  async function holds(store: BlazegraphStore, graph: string): Promise<boolean> {
    const result = await store.query(`ASK { GRAPH <${graph}> { ?s ?p ?o } }`);
    if (result.type !== 'boolean') throw new Error('expected a boolean');
    return result.value;
  }

  /** A join that matches nothing and takes seconds, then inserts one marker into `out`. */
  const slowUpdate = (out: string) => `INSERT { GRAPH <${out}> { <urn:cancel:marker> <urn:cancel:p> ?n } }
WHERE {
  { SELECT (COUNT(*) AS ?n) WHERE { GRAPH <urn:cancel:a> { ?s ?p ?o } GRAPH <urn:cancel:b> { ?s2 ?p2 ?o2 } FILTER(STR(?o) = CONCAT(STR(?o2), "-never")) } }
}`;

  it('is cancelled: it never lands, and the next update does not wait for it', async () => {
    const store = new BlazegraphStore(url, { timeout: 120_000 });
    const hasty = new BlazegraphStore(url, { timeout: 500 });
    try {
      await fill(store, 'urn:cancel:a', 3_000);
      await fill(store, 'urn:cancel:b', 1_500);
      // Run to its end, the update takes this long and lands its marker.
      const whole = performance.now();
      await store.update(slowUpdate('urn:cancel:whole'));
      const wholeMs = performance.now() - whole;
      expect(await holds(store, 'urn:cancel:whole')).toBe(true);
      expect(wholeMs).toBeGreaterThan(2_000);

      const gaveUp = performance.now();
      await expect(hasty.update(slowUpdate('urn:cancel:out'))).rejects.toMatchObject({ name: 'TimeoutError', outcome: 'indeterminate' });
      expect(performance.now() - gaveUp).toBeLessThan(5_000);
      const next = performance.now();
      await store.update('INSERT DATA { GRAPH <urn:cancel:next> { <urn:cancel:s> <urn:cancel:p> "next" } }');
      const nextMs = performance.now() - next;
      // Updates run one at a time: had the cancelled one still run, the next would have waited for it and its marker.
      expect(nextMs).toBeLessThan(wholeMs - 1_000);
      expect(await holds(store, 'urn:cancel:next')).toBe(true);
      expect(await holds(store, 'urn:cancel:out')).toBe(false);
    } finally {
      await hasty.close();
      await store.close();
    }
  }, 120_000);
});
