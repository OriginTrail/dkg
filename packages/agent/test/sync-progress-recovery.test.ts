/**
 * #2063: what durable recovery tells the daemon's `sync_progress` line. A graph
 * is recovering from its first slice that ends short of the terminal verified
 * boundary, or finds no free sync slot, until it reaches the boundary.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { SYNC_PROGRESS_MAX_COUNTED_IDS, syncProgressUsage } from '@origintrail-official/dkg-core';
import { getSyncCheckpointKey, MemorySyncCheckpointStore } from '../src/sync/checkpoint/state.js';
import { exactRecoveryActionOutcome } from '../src/sync/durable-recovery-action.js';
import { createFailedPeerDurableSyncResult, createIncompleteDurableSyncResult } from '../src/sync/durable-progress.js';
import type { DurableRecoverySlice } from '../src/sync/durable-recovery-round.js';
import { DurableRecoveryRunner, type DurableRecoveryRunnerDependencies } from '../src/sync/durable-recovery-runner.js';
import { DurableRecoveryTurns } from '../src/sync/durable-recovery-turns.js';
import { UnfinishedRecoveries } from '../src/sync/unfinished-recoveries.js';

const PEER = 'peer-aaaaaaaa';
const ids = (count: number, atLeast = false) => ({ count, atLeast });

/** What one slice of a graph does. `excluded`: this node does not sync the graph this way. */
type Step = 'progress' | 'none' | 'failed' | 'throws' | 'missing' | 'busy' | 'excluded' | 'done';

/** One node's recovery runner. No retry timer ever fires. */
function node(options: { backedOff?: readonly string[] } = {}) {
  const store = new MemorySyncCheckpointStore();
  const runner = new DurableRecoveryRunner({ turns: new DurableRecoveryTurns({ setTimeout: () => 0, clearTimeout: () => {} }) });
  const unsubscribed = new Set<string>();
  const outcomes: Record<Exclude<Step, 'progress' | 'throws'>, DurableRecoverySlice> = {
    none: { result: createIncompleteDurableSyncResult(), decision: { strategy: 'legacy' }, admission: 'work-started' },
    failed: { result: createFailedPeerDurableSyncResult(), decision: { strategy: 'not-started' }, admission: 'not-started' },
    missing: {
      result: createIncompleteDurableSyncResult(),
      decision: { strategy: 'exact-missing', batches: [[{ ual: 'did:dkg:test/1/2', assertionVersion: '1' }]] }, admission: 'work-started',
    },
    busy: {
      result: { ...createIncompleteDurableSyncResult(), deferredBackpressure: 1 },
      decision: { strategy: 'not-started' }, admission: 'local-admission-deferred',
    },
    excluded: { result: createIncompleteDurableSyncResult(), decision: { strategy: 'not-started' }, admission: 'not-started' },
    done: { result: { ...createIncompleteDurableSyncResult(), complete: true }, decision: { strategy: 'legacy' }, admission: 'work-started' },
  };
  /** One round of the graph over one peer, whose slices take `steps` in turn; the peer has nothing more after them. */
  const recover = (graph: string, steps: Step[], exactComplete = true) => {
    const dependencies: DurableRecoveryRunnerDependencies = {
      checkpointStore: store,
      isRunning: () => true,
      resolvePreferredPeerId: async () => undefined,
      connectRequestedPeer: async () => {},
      primeConnections: async () => {},
      liveConnectionPeerIds: () => [PEER],
      isAdmissionBackedOff: (peerId) => options.backedOff?.includes(peerId) === true,
      admitPeer: async () => true,
      isPrivateContextGraph: async () => false,
      orderPeerIds: (peerIds) => [...peerIds],
      isSyncCapable: async () => true,
      executeSlice: async (peerId) => {
        const step = steps.shift() ?? 'none';
        if (step === 'throws') throw new Error('stream reset');
        if (step !== 'progress') return outcomes[step];
        const key = getSyncCheckpointKey(peerId, graph, false, 'data');
        store.set(key, (store.get(key)?.offset ?? 0) + 1);
        return outcomes.none;
      },
      executeExactSlice: async () => exactRecoveryActionOutcome(
        { ...createIncompleteDurableSyncResult(), complete: exactComplete }, exactComplete, 'work-started',
      ),
      logDebug: () => {}, logInfo: () => {}, logWarn: () => {},
      inRecoveryScope: () => !unsubscribed.has(graph),
    };
    return runner.run({ contextGraphId: graph, options: { candidatePeerIds: [PEER, ...(options.backedOff ?? [])] }, dependencies });
  };
  return { recover, unsubscribe: (graph: string) => { unsubscribed.add(graph); } };
}

beforeEach(() => syncProgressUsage.reset());

describe('durable recovery in the sync_progress figures', () => {
  it('tells a graph that catches up from one that is stuck, from one take to the next', async () => {
    const { recover } = node();
    expect((await recover('moving', ['progress', 'progress'])).outcome).toBe('no-progress');
    expect((await recover('stuck', ['none'])).outcome).toBe('no-progress');
    expect(syncProgressUsage.take()).toMatchObject({ recovering: ids(2), advanced: ids(1), reached: ids(0) });

    await recover('moving', ['progress', 'done']);
    await recover('stuck', ['none']);
    expect(syncProgressUsage.take()).toMatchObject({ recovering: ids(1), advanced: ids(1), reached: ids(1) });

    // Without any slice in the interval the stuck graph is still recovering.
    expect(syncProgressUsage.take()).toMatchObject({ recovering: ids(1), advanced: ids(0), reached: ids(0) });
    await recover('stuck', ['done']);
    expect(syncProgressUsage.take()).toMatchObject({ recovering: ids(0), advanced: ids(0), reached: ids(1) });
  });

  it('does not count the check of a complete graph', async () => {
    const { recover } = node();
    expect((await recover('complete', ['done'])).outcome).toBe('terminal');
    expect(syncProgressUsage.take()).toMatchObject({ recovering: ids(0), advanced: ids(0), reached: ids(0) });
  });

  it('counts a graph that waits for a sync slot as recovering, and not as advanced', async () => {
    const { recover } = node();
    expect((await recover('waiting', ['busy'])).outcome).toBe('deferred');
    // A trigger that joins the wait starts no slice.
    expect((await recover('waiting', [])).outcome).toBe('deferred');
    expect(syncProgressUsage.take()).toMatchObject({ recovering: ids(1), advanced: ids(0), reached: ids(0) });
  });

  it.each(['failed', 'throws'] as const)('counts a graph whose slice %s at the peer as recovering', async (step) => {
    await node().recover('g', [step]);
    expect(syncProgressUsage.take()).toMatchObject({ recovering: ids(1), advanced: ids(0) });
  });

  it('leaves out a graph this node does not sync this way', async () => {
    expect((await node().recover('excluded', ['excluded'])).outcome).toBe('no-progress');
    expect(syncProgressUsage.take()).toMatchObject({ recovering: ids(0) });
  });

  it.each([[true, 1], [false, 0]] as const)('counts missing assets as progress once they are stored (%s)', async (stored, advanced) => {
    await node().recover('g', ['missing', 'none'], stored);
    expect(syncProgressUsage.take()).toMatchObject({ recovering: ids(1), advanced: ids(advanced) });
  });

  it('drops a graph the node no longer recovers, without calling it finished', async () => {
    const { recover, unsubscribe } = node();
    await recover('left', ['progress']);
    await recover('kept', ['progress']);
    unsubscribe('left');
    expect(syncProgressUsage.take()).toMatchObject({ recovering: ids(1), reached: ids(0) });
  });

  it('counts a requested peer that a round leaves out during its probe backoff', async () => {
    await node({ backedOff: ['peer-bbbbbbbb'] }).recover('g', ['done']);
    expect(syncProgressUsage.take()).toMatchObject({ peerSkips: 1, skippedPeers: ids(1) });
    await node().recover('g', ['done']);
    expect(syncProgressUsage.take()).toMatchObject({ peerSkips: 0, skippedPeers: ids(0) });
  });
});

describe('the bounded set of unfinished recoveries', () => {
  it('stops at the bound and says from then on that the number is a lower bound', () => {
    const unfinished = new UnfinishedRecoveries();
    const graphs = Array.from({ length: SYNC_PROGRESS_MAX_COUNTED_IDS }, (_, index) => `g${index}`);
    for (const graph of graphs) unfinished.sliceEnded(graph, false);
    unfinished.sliceEnded('g0', false);
    expect(unfinished.recoveringGraphs()).toEqual(ids(SYNC_PROGRESS_MAX_COUNTED_IDS));

    unfinished.sliceEnded('one-more', false);
    expect(unfinished.recoveringGraphs()).toEqual(ids(SYNC_PROGRESS_MAX_COUNTED_IDS, true));
    // The graph left out may still recover: the mark stays when the others are done.
    for (const graph of graphs) unfinished.reachedBoundary(graph);
    expect(unfinished.recoveringGraphs()).toEqual(ids(0, true));
  });

  it('keeps a graph whose scope cannot be read', () => {
    const unfinished = new UnfinishedRecoveries();
    unfinished.sliceEnded('g', false, () => { throw new Error('config unavailable'); });
    expect(unfinished.recoveringGraphs()).toEqual(ids(1));
  });
});
