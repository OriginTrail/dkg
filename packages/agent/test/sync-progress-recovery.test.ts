/**
 * #2063: what durable recovery tells the daemon's `sync_progress` line. The
 * line is only worth writing if its rule holds: graphs recover, and two lines
 * in a row without an asset stored or a graph finished, mean a stuck node.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncProgressUsage, type SyncProgressSnapshot } from '@origintrail-official/dkg-core';
import { getSyncCheckpointKey, MemorySyncCheckpointStore } from '../src/sync/checkpoint/state.js';
import { exactRecoveryActionOutcome, type ExactRecoveryActionOutcome } from '../src/sync/durable-recovery-action.js';
import { createFailedPeerDurableSyncResult, createIncompleteDurableSyncResult } from '../src/sync/durable-progress.js';
import type { DurableRecoverySlice } from '../src/sync/durable-recovery-round.js';
import { DurableRecoveryRunner, type DurableRecoveryRunnerDependencies } from '../src/sync/durable-recovery-runner.js';

const LINE_MS = 5 * 60_000;

/**
 * How one slice of a graph ends. `reads` moves the checkpoint over content the node already
 * holds. `empty` is a peer that has nothing for the graph. `refuses boundary`: its rows did not
 * fit where the slice resumed, so it is asked again from the start. `excluded`: this node does
 * not sync the graph this way.
 */
type Outcome = 'short' | 'done' | 'reads' | 'empty' | 'denied' | 'rejected' | 'fails' | 'missing' | 'refuses boundary' | 'excluded';
/**
 * One slice. `stores` is the number of assets it writes that the node lacked, as the store step
 * reports them (durable-recovery-held-copy.test.ts covers that step).
 */
type Slice = Outcome | { stores: number; outcome: 'short' | 'done' | 'reads' };
/** A slice, or something that happens before the next one. */
type Step = Slice | (() => void);

const ran = (result: Partial<DurableRecoverySlice['result']>, decision: DurableRecoverySlice['decision']): DurableRecoverySlice => (
  { result: { ...createIncompleteDurableSyncResult(), ...result }, decision, admission: 'work-started' });

/** A request that is refused a sync slot counts the deferral itself. */
const refusedSlot = (graph: string): Partial<DurableRecoverySlice['result']> => {
  syncProgressUsage.recordDurableDeferral(graph);
  return { deferredBackpressure: 1 };
};

/** One node's recovery runner. Its sync slots are free unless `slots.free` says otherwise. */
function node(options: { peers?: string[]; backedOff?: string[]; exact?: () => ExactRecoveryActionOutcome } = {}) {
  const store = new MemorySyncCheckpointStore();
  const runner = new DurableRecoveryRunner();
  const slots = { free: true };
  const unsubscribed = new Set<string>();
  const plans = new Map<string, Step[]>();

  const slice = (graph: string, peerId: string): DurableRecoverySlice => {
    if (!slots.free) return { ...ran(refusedSlot(graph), { strategy: 'not-started' }), admission: 'local-admission-deferred' };
    const plan = plans.get(graph)!;
    let next = plan.shift() ?? 'short';
    while (typeof next === 'function') { next(); next = plan.shift() ?? 'short'; }
    const { stores, outcome } = typeof next === 'object' ? next : { stores: 0, outcome: next };
    for (let asset = 0; asset < stores; asset += 1) syncProgressUsage.recordAssetStored(graph);
    if (outcome === 'reads') {
      const key = getSyncCheckpointKey(peerId, graph, false, 'data');
      store.set(key, (store.get(key)?.offset ?? 0) + 1);
    }
    switch (outcome) {
      case 'fails': return { ...ran({}, { strategy: 'not-started' }), result: createFailedPeerDurableSyncResult(), admission: 'not-started' };
      case 'excluded': return { ...ran({}, { strategy: 'not-started' }), admission: 'not-started' };
      case 'denied': return ran({ deniedPhases: 1 }, { strategy: 'not-started' });
      case 'rejected': return ran({ rejectedKcs: 1 }, { strategy: 'full', continuation: 'full-graph' });
      case 'refuses boundary': return ran({ failedPhases: 1 }, {
        strategy: 'full', continuation: 'full-graph', resumeRejection: { manifestDigest: `sha256:${'a'.repeat(64)}`, offset: 1 },
      });
      case 'missing': return ran({}, { strategy: 'exact-missing', batches: [[{ ual: 'did:dkg:test/1/2', assertionVersion: '1' }]] });
      case 'done': case 'empty': return ran({ complete: true, emptyResponses: outcome === 'empty' ? 1 : 0 }, { strategy: 'legacy' });
      default: return ran({}, { strategy: 'full', continuation: 'full-graph' });
    }
  };

  /** Asks for a recovery of the graph, whose next slices take `steps` in turn; after them every slice ends short. */
  const recover = (graph: string, ...steps: Step[]) => {
    plans.set(graph, steps);
    const dependencies: DurableRecoveryRunnerDependencies = {
      checkpointStore: store,
      isRunning: () => true,
      resolvePreferredPeerId: async () => undefined,
      connectRequestedPeer: async () => {},
      primeConnections: async () => {},
      liveConnectionPeerIds: () => options.peers ?? ['peer-aaaaaaaa'],
      isAdmissionBackedOff: (peerId) => options.backedOff?.includes(peerId) === true,
      admitPeer: async () => true,
      isPrivateContextGraph: async () => false,
      orderPeerIds: (peerIds) => [...peerIds],
      isSyncCapable: async () => true,
      executeSlice: async (peerId) => slice(graph, peerId),
      executeExactSlice: async () => {
        if (!slots.free) {
          return exactRecoveryActionOutcome({ ...createIncompleteDurableSyncResult(), ...refusedSlot(graph) }, true, 'local-admission-deferred');
        }
        if (options.exact) return options.exact();
        syncProgressUsage.recordAssetStored(graph);
        return exactRecoveryActionOutcome({ ...createIncompleteDurableSyncResult(), complete: true }, true, 'work-started');
      },
      logDebug: () => {}, logInfo: () => {}, logWarn: () => {},
      admissionAvailable: () => slots.free,
      inRecoveryScope: () => !unsubscribed.has(graph),
    };
    return runner.run({ contextGraphId: graph, options: { candidatePeerIds: options.backedOff ?? [] }, dependencies });
  };
  return { recover, slots, unsubscribe: (graph: string) => { unsubscribed.add(graph); } };
}

/** The document's rule: graphs recover, and neither of two lines in a row has progress. */
const stuck = (first: SyncProgressSnapshot, second: SyncProgressSnapshot): boolean => [first, second].every(
  (line) => line.graphsRecovering > 0 && line.assetsStored === 0 && line.graphsReached === 0,
);

/** The figures of two lines in a row, with `during` run in each interval. */
async function twoLines(during: (interval: number) => Promise<unknown>): Promise<[SyncProgressSnapshot, SyncProgressSnapshot]> {
  const lines: SyncProgressSnapshot[] = [];
  for (const interval of [0, 1]) {
    await during(interval);
    await vi.advanceTimersByTimeAsync(LINE_MS);
    lines.push(syncProgressUsage.take());
  }
  return [lines[0]!, lines[1]!];
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  syncProgressUsage.reset();
});
afterEach(() => { vi.useRealTimers(); });

describe('two sync_progress lines without progress', () => {
  it('show a stuck graph beside complete ones whose checks wait for a slot', async () => {
    const { recover, slots } = node();
    const lines = await twoLines(async () => {
      slots.free = true;
      expect((await recover('stuck', 'short')).outcome).toBe('no-progress');
      slots.free = false;
      for (const graph of ['a', 'b', 'c']) expect((await recover(graph, 'done')).outcome).toBe('deferred');
      slots.free = true; // Each check is retried in this interval and finds its graph complete.
    });
    for (const line of lines) {
      expect(line).toMatchObject({ graphsRecovering: 1, graphsReached: 0, assetsStored: 0, durableDeferrals: 3, deferredGraphs: 3 });
    }
    expect(stuck(...lines)).toBe(true);
  });

  it('do not appear while graphs load in their first slice, also beside a stuck one', async () => {
    const { recover } = node();
    const lines = await twoLines(async (interval) => {
      await recover('stuck', 'short');
      for (let graph = 0; graph < 200; graph += 1) await recover(`${interval}-${graph}`, { stores: 2, outcome: 'done' });
    });
    for (const line of lines) {
      expect(line).toMatchObject({ graphsRecovering: 1, graphsReached: 200, assetsStored: 400, storedGraphs: 200 });
    }
    expect(stuck(...lines)).toBe(false);

    // Once the others are loaded, the stuck one shows.
    expect(stuck(...await twoLines(() => recover('stuck', 'short')))).toBe(true);
  });

  it('show a stuck graph beside graphs that a peer has nothing for', async () => {
    const { recover } = node();
    const lines = await twoLines(async (interval) => {
      await recover('stuck', 'short');
      expect((await recover(`unknown-${interval}`, 'empty')).outcome).toBe('terminal');
    });
    for (const line of lines) expect(line).toMatchObject({ graphsRecovering: 1, graphsReached: 0, assetsStored: 0 });
    expect(stuck(...lines)).toBe(true);
  });

  it('do not appear on a complete node whose slots stay full, and every line shows the wait', async () => {
    const { recover, slots } = node();
    slots.free = false;
    // Only the first interval has triggers. After it the runner alone asks again, without a slice.
    const lines = await twoLines(async (interval) => {
      if (interval === 0) for (const graph of ['a', 'b', 'c']) await recover(graph, 'done');
    });
    for (const line of lines) {
      expect(line).toMatchObject({ graphsRecovering: 0, assetsStored: 0, deferredGraphs: 3 });
      expect(line.durableDeferrals).toBeGreaterThanOrEqual(3);
    }
    expect(stuck(...lines)).toBe(false);

    // A trigger for a waiting graph is put off as well.
    const before = syncProgressUsage.take().durableDeferrals;
    expect(before).toBe(0);
    expect((await recover('a', 'done')).outcome).toBe('deferred');
    expect(syncProgressUsage.take()).toMatchObject({ durableDeferrals: 1, deferredGraphs: 1 });
  });

  it('do not appear while one large graph loads slice by slice', async () => {
    const { recover } = node();
    const lines: SyncProgressSnapshot[] = [];
    const line = () => { lines.push(syncProgressUsage.take()); };
    const loads = { stores: 50, outcome: 'reads' } as const;
    await recover('large', loads, line, loads, line, loads, 'done');
    line();
    expect(lines).toMatchObject([
      { graphsRecovering: 1, graphsReached: 0, assetsStored: 50, storedGraphs: 1 },
      { graphsRecovering: 1, graphsReached: 0, assetsStored: 50, storedGraphs: 1 },
      { graphsRecovering: 0, graphsReached: 1, assetsStored: 50, storedGraphs: 1 },
    ]);
  });
});

describe('graphs recovering', () => {
  const recovering = () => syncProgressUsage.take().graphsRecovering;

  it.each(['short', 'denied', 'rejected', 'fails'] as const)('counts a graph while every attempt ends like this: %s', async (step) => {
    const { recover } = node();
    expect(stuck(...await twoLines(() => recover('g', step)))).toBe(true);
    // Finding it complete ends that, and is no progress of its own.
    await recover('g', 'done');
    expect(syncProgressUsage.take()).toMatchObject({ graphsRecovering: 0, graphsReached: 0 });
  });

  it.each(['short', 'denied', 'rejected', 'fails'] as const)('counts a graph when the first peer ends like this and the next one finds no slot: %s', async (step) => {
    const { recover, slots } = node({ peers: ['peer-aaaaaaaa', 'peer-bbbbbbbb'] });
    const lines = await twoLines(async () => {
      slots.free = true;
      expect((await recover('g', () => { slots.free = false; }, step)).outcome).toBe('deferred');
    });
    expect(stuck(...lines)).toBe(true);
    slots.free = true;
    await recover('g', 'done');
    await vi.advanceTimersByTimeAsync(LINE_MS);
    await recover('g', 'done');
    expect(syncProgressUsage.take()).toMatchObject({ graphsRecovering: 0, graphsReached: 0 });
  });

  it.each([
    { name: 'failed', exact: () => { throw new Error('peer reset'); } },
    { name: 'was answered without them', exact: () => exactRecoveryActionOutcome(createIncompleteDurableSyncResult(), true, 'work-started') },
  ])('counts a graph whose request for missing assets $name before it found no slot', async ({ exact }) => {
    const { recover, slots } = node({ exact: () => { slots.free = false; return exact(); } });
    expect((await recover('g', 'missing')).outcome).toBe('deferred');
    expect(recovering()).toBe(1);
  });

  it('counts a graph when a peer failed and the next one, asked again from the start, finds no slot', async () => {
    const { recover, slots } = node({ peers: ['peer-aaaaaaaa', 'peer-bbbbbbbb'] });
    expect((await recover('g', 'fails', () => { slots.free = false; }, 'refuses boundary')).outcome).toBe('deferred');
    expect(recovering()).toBe(1);
  });

  it('does not count a graph that waits for a slot after a peer answered for it, or was not asked', async () => {
    const { recover, slots } = node({ peers: ['peer-aaaaaaaa', 'peer-bbbbbbbb'] });
    const close = () => { slots.free = false; };
    const cases: Array<{ graph: string; steps: Step[] }> = [
      { graph: 'answered', steps: [close, 'reads'] },
      { graph: 'failed first', steps: ['fails', close, 'reads'] },
      { graph: 'failed first, then named what is missing', steps: ['fails', close, 'missing'] },
      { graph: 'not asked', steps: [close, 'excluded'] },
    ];
    for (const { graph, steps } of cases) {
      slots.free = true;
      expect((await recover(graph, ...steps)).outcome).toBe('deferred');
    }
    expect(recovering()).toBe(0);
  });

  it('does not count a complete graph while a check of it reads held content or changes peers', async () => {
    const { recover } = node({ peers: ['peer-aaaaaaaa', 'peer-bbbbbbbb'] });
    const during: number[] = [];
    const look = () => { during.push(recovering()); };
    expect((await recover('g', 'reads', look, 'reads', look, 'fails', look, 'done')).outcome).toBe('terminal');
    expect(during).toEqual([0, 0, 0]);
    expect(syncProgressUsage.take()).toMatchObject({ graphsRecovering: 0, graphsReached: 0, assetsStored: 0 });
  });

  it('does not count a complete graph that got a single asset another way and waits for its check', async () => {
    const { recover, slots } = node();
    syncProgressUsage.recordAssetStored('g');
    slots.free = false;
    await recover('g', 'done');
    expect(syncProgressUsage.take()).toMatchObject({ graphsRecovering: 0, assetsStored: 1 });
    slots.free = true;
    await vi.advanceTimersByTimeAsync(LINE_MS);
    expect(syncProgressUsage.take()).toMatchObject({ graphsRecovering: 0, graphsReached: 1, assetsStored: 0 });
  });

  it('counts a graph from the missing assets it stored until it is confirmed', async () => {
    const { recover } = node();
    await recover('g', 'missing', () => {
      expect(syncProgressUsage.take()).toMatchObject({ graphsRecovering: 1, graphsReached: 0, assetsStored: 1 });
    }, 'done');
    expect(syncProgressUsage.take()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });
  });

  it('keeps a half-loaded graph recovering when another peer has nothing for it', async () => {
    const { recover } = node({ peers: ['peer-aaaaaaaa', 'peer-bbbbbbbb'] });
    expect((await recover('g', { stores: 1, outcome: 'short' }, 'empty')).outcome).toBe('terminal');
    expect(syncProgressUsage.take()).toMatchObject({ graphsRecovering: 1, graphsReached: 0, assetsStored: 1 });
    await recover('g', 'done');
    expect(syncProgressUsage.take()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });
  });

  it('leaves out a graph this node does not sync this way, and one that left its sync scope', async () => {
    const { recover, unsubscribe } = node();
    await recover('excluded', 'excluded', 'excluded');
    expect(recovering()).toBe(0);
    await recover('left', { stores: 1, outcome: 'short' });
    await recover('kept', 'short');
    expect(recovering()).toBe(2);
    unsubscribe('left');
    expect(syncProgressUsage.take()).toMatchObject({ graphsRecovering: 1, graphsReached: 0 });
  });
});

it('counts a requested peer in probe backoff once for every slice that goes without it', async () => {
  await node({ backedOff: ['peer-bbbbbbbb'] }).recover('g', { stores: 1, outcome: 'reads' }, 'done');
  expect(syncProgressUsage.take()).toMatchObject({ peerSkips: 2, skippedPeers: 1 });
  await node().recover('g', 'done');
  expect(syncProgressUsage.take()).toMatchObject({ peerSkips: 0, skippedPeers: 0 });
});
