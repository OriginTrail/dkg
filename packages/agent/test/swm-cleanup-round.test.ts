// SPDX-License-Identifier: Apache-2.0
/**
 * How one round of the clean-up goes through the Context Graphs of a node: a
 * graph that fails does not end it, a busy store does, and the next round
 * begins with the graphs that had no turn.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger, MemoryLayer, contextGraphSharedMemoryMetaUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { generateKnowledgeAssetShareMetadata, storeKnowledgeAssetWorkspaceHead } from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, type TripleStore } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';

const HOUR = 60 * 60_000;
const BUSY = 'Store scheduler queue wait timeout';

async function share(store: TripleStore, cg: string, n: number) {
  const meta = contextGraphSharedMemoryMetaUri(cg);
  const kaUal = `did:dkg:otp:20430/0x1111111111111111111111111111111111111111/${n}`;
  const shareOperationId = `share-${n}`;
  await store.insert(generateKnowledgeAssetShareMetadata({
    shareOperationId, contextGraphId: cg, kaUal, assertionVersion: 1, publicTripleCount: 1, publisherPeerId: 'peer', timestamp: new Date(Date.now() - HOUR),
  }, meta));
  await storeKnowledgeAssetWorkspaceHead({ store, graphManager: new GraphManager(store), contextGraphId: cg, kaUal, assertionVersion: 1, shareOperationId });
  const graph = knowledgeAssetLayerGraphUri(cg, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(kaUal, 1));
  await store.insert([{ graph, subject: `urn:asset:${n}`, predicate: 'http://schema.org/name', object: '"x"' }]);
}

describe('one round of the shared-memory clean-up', () => {
  const stores: OxigraphStore[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(stores.splice(0).map(store => store.close()));
  });

  /** A node with one expired share in each of `names`; the listing of the graphs in `busy` fails, or that of the turns it names. */
  async function node(names: readonly string[], busy: Set<string> | ((turn: number) => boolean)) {
    const inner = new OxigraphStore();
    stores.push(inner);
    for (const [n, name] of names.entries()) await share(inner, name, n + 1);
    const asked: string[] = [];
    let requests = 0;
    const store = new Proxy(inner, {
      get(target, method) {
        const value = Reflect.get(target, method, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          requests += 1;
          if ((args[1] as { source?: string } | undefined)?.source === 'agent.swmCleanup.expiredOperations') {
            const name = /context-graph:([^/]+)\/_shared_memory_meta/.exec(String(args[0]))![1]!;
            asked.push(name);
            if (typeof busy === 'function' ? busy(new Set(asked).size) : busy.has(name)) return Promise.reject(new Error(BUSY));
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const lines: string[] = [];
    const log = (_ctx: unknown, message: string) => { lines.push(message); };
    const agent = {
      store, config: { nodeRole: 'edge', sharedMemoryTtlMs: 60_000 }, log: { info: log, warn: log }, swmCleanupInFlight: null,
      writeLocks: new Map(), workspaceOwnedEntities: new Map(),
      ensureStorageAckLedgerReady: async () => true, listStorageAckLedgerNamespaces: async () => names,
    } as unknown as DKGAgent;
    const round = async () => {
      asked.length = 0;
      lines.length = 0;
      requests = 0;
      const removed = await DKGAgent.prototype.cleanupExpiredSharedMemory.call(agent);
      // Each graph once: a listing that finds something is followed by another one.
      return { removed, order: [...new Set(asked)], lines: [...lines], requests };
    };
    return { round, agent };
  }

  it('goes on past a graph that fails, and comes back to it last', async () => {
    const busy = new Set(['b']);
    const { round } = await node(['a', 'b', 'c', 'd', 'e'], busy);

    const first = await round();
    expect(first.removed).toBe(4);
    expect([...first.order].sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(first.lines.at(-1)).toBe(
      `SWM cleanup failed after removing 4 expired operation(s): ${BUSY} (first in "b"; 1 graph(s) failed, 1 of 5 are left for the next run)`);
    expect(first.lines.filter(line => line.includes('evicted 1 expired operation(s)'))).toHaveLength(4);

    const second = await round();
    expect([second.removed, second.order.at(-1)]).toEqual([0, 'b']);

    busy.clear();
    expect((await round()).removed).toBe(1);
  });

  it('ends after three failures in a row, and the next round begins with the graphs that had no turn', async () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    const busy = new Set(names);
    const { round } = await node(names, busy);

    const first = await round();
    expect(first.order).toHaveLength(3);
    const waiting = names.filter(name => !first.order.includes(name));
    expect(first.lines).toEqual([
      `SWM cleanup failed after removing 0 expired operation(s): ${BUSY} (first in "${first.order[0]}"; 3 graph(s) failed, 6 of 6 are left for the next run)`]);

    // The first three stay busy: they no longer keep the others from their turn.
    for (const name of waiting) busy.delete(name);
    const second = await round();
    expect(second.order.slice(0, 3).sort()).toEqual(waiting);
    expect(second.order.slice(3).sort()).toEqual([...first.order].sort());
    expect(second.removed).toBe(3);

    busy.clear();
    expect((await round()).removed).toBe(3);
  });

  it('counts only failures that follow each other', async () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const { round } = await node(names, turn => [1, 2, 4, 5].includes(turn));

    const { removed, order } = await round();

    expect(order).toHaveLength(7);
    expect(removed).toBe(3);
  });

  it('says at the debug level only that there was nothing to remove, and asks no more than one listing per graph', async () => {
    const debug = vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => {});
    const { round } = await node(['a', 'b', 'c'], new Set());
    expect((await round()).removed).toBe(3);
    expect(debug).not.toHaveBeenCalled();

    const idle = await round();

    expect([idle.removed, idle.lines]).toEqual([0, []]);
    expect(debug.mock.calls.map(([, message]) => message)).toEqual(['SWM cleanup: nothing to remove in 3 graph(s)']);
    // Per graph: its meta graphs and its expired operations; once: the Context Graphs, and the two reads of open publishes.
    expect(idle.requests).toBeLessThanOrEqual(3 + 2 * 3);
  });

  it('gives each graph its turn when one alone has more than a round removes', async () => {
    const names = ['a', 'b', 'c'];
    const { round, agent } = await node([], new Set());
    const store = (agent as unknown as { store: OxigraphStore }).store;
    Object.assign(agent, { listStorageAckLedgerNamespaces: async () => names });
    for (const name of names) {
      await store.insert(Array.from({ length: 3_100 }, (_, n) => {
        const [graph, subject] = [contextGraphSharedMemoryMetaUri(name), `urn:dkg:share:${name}:${n}`];
        return [
          { graph, subject, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: 'http://dkg.io/ontology/WorkspaceOperation' },
          { graph, subject, predicate: 'http://dkg.io/ontology/publishedAt', object: '"2026-01-01T00:00:00.000Z"^^<http://www.w3.org/2001/XMLSchema#dateTime>' },
        ];
      }).flat());
    }

    const first: string[] = [];
    for (let n = 0; n < 3; n += 1) {
      const { removed, order } = await round();
      expect(removed).toBe(1_000);
      first.push(order[0]!);
    }

    expect(first.sort()).toEqual(names);
  });
});
