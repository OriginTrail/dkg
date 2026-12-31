import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vitest';
import { MemoryLayer, readGraphIri, readGraphStateGraphIri, readScope } from '@origintrail-official/dkg-core';
import * as cancellation from '../../src/adapters/blazegraph-update-cancel.js';
import { BlazegraphStore } from '../../src/adapters/blazegraph.js';
import { ReadGraphStore } from '../../src/read-graph/read-graph-store.js';
import { buildReadGraph, readStoredReadGraphRow, refreshReadGraphRegistry } from '../../src/read-graph/rebuild.js';
import { readGraphBackendRuntime } from '../../src/read-graph/runtime.js';
import { servingReadGraphGeneration } from '../../src/read-graph/state.js';
import { isStoreOperationTimeoutError } from '../../src/store-operation-timeout.js';

const TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const NAME = 'http://schema.org/name';
const SUB_GRAPH = 'http://dkg.io/ontology/SubGraph';

/**
 * Live checks of what a reading of the registry is worth after a write of it
 * got no answer (`src/read-graph/registry-reconciliation.ts`). Blazegraph runs
 * updates one at a time, in the order it takes them in. So once it has
 * answered two sent later, such a write has run or never will.
 */
export function blazegraphUnansweredRegistrationTests(url: string): void {
  const server = async (params: string, body = '') => (await fetch(`${url}${url.includes('?') ? '&' : '?'}${params}`, {
    method: 'POST', headers: { 'Content-Type': 'application/sparql-update; charset=utf-8' }, body,
  })).text();

  /** Keep Blazegraph's one writer with an update that writes nothing, until the function returned is called. */
  async function keepWriter(): Promise<() => Promise<void>> {
    const [queryId, marker] = [randomUUID(), `busy${randomUUID().replaceAll('-', '')}`];
    const values = (name: string) => Array.from({ length: 3_000 }, (_, i) => `"${name}${i}"`).join(' ');
    const running = server(`queryId=${queryId}`, `INSERT { GRAPH <urn:${marker}> { <urn:s> <urn:p> ?a } } WHERE {
      VALUES ?a { ${values(marker)} } VALUES ?b { ${values('b')} } FILTER(CONCAT(?a, ?b) = "none") }`).catch(() => '');
    const status = `${url.replace(/\/namespace\/[^/]+\/sparql\/?$/, '')}/status?showQueries`;
    for (const end = performance.now() + 10_000; !(await (await fetch(status)).text()).includes(marker);) {
      if (performance.now() > end) throw new Error('The long update never showed as running on the server');
    }
    return async () => {
      await server(`cancelQuery&queryId=${queryId}`);
      await running;
    };
  }

  describe('a registration Blazegraph has waiting when the node gives up on it', () => {
    it.each(['insert', 'update', 'update with lost cancellation'] as const)('keeps the read graph out of service until the store is done with it (%s)', async (how) => {
      const id = `unanswered-${randomUUID()}`;
      const root = `did:dkg:context-graph:${id}`;
      const [meta, docs, agent] = [`${root}/_meta`, `${root}/docs`, `0x${'c7'.repeat(20)}`];
      const key = { scope: readScope(id), layer: MemoryLayer.VerifiableMemory } as const;
      const readGraph = readGraphIri(key);
      const [raw, hasty] = [new BlazegraphStore(url), new BlazegraphStore(url, { timeout: 1_500 })];
      // The node's layer, and the same for the requests that are to find the store busy.
      const runtime = readGraphBackendRuntime(undefined);
      const [layer, hastyLayer] = [raw, hasty].map((adapter) => new ReadGraphStore(adapter, runtime, 'blazegraph')) as [ReadGraphStore, ReadGraphStore];
      const members = [`${root}/_verifiable_memory/${agent}/1`, `${docs}/_verifiable_memory/${agent}/2`];
      const serves = () => servingReadGraphGeneration(runtime.mirror.get(readGraph)) !== undefined;
      const registered = async () => {
        const answer = await raw.query(`ASK { GRAPH <${meta}> { <${docs}> ?p ?o } }`);
        return answer.type === 'boolean' && answer.value;
      };
      let release: (() => Promise<void>) | undefined;
      try {
        await raw.insert(members.map((graph, i) => ({ subject: `urn:s:${i}`, predicate: 'urn:p', object: `"${i}"`, graph })));
        expect(await buildReadGraph({ store: layer, batching: { pauseRatio: 0 } }, key)).toMatchObject({ outcome: 'done' });
        const built = (await readStoredReadGraphRow(raw, readGraph)).row!;
        if (how === 'insert') {
          // What an insert registers shows in its quads, so it would be marked before it is sent, unless the registry is unread.
          const query = vi.spyOn(raw, 'query').mockRejectedValueOnce(new Error('The registry cannot be read now'));
          await layer.update!(`INSERT DATA { GRAPH <${meta}> { <urn:asset:1> <urn:p> "m" } }`, { writtenGraphs: [meta] });
          query.mockRestore();
        }
        expect(serves()).toBe(how !== 'insert');

        release = await keepWriter();
        // For the lost-cancel case, prove delivery by requiring the real
        // registration to take effect after the writer is released.
        if (how === 'update with lost cancellation') {
          vi.spyOn(cancellation, 'cancelBlazegraphUpdate').mockResolvedValueOnce({ outcome: 'unanswered', ms: 1 });
        }
        const sent = how === 'insert'
          ? hastyLayer.insert([{ subject: docs, predicate: TYPE, object: SUB_GRAPH, graph: meta }, { subject: docs, predicate: NAME, object: '"docs"', graph: meta }])
          : hastyLayer.update!(`INSERT DATA { GRAPH <${meta}> { <${docs}> <${TYPE}> <${SUB_GRAPH}> ; <${NAME}> "docs" } }`, { writtenGraphs: [meta] });
        expect(isStoreOperationTimeoutError(await sent.then(() => undefined, (error: unknown) => error))).toBe(true);
        expect(serves()).toBe(false);
        // The registry reads as it was. The store has answered no later update, so that counts for nothing.
        expect(await registered()).toBe(false);
        await expect(refreshReadGraphRegistry({ store: hastyLayer }, id)).rejects.toSatisfy(isStoreOperationTimeoutError);
        expect(serves()).toBe(false);

        await release();
        release = undefined;
        await refreshReadGraphRegistry({ store: layer }, id);
        // An insert carries no ID to cancel it by, so it ran once the writer was free. An update's cancel may have stopped it.
        const ran = await registered();
        if (how !== 'update') expect(ran).toBe(true);
        // The read graph follows what the store holds.
        expect(runtime.registries.get(id)?.subGraphNames).toEqual(ran ? ['docs'] : []);
        expect(serves()).toBe(!ran);
        expect((await readStoredReadGraphRow(raw, readGraph)).row).toMatchObject(ran ? { state: 'dirty' } : { state: 'ready', generation: built.generation });
        // Nothing of it comes later.
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        expect(await registered()).toBe(ran);
      } finally {
        vi.restoreAllMocks();
        await release?.();
        await raw.update([...members, meta, readGraph, readGraphStateGraphIri(id)].map((graph) => `DROP SILENT GRAPH <${graph}>`).join('; '));
        await Promise.all([raw.close(), hasty.close()]);
      }
    }, 60_000);
  });
}
