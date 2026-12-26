import { describe, expect, it } from 'vitest';
import { SYNC_PROGRESS_MAX_COUNTED_IDS, SyncProgressUsage } from '../src/sync-progress-usage.js';

const EMPTY = {
  graphsRecovering: 0, graphsReached: 0, assetsStored: 0, storedGraphs: 0,
  durableDeferrals: 0, deferredGraphs: 0, peerSkips: 0, skippedPeers: 0,
  probeFailures: 0, probeFailedPeers: 0, storeBusyScans: {},
};

describe('SyncProgressUsage', () => {
  it('counts events and the distinct ids they were for, and starts every interval at zero', () => {
    const usage = new SyncProgressUsage();
    expect(usage.take()).toEqual(EMPTY);

    for (const graph of ['a', 'b', 'a']) usage.recordAssetStored(graph);
    usage.recordRecoveryReached('b');
    for (const graph of ['a', 'b', 'a', 'c']) usage.recordDurableDeferral(graph);
    for (const peer of ['p', 'p', 'p', 'q']) usage.recordPeerSkip(peer);
    usage.recordProbeFailure('p');
    for (const lane of ['vmReconcile', 'collectionUpdates', 'vmReconcile']) usage.recordStoreBusyScan(lane);

    expect(usage.take()).toEqual({
      graphsRecovering: 0, graphsReached: 1, assetsStored: 3, storedGraphs: 2,
      durableDeferrals: 4, deferredGraphs: 3, peerSkips: 4, skippedPeers: 2,
      probeFailures: 1, probeFailedPeers: 1, storeBusyScans: { vmReconcile: 2, collectionUpdates: 1 },
    });
    expect(usage.take()).toEqual(EMPTY);

    // An id counted in one interval counts again in the next.
    usage.recordDurableDeferral('a');
    expect(usage.take()).toEqual({ ...EMPTY, durableDeferrals: 1, deferredGraphs: 1 });
  });

  it('counts a finish only for a graph that something was stored for since its last finish', () => {
    const usage = new SyncProgressUsage();
    usage.recordRecoveryReached('g');
    expect(usage.take().graphsReached).toBe(0);
    usage.recordAssetStored('g');
    expect(usage.take().graphsReached).toBe(0);
    // Also when the asset was stored in an earlier interval.
    usage.recordRecoveryReached('g');
    usage.recordRecoveryReached('g');
    expect(usage.take().graphsReached).toBe(1);
  });

  it('takes an empty answer as the end only of a graph that nothing was stored for', () => {
    const usage = new SyncProgressUsage();
    usage.recordRecoveryShort('unused', true);
    usage.recordAssetStored('half');
    usage.recordRecoveryShort('half', true);
    usage.recordRecoveryReached('unused', true);
    usage.recordRecoveryReached('half', true);
    expect(usage.take()).toMatchObject({ graphsRecovering: 1, graphsReached: 0 });
    usage.recordRecoveryReached('half');
    expect(usage.take()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });
  });

  it('keeps a graph recovering from an ended attempt, or from an asset stored in a running one, until it is done', () => {
    const usage = new SyncProgressUsage();
    usage.recordRecoveryShort('checking', false);
    expect(usage.take().graphsRecovering).toBe(0);
    usage.recordAssetStored('loading');
    usage.recordRecoveryShort('loading', false);
    usage.recordRecoveryShort('failed', true);
    expect(usage.take().graphsRecovering).toBe(2);
    expect(usage.take()).toEqual({ ...EMPTY, graphsRecovering: 2 });
    usage.recordRecoveryReached('loading');
    usage.recordRecoveryReached('failed');
    expect(usage.take()).toEqual({ ...EMPTY, graphsReached: 1 });
  });

  it('bounds the sets of an interval, while events and the graphs that recover stay exact', () => {
    const usage = new SyncProgressUsage();
    const graphs = Array.from({ length: SYNC_PROGRESS_MAX_COUNTED_IDS + 5 }, (_, index) => `g${index}`);
    for (const graph of graphs) {
      usage.recordAssetStored(graph);
      usage.recordRecoveryShort(graph, true);
    }
    expect(usage.take()).toEqual({
      ...EMPTY, graphsRecovering: graphs.length,
      assetsStored: graphs.length, storedGraphs: SYNC_PROGRESS_MAX_COUNTED_IDS,
    });
    // Zero means that none is left, without another attempt of the last five.
    for (const graph of graphs.slice(0, SYNC_PROGRESS_MAX_COUNTED_IDS)) usage.recordRecoveryReached(graph);
    expect(usage.take().graphsRecovering).toBe(5);
    for (const graph of graphs.slice(SYNC_PROGRESS_MAX_COUNTED_IDS)) usage.recordRecoveryReached(graph);
    expect(usage.take().graphsRecovering).toBe(0);
  });

  it('still counts finishes after many graphs stored something and never finished', () => {
    const usage = new SyncProgressUsage();
    for (let index = 0; index < 2 * SYNC_PROGRESS_MAX_COUNTED_IDS; index += 1) usage.recordAssetStored(`single-${index}`);
    usage.recordAssetStored('g');
    usage.recordRecoveryReached('g');
    expect(usage.take().graphsReached).toBe(1);
  });

  it('knows that a recovering graph has stored assets, however many graphs stored something after it', () => {
    const usage = new SyncProgressUsage();
    const storeForOthers = () => {
      for (let index = 0; index < SYNC_PROGRESS_MAX_COUNTED_IDS; index += 1) usage.recordAssetStored(`single-${index}`);
    };
    usage.recordAssetStored('stored first');
    usage.recordRecoveryShort('stored first', true);
    usage.recordRecoveryShort('recovering first', true);
    usage.recordAssetStored('recovering first');
    storeForOthers();
    for (const graph of ['stored first', 'recovering first']) {
      usage.recordRecoveryReached(graph, true);
      usage.recordRecoveryShort(graph, false);
    }
    expect(usage.take()).toMatchObject({ graphsRecovering: 2, graphsReached: 0 });
    for (const graph of ['stored first', 'recovering first', 'stored first']) usage.recordRecoveryReached(graph);
    expect(usage.take()).toMatchObject({ graphsRecovering: 0, graphsReached: 2 });
  });

  it('still counts the finish of a graph with stored assets that left the scope and came back', () => {
    const usage = new SyncProgressUsage();
    let inScope = true;
    usage.recordAssetStored('g');
    usage.recordRecoveryShort('g', true, () => inScope);
    expect(usage.take().graphsRecovering).toBe(1);
    inScope = false;
    expect(usage.take().graphsRecovering).toBe(0);
    usage.recordRecoveryReached('g');
    expect(usage.take().graphsReached).toBe(1);
  });

  it('asks the latest attempt whether the node still recovers the graph', () => {
    const usage = new SyncProgressUsage();
    usage.recordRecoveryShort('g', true, () => false);
    usage.recordRecoveryShort('g', true, () => true);
    expect(usage.take().graphsRecovering).toBe(1);
    usage.recordRecoveryShort('g', false, () => false);
    expect(usage.take().graphsRecovering).toBe(0);
  });

  it('never throws into the code it observes', () => {
    const usage = new SyncProgressUsage();
    Object.assign(usage, { interval: undefined, recovering: undefined, unconfirmed: undefined });
    expect(() => {
      usage.recordAssetStored('g');
      usage.recordRecoveryShort('g', true);
      usage.recordRecoveryReached('g');
      usage.recordDurableDeferral('g');
      usage.recordPeerSkip('p');
      usage.recordProbeFailure('p');
      usage.recordStoreBusyScan('vmReconcile');
    }).not.toThrow();
  });
});
