/**
 * #2063: what durable recovery tells the daemon's `sync_progress` line. The
 * line is only worth writing if its rule holds: graphs recover, and two lines
 * in a row without an asset stored or a graph finished, mean a stuck node.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SYNC_PROGRESS_MAX_COUNTED_IDS, syncProgressUsage, type SyncProgressSnapshot } from '@origintrail-official/dkg-core';
import { getSyncCheckpointKey, MemorySyncCheckpointStore } from '../src/sync/checkpoint/state.js';
import {
  exactRecoveryActionOutcome, type ExactRecoveryActionOutcome, type RecoveryObservation,
} from '../src/sync/durable-recovery-action.js';
import { DurableRecoveryProgress } from '../src/sync/durable-recovery-progress.js';
import { createIncompleteDurableSyncResult } from '../src/sync/durable-progress.js';
import type { DurableRecoverySlice } from '../src/sync/durable-recovery-round.js';
import { DurableRecoveryRunner, type DurableRecoveryRunnerDependencies } from '../src/sync/durable-recovery-runner.js';

const LINE_MS = 5 * 60_000;

/**
 * How one slice of a graph ends. `reads` moves the checkpoint over content the node already
 * holds. `empty` is a peer that has nothing for the graph. `refuses boundary`: its rows did not
 * fit where the slice resumed, so it is asked again from the start. `excluded`: this node does
 * not sync the graph this way. `fails`: the slice throws once its work has started. `never starts`:
 * it throws before that.
 */
type Outcome = 'short' | 'done' | 'reads' | 'empty' | 'denied' | 'rejected' | 'fails' | 'never starts' | 'missing' | 'refuses boundary' | 'excluded';
/**
 * One slice. `stores` is the number of assets it writes that the node lacked, as the store step
 * reports them (durable-recovery-held-copy.test.ts covers that step).
 */
type Slice = Outcome | { stores: number; outcome: 'short' | 'done' | 'reads' };
/** A slice, or something that happens before the next one. */
type Step = Slice | (() => void);

const ran = (result: Partial<DurableRecoverySlice['result']>, decision: DurableRecoverySlice['decision']): DurableRecoverySlice => (
  { result: { ...createIncompleteDurableSyncResult(), ...result }, decision, admission: 'work-started' });

/** An exact request, which says when its work starts. */
type ExactRequest = (onWorkStarted: () => void) => ExactRecoveryActionOutcome;
const exactReset: ExactRequest = (onWorkStarted) => { onWorkStarted(); throw new Error('peer reset'); };
const exactNeverStarts: ExactRequest = () => { throw new Error('local failure'); };

/** What the node of a test knows of its graphs: its runner and its store step share it. */
let progress: DurableRecoveryProgress;
/** The graphs that the node syncs. A node subscribes to a graph when a test first recovers it there. */
let syncScope: readonly string[];
/** As an agent does it: its progress record is told of every change. */
const setScope = (graphs: readonly string[], scope: ReadonlySet<string> = new Set(graphs)) => {
  syncScope = graphs;
  progress.syncScopeChanged(scope);
};
const joinScope = (...graphs: string[]) => setScope([...syncScope, ...graphs]);
const leaveScope = (graph: string) => setScope(syncScope.filter((id) => id !== graph));

/**
 * A request that is refused a sync slot counts the deferral itself. The real one does so in
 * sync-control-plane-reserve.test.ts, through the node's sync admission.
 */
const refusedSlot = (graph: string): Partial<DurableRecoverySlice['result']> => {
  syncProgressUsage.recordDurableDeferral(graph);
  return { deferredBackpressure: 1 };
};

/** Graphs outside the sync scope store single assets: by default as many as the node remembers of them. */
const othersStore = (graphs = SYNC_PROGRESS_MAX_COUNTED_IDS, name = 'single') => {
  for (let index = 0; index < graphs; index += 1) progress.assetStored(`${name}-${index}`);
};

/** A sync scope that counts what is read of it: each lookup, and each graph that a walk over it visits. */
class CountingScope implements ReadonlySet<string> {
  private readonly graphs: ReadonlySet<string>;
  private entriesRead = 0;

  constructor(graphs: readonly string[]) { this.graphs = new Set(graphs); }

  /** How many entries `use` reads. */
  reads(use: () => void): number {
    this.entriesRead = 0;
    use();
    return this.entriesRead;
  }

  get size(): number { return this.graphs.size; }
  has(graph: string): boolean { this.entriesRead += 1; return this.graphs.has(graph); }
  forEach(visit: (graph: string, same: string, scope: ReadonlySet<string>) => void): void {
    for (const graph of this) visit(graph, graph, this);
  }
  *values(): Generator<string, undefined> {
    for (const graph of this.graphs) { this.entriesRead += 1; yield graph; }
    return undefined;
  }
  *entries(): Generator<[string, string], undefined> {
    for (const graph of this) yield [graph, graph];
    return undefined;
  }
  keys() { return this.values(); }
  [Symbol.iterator]() { return this.values(); }
}

/** One node's recovery runner. Its sync slots are free unless `slots.free` says otherwise. */
function node(options: {
  peers?: string[]; backedOff?: string[]; admit?: () => Promise<boolean>; exact?: ExactRequest;
} = {}) {
  const store = new MemorySyncCheckpointStore();
  const runner = new DurableRecoveryRunner({ progress });
  const slots = { free: true };
  const plans = new Map<string, Step[]>();

  const slice = (graph: string, peerId: string, onWorkStarted: () => void): DurableRecoverySlice => {
    if (!slots.free) return { ...ran(refusedSlot(graph), { strategy: 'not-started' }), admission: 'local-admission-deferred' };
    const plan = plans.get(graph)!;
    let next = plan.shift() ?? 'short';
    while (typeof next === 'function') { next(); next = plan.shift() ?? 'short'; }
    const { stores, outcome } = typeof next === 'object' ? next : { stores: 0, outcome: next };
    if (outcome === 'never starts') throw new Error('local failure');
    onWorkStarted();
    for (let asset = 0; asset < stores; asset += 1) progress.assetStored(graph);
    if (outcome === 'reads') {
      const key = getSyncCheckpointKey(peerId, graph, false, 'data');
      store.set(key, (store.get(key)?.offset ?? 0) + 1);
    }
    switch (outcome) {
      case 'fails': throw new Error('peer reset');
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
    if (!plans.has(graph) && !syncScope.includes(graph)) joinScope(graph);
    plans.set(graph, steps);
    const dependencies: DurableRecoveryRunnerDependencies = {
      checkpointStore: store,
      isRunning: () => true,
      resolvePreferredPeerId: async () => undefined,
      connectRequestedPeer: async () => {},
      primeConnections: async () => {},
      liveConnectionPeerIds: () => options.peers ?? ['peer-aaaaaaaa'],
      isAdmissionBackedOff: (peerId) => options.backedOff?.includes(peerId) === true,
      admitPeer: options.admit ?? (async () => true),
      isPrivateContextGraph: async () => false,
      orderPeerIds: (peerIds) => [...peerIds],
      isSyncCapable: async () => true,
      executeSlice: async (peerId, _recovery, onWorkStarted) => slice(graph, peerId, onWorkStarted),
      executeExactSlice: async (_peerId, _assetUals, onWorkStarted) => {
        if (!slots.free) {
          return exactRecoveryActionOutcome({ ...createIncompleteDurableSyncResult(), ...refusedSlot(graph) }, true, 'local-admission-deferred');
        }
        if (options.exact) return options.exact(onWorkStarted);
        progress.assetStored(graph);
        return exactRecoveryActionOutcome({ ...createIncompleteDurableSyncResult(), complete: true }, true, 'work-started');
      },
      logDebug: () => {}, logInfo: () => {}, logWarn: () => {},
      admissionAvailable: () => slots.free,
      inRecoveryScope: () => syncScope.includes(graph),
    };
    return runner.run({ contextGraphId: graph, options: { candidatePeerIds: options.backedOff ?? [] }, dependencies });
  };
  return { recover, slots };
}

/** The figures of one line: the agent's number of recovering graphs, and what was counted since the last line. */
type Line = SyncProgressSnapshot & { readonly graphsRecovering: number };
const takeLine = (): Line => ({ graphsRecovering: progress.recoveringGraphs(), ...syncProgressUsage.take() });

/** The document's rule: graphs recover, and neither of two lines in a row has progress. */
const stuck = (first: Line, second: Line): boolean => [first, second].every(
  (line) => line.graphsRecovering > 0 && line.assetsStored === 0 && line.graphsReached === 0,
);

/** The figures of two lines in a row, with `during` run in each interval. */
async function twoLines(during: (interval: number) => Promise<unknown>): Promise<[Line, Line]> {
  const lines: Line[] = [];
  for (const interval of [0, 1]) {
    await during(interval);
    await vi.advanceTimersByTimeAsync(LINE_MS);
    lines.push(takeLine());
  }
  return [lines[0]!, lines[1]!];
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  syncProgressUsage.reset();
  syncScope = [];
  progress = new DurableRecoveryProgress();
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
    const before = takeLine().durableDeferrals;
    expect(before).toBe(0);
    expect((await recover('a', 'done')).outcome).toBe('deferred');
    expect(takeLine()).toMatchObject({ durableDeferrals: 1, deferredGraphs: 1 });
  });

  it('show every waiting graph within any 75 seconds, also once it asks as seldom as it ever does', async () => {
    // The random part of each delay at its largest.
    const random = vi.spyOn(Math, 'random').mockReturnValue(1 - Number.EPSILON);
    try {
      const { recover, slots } = node();
      slots.free = false;
      for (const graph of ['a', 'b', 'c']) expect((await recover(graph, 'done')).outcome).toBe('deferred');
      syncProgressUsage.reset();
      const windows: SyncProgressSnapshot[] = [];
      // Enough of them for a delay that is a little too long to leave one empty: with a cap of 62 seconds it is the 31st.
      for (let window = 0; window < 40; window += 1) {
        await vi.advanceTimersByTimeAsync(75_000);
        windows.push(syncProgressUsage.take());
      }
      expect(windows.map(({ deferredGraphs }) => deferredGraphs)).toEqual(windows.map(() => 3));
      // The delay grows: many asks in the first window, and one of each graph in the later ones.
      expect(windows[0]!.durableDeferrals).toBeGreaterThan(9);
      expect(windows.slice(2).map(({ durableDeferrals }) => durableDeferrals)).toEqual(windows.slice(2).map(() => 3));
    } finally { random.mockRestore(); }
  });

  it('do not appear while one large graph loads slice by slice', async () => {
    const { recover } = node();
    const lines: Line[] = [];
    const line = () => { lines.push(takeLine()); };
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
  const recovering = () => takeLine().graphsRecovering;

  it.each(['short', 'denied', 'rejected', 'fails'] as const)('counts a graph while every attempt ends like this: %s', async (step) => {
    const { recover } = node();
    expect(stuck(...await twoLines(() => recover('g', step)))).toBe(true);
    // Finding it complete ends that, and is no progress of its own.
    await recover('g', 'done');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 0 });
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
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 0 });
  });

  it.each([
    { name: 'failed', exact: exactReset, recovers: 1 },
    { name: 'was answered without them', exact: () => exactRecoveryActionOutcome(createIncompleteDurableSyncResult(), true, 'work-started'), recovers: 1 },
    { name: 'never started', exact: exactNeverStarts, recovers: 0 },
  ])('of a graph whose request for missing assets $name before it found no slot, counts $recovers', async ({ exact, recovers }) => {
    const { recover, slots } = node({ exact: (onWorkStarted) => { slots.free = false; return exact(onWorkStarted); } });
    expect((await recover('g', 'missing')).outcome).toBe('deferred');
    expect(recovering()).toBe(recovers);
  });

  it('counts a graph whose peer failed, and none whose requests all broke off before their work started', async () => {
    const peers = ['peer-aaaaaaaa', 'peer-bbbbbbbb'];
    expect((await node({ peers }).recover('unasked', 'never starts', 'never starts')).outcome).toBe('no-progress');
    expect(recovering()).toBe(0);
    await node({ peers }).recover('asked', 'never starts', 'fails');
    expect(recovering()).toBe(1);
    // What was stored before is known, but it still takes a peer's answer to count the graph.
    progress.assetStored('unasked');
    await node({ peers }).recover('unasked', 'never starts', 'never starts');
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

  it.each<{ next: string; earlier: Slice; steps: Step[]; slot: boolean; counts: number }>([
    { next: 'had an answer from its last peer', earlier: 'fails', steps: ['reads'], slot: true, counts: 0 },
    { next: 'had an answer after a failure', earlier: 'fails', steps: ['fails', 'reads'], slot: true, counts: 0 },
    { next: 'had an answer, but the graph has stored assets', earlier: { stores: 1, outcome: 'short' }, steps: ['reads'], slot: true, counts: 1 },
    { next: 'had a failure last', earlier: 'fails', steps: ['reads', 'fails'], slot: true, counts: 1 },
    { next: 'asked nobody', earlier: 'fails', steps: ['excluded'], slot: true, counts: 1 },
    { next: 'got no slot at all', earlier: 'fails', steps: [], slot: false, counts: 1 },
  ])('after a failed attempt, still counts a graph whose next one $next before it found no slot: $counts', async ({ earlier, steps, slot, counts }) => {
    const { recover, slots } = node({ peers: ['peer-aaaaaaaa', 'peer-bbbbbbbb'] });
    expect((await recover('g', earlier, 'fails')).outcome).not.toBe('deferred');
    expect(recovering()).toBe(1);
    slots.free = slot;
    const last = steps.length - 1;
    const closing = steps.flatMap<Step>((step, index) => (index === last ? [() => { slots.free = false; }, step] : [step]));
    expect((await recover('g', ...closing)).outcome).toBe('deferred');
    expect(recovering()).toBe(counts);
  });

  it('does not count a complete graph while a check of it reads held content or changes peers', async () => {
    const { recover } = node({ peers: ['peer-aaaaaaaa', 'peer-bbbbbbbb'] });
    const during: number[] = [];
    const look = () => { during.push(recovering()); };
    expect((await recover('g', 'reads', look, 'reads', look, 'fails', look, 'done')).outcome).toBe('terminal');
    expect(during).toEqual([0, 0, 0]);
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 0, assetsStored: 0 });
  });

  it('does not count a complete graph that got a single asset another way and waits for its check', async () => {
    const { recover, slots } = node();
    progress.assetStored('g');
    slots.free = false;
    await recover('g', 'done');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, assetsStored: 1 });
    slots.free = true;
    await vi.advanceTimersByTimeAsync(LINE_MS);
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 1, assetsStored: 0 });
    // Its next check finds it complete, which is no finish.
    await recover('g', 'done');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 0 });
  });

  it('counts a graph as soon as its first transfer stores something, while that transfer still runs', async () => {
    const { recover } = node();
    const during: number[] = [];
    const look = () => { during.push(recovering()); };
    await recover('g', look, () => { progress.assetStored('g'); }, look, 'done');
    expect(during).toEqual([0, 1]);
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });
    // What another part of sync stores says nothing of the graph while no attempt runs.
    progress.assetStored('g');
    expect(recovering()).toBe(0);
  });

  it('counts a graph with an earlier unconfirmed asset from the first answer of its attempt', async () => {
    const { recover } = node();
    const during: number[] = [];
    const look = () => { during.push(recovering()); };
    progress.assetStored('g');
    await recover('g', look, 'refuses boundary', look, 'reads', look, 'done');
    expect(during).toEqual([0, 0, 1]);
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });
  });

  it('counts a graph with an earlier unconfirmed asset once a peer has nothing for it, until one that has it confirms it', async () => {
    const { recover } = node();
    progress.assetStored('g');
    for (let check = 0; check < 2; check += 1) {
      expect((await recover('g', 'empty')).outcome).toBe('terminal');
      expect(takeLine()).toMatchObject({ graphsRecovering: 1, graphsReached: 0 });
    }
    await recover('g', 'done');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });
  });

  it('counts a graph from the missing assets it stored until it is confirmed', async () => {
    const { recover } = node();
    await recover('g', 'missing', () => {
      expect(takeLine()).toMatchObject({ graphsRecovering: 1, graphsReached: 0, assetsStored: 1 });
    }, 'done');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });
  });

  it('keeps a half-loaded graph recovering when another peer has nothing for it', async () => {
    const { recover } = node({ peers: ['peer-aaaaaaaa', 'peer-bbbbbbbb'] });
    expect((await recover('g', { stores: 1, outcome: 'short' }, 'empty')).outcome).toBe('terminal');
    expect(takeLine()).toMatchObject({ graphsRecovering: 1, graphsReached: 0, assetsStored: 1 });
    await recover('g', 'done');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });
  });

  it('leaves out a graph of which the node has stored nothing once a peer has nothing for it', async () => {
    const { recover } = node();
    await recover('g', 'short');
    expect(recovering()).toBe(1);
    expect((await recover('g', 'empty')).outcome).toBe('terminal');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 0 });
  });

  it('leaves out a graph this node does not sync this way, and one that left its sync scope', async () => {
    const { recover } = node();
    await recover('excluded', 'excluded', 'excluded');
    expect(recovering()).toBe(0);
    await recover('left', { stores: 1, outcome: 'short' });
    await recover('kept', 'short');
    expect(recovering()).toBe(2);
    leaveScope('left');
    expect(takeLine()).toMatchObject({ graphsRecovering: 1, graphsReached: 0 });
  });

  it.each([{ read: true }, { read: false }])('still counts the finish of a graph with stored assets that left the sync scope and came back, read meanwhile: $read', async ({ read }) => {
    const { recover } = node();
    await recover('g', { stores: 1, outcome: 'short' });
    leaveScope('g');
    if (read) expect(recovering()).toBe(0);
    joinScope('g');
    // It came back, but no attempt has asked for it since.
    expect(recovering()).toBe(0);
    await recover('g', 'done');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });
  });

  it('leaves out a graph that left the sync scope while its attempt runs, and still counts its finish', async () => {
    const { recover } = node();
    const during: number[] = [];
    await recover('g', { stores: 1, outcome: 'reads' }, () => {
      during.push(recovering());
      leaveScope('g');
      during.push(recovering());
      othersStore();
    }, 'done');
    expect(during).toEqual([1, 0]);
    expect(takeLine().graphsReached).toBe(1);
  });

  it('knows what a running attempt stored after its graph left the sync scope', async () => {
    const { recover } = node();
    await recover('g', 'short');
    await recover('g', () => {
      leaveScope('g');
      expect(recovering()).toBe(0);
      progress.assetStored('g');
      othersStore();
    }, 'done');
    expect(takeLine().graphsReached).toBe(1);
  });

  it.each<{ ends: string; steps: Step[]; reached: number }>([
    { ends: 'ends short', steps: ['short'], reached: 0 },
    { ends: 'stores something and ends short', steps: [{ stores: 1, outcome: 'short' }], reached: 1 },
    { ends: 'goes further, then throws', steps: ['reads', 'fails'], reached: 0 },
  ])('never counts a graph that left the sync scope during an attempt that $ends, also once it is back', async ({ steps, reached }) => {
    const { recover } = node();
    await recover('g', () => leaveScope('g'), ...steps);
    expect(recovering()).toBe(0);
    joinScope('g');
    expect(recovering()).toBe(0);
    // Nothing of it is held for good either: it makes room like any other graph outside the scope.
    await recover('g', 'done');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: reached });
    // Back in the scope, it counts as any other graph does.
    await recover('g', 'short');
    expect(recovering()).toBe(1);
  });

  it('changes nothing when it is read', async () => {
    const { recover } = node({ peers: ['peer-aaaaaaaa', 'peer-bbbbbbbb'] });
    const read = () => { expect([recovering(), recovering()]).toEqual([1, 1]); };
    await recover('g', { stores: 1, outcome: 'reads' }, read, 'short', read, 'empty');
    read();
    await recover('g', 'done');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });
  });

  it('takes no late end of an attempt for the end of the next one', () => {
    joinScope('g');
    const first = progress.startAttempt('g');
    first.actionEnded('answered');
    const second = progress.startAttempt('g');
    first.attemptEnded('no-progress');
    expect(recovering()).toBe(1);
    leaveScope('g');
    expect(recovering()).toBe(0);
    progress.assetStored('g');
    othersStore();
    second.actionEnded('complete');
    second.attemptEnded('terminal');
    expect(takeLine().graphsReached).toBe(1);
  });

  it('goes in each of two attempts that overlap by the peers that this one asked', () => {
    joinScope('g');
    const [unasked, failed] = [progress.startAttempt('g'), progress.startAttempt('g')];
    failed.actionEnded('failed');
    unasked.attemptEnded('no-progress');
    expect(recovering()).toBe(0);
    const answered = progress.startAttempt('g');
    answered.actionEnded('answered');
    answered.attemptEnded('deferred');
    expect(recovering()).toBe(0);
    failed.attemptEnded('deferred');
    expect(recovering()).toBe(1);
  });

  it.each([
    { ending: 'its finish', steps: ['done'], line: { graphsRecovering: 0, graphsReached: 1 } },
    { ending: 'a peer that has nothing for it', steps: ['short', 'empty'], line: { graphsRecovering: 1, graphsReached: 0 } },
  ] as const)('knows at $ending what the running slice stored, however many graphs stored something after it', async ({ steps, line }) => {
    const { recover } = node({ peers: ['peer-aaaaaaaa', 'peer-bbbbbbbb'] });
    expect((await recover('g', () => { progress.assetStored('g'); othersStore(); }, ...steps)).outcome).toBe('terminal');
    expect(takeLine()).toMatchObject(line);
  });

  it('knows between attempts that a recovering graph has stored assets, however many graphs stored something after it', async () => {
    const { recover } = node();
    await recover('stored first', { stores: 1, outcome: 'short' });
    await recover('recovering first', 'short');
    progress.assetStored('recovering first');
    othersStore();
    for (const graph of ['stored first', 'recovering first']) await recover(graph, 'empty');
    expect(takeLine()).toMatchObject({ graphsRecovering: 2, graphsReached: 0 });
    for (const graph of ['stored first', 'recovering first', 'stored first']) await recover(graph, 'done');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 2 });
  });

  it('counts every graph that recovers, and none once the last of them is done', async () => {
    const { recover } = node();
    const graphs = Array.from({ length: SYNC_PROGRESS_MAX_COUNTED_IDS + 5 }, (_, index) => `g${index}`);
    for (const graph of graphs) await recover(graph, { stores: 1, outcome: 'short' });
    expect(takeLine()).toMatchObject({
      graphsRecovering: graphs.length, assetsStored: graphs.length, storedGraphs: SYNC_PROGRESS_MAX_COUNTED_IDS,
    });
    for (const graph of graphs.slice(5)) await recover(graph, 'done');
    expect(recovering()).toBe(5);
    for (const graph of graphs.slice(0, 5)) await recover(graph, 'done');
    expect(recovering()).toBe(0);
  });

  it('knows that a graph of the sync scope stored something, however many others did after it', async () => {
    const { recover } = node({ peers: ['peer-aaaaaaaa', 'peer-bbbbbbbb'] });
    const graphs = Array.from({ length: SYNC_PROGRESS_MAX_COUNTED_IDS + 1 }, (_, index) => `g${index}`);
    joinScope(...graphs);
    for (const graph of graphs) progress.assetStored(graph);
    othersStore();

    // The second peer has nothing for it, which proves nothing.
    expect((await recover('g0', 'short', 'empty')).outcome).toBe('terminal');
    expect(takeLine()).toMatchObject({ graphsRecovering: 1, graphsReached: 0 });
    await recover('g0', 'done');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });

    for (const graph of graphs.slice(1)) await recover(graph, 'done');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: SYNC_PROGRESS_MAX_COUNTED_IDS });
  });

  it('forgets the oldest graphs outside the sync scope once there are too many, also those that left it', async () => {
    const { recover } = node();
    const graphs = Array.from({ length: SYNC_PROGRESS_MAX_COUNTED_IDS + 5 }, (_, index) => `g${index}`);
    joinScope(...graphs);
    for (const graph of graphs) progress.assetStored(graph);
    setScope([]);
    progress.assetStored('one more');

    for (const graph of graphs.slice(0, 6)) await recover(graph, 'done');
    expect(takeLine().graphsReached).toBe(0);
    await recover('g6', 'done');
    expect(takeLine().graphsReached).toBe(1);
  });

  const nodeStops = new Error('node stops');
  it.each([
    { name: 'answered by a peer without the graph', steps: ['empty'], outcome: 'terminal' },
    { name: 'put off', steps: [], outcome: 'deferred' },
    { name: 'broken off', steps: ['done'], thrown: nodeStops },
  ] as const)('holds nothing of an attempt that was $name, once its graph left the sync scope', async ({ steps, ...ending }) => {
    const admit = vi.fn(async () => {
      if ('thrown' in ending) throw ending.thrown;
      return true;
    });
    const { recover, slots } = node({ admit });
    progress.assetStored('g');
    slots.free = ending.outcome !== 'deferred';
    const attempt = recover('g', ...steps);
    if ('thrown' in ending) await expect(attempt).rejects.toBe(ending.thrown);
    else await expect(attempt).resolves.toMatchObject({ outcome: ending.outcome });
    expect(admit).toHaveBeenCalledOnce();
    leaveScope('g');
    expect(recovering()).toBe(0);
    othersStore();
    await node().recover('g', 'done');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 0 });
  });

  it.each([
    { change: 'joined', before: [], after: ['g'], others: SYNC_PROGRESS_MAX_COUNTED_IDS },
    { change: 'left', before: ['g'], after: [], others: SYNC_PROGRESS_MAX_COUNTED_IDS - 1 },
  ])('counts one finish of a graph that $change the sync scope after it stored something, also when $others others did later', async ({ before, after, others }) => {
    const { recover } = node();
    setScope(before);
    progress.assetStored('g');
    setScope(after);
    expect(recovering()).toBe(0);
    othersStore(others);
    await recover('g', 'done');
    expect(takeLine().graphsReached).toBe(1);
    await recover('g', 'done');
    expect(takeLine().graphsReached).toBe(0);
  });

  it('counts one finish of a graph that stays outside the sync scope while it is recovered', () => {
    const finishes = () => {
      const attempt = progress.startAttempt('g');
      attempt.actionEnded('complete');
      attempt.attemptEnded('terminal');
      return takeLine().graphsReached;
    };
    progress.assetStored('g');
    expect([finishes(), finishes()]).toEqual([1, 0]);
  });

  it.each([{ when: 'while its attempt runs', reached: 1 }, { when: 'after its attempt has ended', reached: 0 }])(
    'keeps a graph outside the sync scope only as long as its attempt runs, when enough others store something $when: $reached', ({ reached }) => {
      const attempt = progress.startAttempt('g');
      progress.assetStored('g');
      if (reached === 1) othersStore();
      attempt.attemptEnded('no-progress');
      if (reached === 0) othersStore();
      const next = progress.startAttempt('g');
      next.actionEnded('complete');
      next.attemptEnded('terminal');
      expect(takeLine().graphsReached).toBe(reached);
    },
  );

  it('forgets a graph that has just left the sync scope after those that were outside it before', async () => {
    const { recover } = node();
    othersStore();
    joinScope('g');
    progress.assetStored('g');
    leaveScope('g');
    expect(recovering()).toBe(0);
    await recover('g', 'done');
    expect(takeLine().graphsReached).toBe(1);
    await recover('single-0', 'done');
    expect(takeLine().graphsReached).toBe(0);
  });

  it('still knows a graph that stored something again after the sync scope lost more graphs than are kept', async () => {
    const { recover } = node();
    const graphs = Array.from({ length: SYNC_PROGRESS_MAX_COUNTED_IDS + 5 }, (_, index) => `g${index}`);
    joinScope(...graphs);
    for (const graph of graphs) progress.assetStored(graph);
    setScope([]);
    progress.assetStored('g0');
    await recover('g0', 'done');
    expect(takeLine().graphsReached).toBe(1);
  });

  it('looks at a write only at its graph and those it displaces, however many the node syncs', async () => {
    const { recover } = node();
    const graphs = Array.from({ length: 5_000 }, (_, index) => `g${index}`);
    const scope = new CountingScope(graphs);
    setScope(graphs, scope);
    let mostRead = 0;
    const store = (graph: string) => { mostRead = Math.max(mostRead, scope.reads(() => progress.assetStored(graph))); };
    // A write that walks over the scope would show, however it does it.
    const recorded = vi.spyOn(syncProgressUsage, 'recordAssetStored');
    for (const walk of [() => [...scope], () => new Set(scope), () => scope.forEach(() => {}), () => [...scope.keys()], () => [...scope.entries()]]) {
      recorded.mockImplementationOnce(() => { walk(); });
      mostRead = 0;
      store('g0');
      expect(mostRead).toBeGreaterThanOrEqual(graphs.length);
    }
    recorded.mockRestore();
    mostRead = 0;
    for (const graph of graphs) store(graph);
    for (let index = 0; index < 3_000; index += 1) store(`outside-${index}`);
    expect(mostRead).toBeLessThan(10);

    setScope(graphs.slice(1));
    for (let index = 0; index < 3_000; index += 1) progress.assetStored(`later-${index}`);
    syncProgressUsage.reset();
    for (const graph of ['g1', 'g4999']) await recover(graph, 'done');
    expect(takeLine().graphsReached).toBe(2);
    // This one left the scope before the last 3,000 were stored.
    await recover('g0', 'done');
    expect(takeLine().graphsReached).toBe(0);
  });

  it.each([
    { newer: SYNC_PROGRESS_MAX_COUNTED_IDS - 1, reached: 1 }, { newer: SYNC_PROGRESS_MAX_COUNTED_IDS, reached: 0 },
  ])('of the graphs outside the sync scope, knows the finish of one after $newer newer ones: $reached', async ({ newer, reached }) => {
    const { recover } = node();
    othersStore(SYNC_PROGRESS_MAX_COUNTED_IDS, 'older');
    progress.assetStored('g');
    othersStore(newer, 'newer');
    await recover('g', 'done');
    expect(takeLine().graphsReached).toBe(reached);
  });

  it('counts a graph whose attempt broke off once a peer was asked, and forgets one that broke off before', async () => {
    let admissions = 0;
    const { recover } = node({ admit: async () => {
      admissions += 1;
      if (admissions !== 2) throw new Error('node stops');
      return true;
    } });
    progress.assetStored('before');
    await expect(recover('before', 'done')).rejects.toThrow('node stops');
    expect(recovering()).toBe(0);
    // No attempt runs any more, so it makes room like any other graph once it leaves the sync scope.
    leaveScope('before');
    othersStore();

    await expect(recover('after', 'reads')).rejects.toThrow('node stops');
    expect(recovering()).toBe(1);

    const later = node();
    for (const graph of ['before', 'after']) await later.recover(graph, 'done');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 0 });
  });
});

/** What the runner reports of the actions of every attempt from now on. */
function observations(): readonly RecoveryObservation[] {
  const reported: RecoveryObservation[] = [];
  const startAttempt = progress.startAttempt.bind(progress);
  progress.startAttempt = (graph) => {
    const attempt = startAttempt(graph);
    return { ...attempt, actionEnded: (observation) => { reported.push(observation); attempt.actionEnded(observation); } };
  };
  return reported;
}

it.each<{ name: string; steps: Step[]; exact?: ExactRequest; showed: RecoveryObservation[] }>([
  { name: 'a peer that goes further, then the boundary', steps: ['reads', 'done'], showed: ['answered', 'complete'] },
  { name: 'missing assets, fetched and confirmed', steps: ['missing', 'done'], showed: ['answered', 'answered', 'complete'] },
  { name: 'missing assets that the peer did not have', steps: ['missing', 'done'],
    exact: () => exactRecoveryActionOutcome(createIncompleteDurableSyncResult(), true, 'work-started'), showed: ['answered', 'failed', 'complete'] },
  { name: 'a request for missing assets that threw', steps: ['missing', 'done'],
    exact: exactReset, showed: ['answered', 'failed', 'complete'] },
  { name: 'a request for missing assets that threw before its work started', steps: ['missing', 'done'],
    exact: exactNeverStarts, showed: ['answered', 'no-verdict', 'complete'] },
  ...[false, true].map((complete) => ({ name: `a request for ${complete ? 'no longer' : 'still'} missing assets that never reached the peer`,
    steps: ['missing', 'done'] satisfies Step[],
    exact: () => exactRecoveryActionOutcome({ ...createIncompleteDurableSyncResult(), complete }, true, 'not-started'),
    showed: ['answered', 'no-verdict', 'complete'] satisfies RecoveryObservation[] })),
  { name: 'a request for missing assets without a slot', steps: ['missing'],
    exact: () => exactRecoveryActionOutcome(createIncompleteDurableSyncResult(), false, 'local-admission-deferred'), showed: ['answered', 'no-verdict'] },
  { name: 'a peer that did not serve', steps: ['short'], showed: ['failed'] },
  { name: 'a peer that denied the graph', steps: ['denied'], showed: ['failed'] },
  { name: 'a slice that threw', steps: ['fails'], showed: ['failed'] },
  { name: 'a slice that threw before its work started', steps: ['never starts'], showed: ['no-verdict'] },
  { name: 'a slice that threw after the peer had gone further', steps: ['reads', 'fails'], showed: ['answered', 'failed'] },
  { name: 'a graph that is not synced this way', steps: ['excluded'], showed: ['no-verdict'] },
  { name: 'a peer that is asked again from the start', steps: ['refuses boundary', 'short'], showed: ['no-verdict', 'failed'] },
  { name: 'a peer that has nothing', steps: ['empty'], showed: ['empty'] },
])('says of every action what it showed: $name', async ({ steps, exact, showed }) => {
  const reported = observations();
  await node({ exact }).recover('g', ...steps);
  expect(reported).toEqual(showed);
});

it('says of an action without a free sync slot that it showed nothing', async () => {
  const reported = observations();
  const { recover, slots } = node();
  slots.free = false;
  await recover('g');
  expect(reported).toEqual(['no-verdict']);
});

it('counts a requested peer in probe backoff once for every slice that goes without it', async () => {
  await node({ backedOff: ['peer-bbbbbbbb'] }).recover('g', { stores: 1, outcome: 'reads' }, 'done');
  expect(takeLine()).toMatchObject({ peerSkips: 2, skippedPeers: 1 });
  await node().recover('g', 'done');
  expect(takeLine()).toMatchObject({ peerSkips: 0, skippedPeers: 0 });
});
