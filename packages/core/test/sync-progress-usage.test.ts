import { describe, expect, it } from 'vitest';
import {
  SYNC_PROGRESS_MAX_COUNTED_IDS, SyncProgressUsage, type RecoveringGraphsSource,
} from '../src/sync-progress-usage.js';

const NONE = { count: 0, atLeast: false };
const EMPTY = {
  recovering: NONE, advanced: NONE, reached: NONE,
  durableDeferrals: 0, deferredGraphs: NONE,
  peerSkips: 0, skippedPeers: NONE,
  probeFailures: 0, probeFailedPeers: NONE,
  storeBusyScans: {},
};

describe('SyncProgressUsage', () => {
  it('counts events and the distinct ids they were for, and starts every interval at zero', () => {
    const usage = new SyncProgressUsage();
    expect(usage.take()).toEqual(EMPTY);

    for (const graph of ['a', 'b', 'a']) usage.recordDurableDeferral(graph);
    for (const peer of ['p', 'p', 'p', 'q']) usage.recordPeerSkip(peer);
    usage.recordProbeFailure('p');
    for (const graph of ['a', 'a']) usage.recordRecoveryAdvanced(graph);
    usage.recordRecoveryReached('b');
    for (const lane of ['vmReconcile', 'collectionUpdates', 'vmReconcile']) usage.recordStoreBusyScan(lane);

    expect(usage.take()).toEqual({
      recovering: NONE,
      advanced: { count: 1, atLeast: false },
      reached: { count: 1, atLeast: false },
      durableDeferrals: 3,
      deferredGraphs: { count: 2, atLeast: false },
      peerSkips: 4,
      skippedPeers: { count: 2, atLeast: false },
      probeFailures: 1,
      probeFailedPeers: { count: 1, atLeast: false },
      storeBusyScans: { vmReconcile: 2, collectionUpdates: 1 },
    });
    expect(usage.take()).toEqual(EMPTY);

    // An id counted in one interval counts again in the next.
    usage.recordDurableDeferral('a');
    expect(usage.take()).toMatchObject({ durableDeferrals: 1, deferredGraphs: { count: 1, atLeast: false } });
  });

  it('bounds each set of ids and marks the number only once an id was left out; the event count stays exact', () => {
    const usage = new SyncProgressUsage();
    for (let index = 0; index < SYNC_PROGRESS_MAX_COUNTED_IDS; index += 1) usage.recordDurableDeferral(`g${index}`);
    usage.recordDurableDeferral('g0');
    expect(usage.take()).toMatchObject({
      durableDeferrals: SYNC_PROGRESS_MAX_COUNTED_IDS + 1,
      deferredGraphs: { count: SYNC_PROGRESS_MAX_COUNTED_IDS, atLeast: false },
    });

    for (let index = 0; index < SYNC_PROGRESS_MAX_COUNTED_IDS + 5; index += 1) usage.recordPeerSkip(`p${index}`);
    expect(usage.take()).toMatchObject({
      peerSkips: SYNC_PROGRESS_MAX_COUNTED_IDS + 5,
      skippedPeers: { count: SYNC_PROGRESS_MAX_COUNTED_IDS, atLeast: true },
    });
    // The mark belongs to the interval that hit the bound.
    usage.recordPeerSkip('p0');
    expect(usage.take().skippedPeers).toEqual({ count: 1, atLeast: false });
  });

  it('bounds the poll lanes too', () => {
    const usage = new SyncProgressUsage();
    for (let index = 0; index < 100; index += 1) usage.recordStoreBusyScan(`lane${index}`);
    usage.recordStoreBusyScan('lane0');
    const { storeBusyScans } = usage.take();
    expect(Object.keys(storeBusyScans)).toHaveLength(17);
    expect(storeBusyScans).toMatchObject({ lane0: 2, other: 84 });
  });

  it('adds up the graphs still recovering at every take, across nodes in one process', () => {
    const usage = new SyncProgressUsage();
    const node = { count: 3, atLeast: false };
    const sources: RecoveringGraphsSource[] = [
      { recoveringGraphs: () => node }, { recoveringGraphs: () => ({ count: 2, atLeast: true }) },
    ];
    usage.watchRecoveringGraphs(sources[0]!);
    expect(usage.take().recovering).toEqual({ count: 3, atLeast: false });
    // A gauge: nothing was recorded since, and the graphs still recover.
    expect(usage.take().recovering).toEqual({ count: 3, atLeast: false });
    usage.watchRecoveringGraphs(sources[1]!);
    expect(usage.take().recovering).toEqual({ count: 5, atLeast: true });
    node.count = 0;
    expect(usage.take().recovering).toEqual({ count: 2, atLeast: true });
  });

  it('never throws into the code it observes', () => {
    const usage = new SyncProgressUsage();
    Object.assign(usage, { interval: undefined });
    expect(() => {
      usage.recordDurableDeferral('g');
      usage.recordPeerSkip('p');
      usage.recordProbeFailure('p');
      usage.recordStoreBusyScan('vmReconcile');
      usage.recordRecoveryAdvanced('g');
      usage.recordRecoveryReached('g');
      usage.watchRecoveringGraphs(undefined as never);
    }).not.toThrow();
  });
});
