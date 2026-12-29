import { describe, expect, it } from 'vitest';
import { SYNC_PROGRESS_MAX_COUNTED_IDS, SyncProgressUsage } from '../src/sync-progress-usage.js';

const EMPTY = {
  graphsReached: 0, assetsStored: 0, storedGraphs: 0,
  durableDeferrals: 0, deferredGraphs: 0, peerSkips: 0, skippedPeers: 0,
  probeFailures: 0, probeFailedPeers: 0, storeBusyScans: {},
};

describe('SyncProgressUsage', () => {
  it('counts events and the distinct ids they were for, and starts every interval at zero', () => {
    const usage = new SyncProgressUsage();
    expect(usage.take()).toEqual(EMPTY);

    for (const graph of ['a', 'b', 'a']) usage.recordAssetStored(graph);
    // A graph that is finished twice in one interval is one graph.
    for (const graph of ['b', 'c', 'b']) usage.recordGraphReached(graph);
    for (const graph of ['a', 'b', 'a', 'c']) usage.recordDurableDeferral(graph);
    for (const peer of ['p', 'p', 'p', 'q']) usage.recordPeerSkip(peer);
    usage.recordProbeFailure('p');
    for (const lane of ['vmReconcile', 'collectionUpdates', 'vmReconcile']) usage.recordStoreBusyScan(lane);

    expect(usage.take()).toEqual({
      graphsReached: 2, assetsStored: 3, storedGraphs: 2,
      durableDeferrals: 4, deferredGraphs: 3, peerSkips: 4, skippedPeers: 2,
      probeFailures: 1, probeFailedPeers: 1, storeBusyScans: { vmReconcile: 2, collectionUpdates: 1 },
    });
    expect(usage.take()).toEqual(EMPTY);

    // An id counted in one interval counts again in the next.
    usage.recordDurableDeferral('a');
    expect(usage.take()).toEqual({ ...EMPTY, durableDeferrals: 1, deferredGraphs: 1 });
  });

  it('bounds the sets of an interval, while the numbers of events stay exact', () => {
    const usage = new SyncProgressUsage();
    const graphs = SYNC_PROGRESS_MAX_COUNTED_IDS + 5;
    for (let index = 0; index < graphs; index += 1) {
      usage.recordAssetStored(`g${index}`);
      usage.recordGraphReached(`g${index}`);
    }
    expect(usage.take()).toEqual({
      ...EMPTY, graphsReached: SYNC_PROGRESS_MAX_COUNTED_IDS, assetsStored: graphs, storedGraphs: SYNC_PROGRESS_MAX_COUNTED_IDS,
    });
  });

  it('never throws into the code it observes', () => {
    const usage = new SyncProgressUsage();
    Object.assign(usage, { interval: undefined });
    expect(() => {
      usage.recordAssetStored('g');
      usage.recordGraphReached('g');
      usage.recordDurableDeferral('g');
      usage.recordPeerSkip('p');
      usage.recordProbeFailure('p');
      usage.recordStoreBusyScan('vmReconcile');
    }).not.toThrow();
  });
});
