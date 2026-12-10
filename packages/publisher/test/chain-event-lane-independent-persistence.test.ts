import { fullHistoryCursorPolicy } from '../src/chain-event-cursor-policy.js';
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { ChainAdapter, ChainEvent, EventFilter } from '@origintrail-official/dkg-chain';
import { ChainEventLaneRunner, type ChainEventPollerLane, type ChainEventPollerLaneSpec } from '../src/chain-event-lane-runner.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

describe('independent event-lane persistence', () => {
  it.each(['success', 'failure', 'abort'] as const)(
    'keeps a finished lane across a later slow scan ending in %s and restart', async ending => {
      const slowStarted = deferred();
      const releaseSlow = deferred();
      const controller = new AbortController();
      const saved = new Map<ChainEventPollerLane, number>();
      const seen: string[] = [];
      const ranges: Array<[string, number | undefined]> = [];
      let revision = 0;
      let holdSecond = true;
      const adapter = {
        chainId: 'mock:0',
        acquireEventScanHorizonLease: async () => {
          const issued = revision;
          return { throughBlockNumber: 100, holds: async () => issued === revision };
        },
        listenForEvents: async function* (filter: EventFilter): AsyncIterable<ChainEvent> {
          const type = filter.eventTypes[0]!;
          ranges.push([type, filter.fromBlock]);
          if (type === 'KnowledgeAssetUpdated' && holdSecond) {
            slowStarted.resolve();
            await releaseSlow.promise;
            holdSecond = false;
            revision += 1;
            if (ending === 'abort') controller.abort(new Error('poll cancelled'));
            if (ending === 'failure') throw new Error('slow scan failed');
          }
          yield { type, blockNumber: 50, data: {} };
        },
      } as unknown as ChainAdapter;
      const lanes: ChainEventPollerLaneSpec[] = [
        ['contextGraphDiscovery', 'ContextGraphCreated'],
        ['collectionUpdates', 'KnowledgeAssetUpdated'],
      ].map(([name, type]) => ({
        name: name as ChainEventPollerLane, enabled: () => true, eventTypes: () => [type!],
        cursorPolicy: () => fullHistoryCursorPolicy({ legacyAggregateCursor: true }), cadenceMs: 20,
        dispatch: async event => { seen.push(event.type); },
      }));
      const makeRunner = () => new ChainEventLaneRunner({
        chain: adapter, lanes, maxRange: 100, clock: () => 0,
        log: { info() {}, warn() {}, error() {} } as any,
        cursorPersistence: {
          async loadLane(lane) { return saved.get(lane); },
          async saveLane(lane, block) { saved.set(lane, block); },
        },
      });

      const poll = makeRunner().poll(controller.signal);
      const settled = poll.then(() => undefined, error => error as Error);
      await slowStarted.promise;
      try {
        expect(saved.get('contextGraphDiscovery')).toBe(100);
        expect(seen).toEqual(['ContextGraphCreated']);
      } finally {
        releaseSlow.resolve();
        await settled;
      }
      if (ending === 'abort') expect(await settled).toMatchObject({ message: 'poll cancelled' });
      else expect(await settled).toBeUndefined();
      expect(saved.get('contextGraphDiscovery')).toBe(100);
      expect(saved.has('collectionUpdates')).toBe(false);

      await makeRunner().poll();
      expect(ranges).toEqual([
        ['ContextGraphCreated', 1], ['KnowledgeAssetUpdated', 1], ['KnowledgeAssetUpdated', 1],
      ]);
      expect(seen).toEqual(['ContextGraphCreated', 'KnowledgeAssetUpdated']);
      expect([...saved]).toEqual([['contextGraphDiscovery', 100], ['collectionUpdates', 100]]);
    },
  );
});
