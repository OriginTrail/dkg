/**
 * #2063: what durable recovery tells the daemon's `sync_progress` line. The
 * line is only worth writing if its rule holds: graphs recover, and two lines
 * in a row without an asset stored or a graph finished, mean a stuck node.
 * durable-recovery-progress.test.ts has what the record that the runner tells keeps of the graphs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncProgressUsage, type SyncProgressSnapshot } from '@origintrail-official/dkg-core';
import { getSyncCheckpointKey, MemorySyncCheckpointStore } from '../src/sync/checkpoint/state.js';
import {
  exactRecoveryActionOutcome, type ExactRecoveryActionOutcome, type RecoveryObservation,
} from '../src/sync/durable-recovery-action.js';
import { DurableRecoveryProgress } from '../src/sync/durable-recovery-progress.js';
import { createIncompleteDurableSyncResult } from '../src/sync/durable-progress.js';
import type { DurableRecoveryRoundOutcome } from '../src/sync/durable-recovery-round.js';
import {
  DurableRecoveryRunner, type DurableRecoveryExecutionOutcome, type DurableRecoveryRunnerDependencies,
} from '../src/sync/durable-recovery-runner.js';
import type { DurableSyncAdmissionBoundary } from '../src/sync/requester/admission-boundary.js';
import { syncScopeOwner } from './_helpers/sync-scope.js';

const LINE_MS = 5 * 60_000;

/**
 * How one slice of a graph ends. `reads` moves the checkpoint over content the node already
 * holds. `empty` is a peer that has nothing for the graph. `refuses boundary`: its rows did not
 * fit where the slice resumed, so it is asked again from the start. `excluded`: this node does
 * not sync the graph this way. `fails`: the slice throws once its work has started. `never starts`:
 * it throws before that. `checks on` and `waits`: the store was too slow to say of every asset whether the node holds
 * it. After `waits` the attempt ends, because a full download found the graph complete a while ago.
 */
type Outcome = 'short' | 'done' | 'reads' | 'empty' | 'denied' | 'rejected' | 'fails' | 'never starts' | 'missing' | 'refuses boundary' | 'excluded'
  | 'checks on' | 'waits';
/**
 * One slice. `stores` is the number of assets it writes that the node lacked, as the store step
 * reports them (durable-recovery-held-copy.test.ts covers that step).
 */
type Slice = Outcome | { stores: number; outcome: 'short' | 'done' | 'reads' };
/** A slice, or something that happens before the next one. */
type Step = Slice | (() => void);

const round = (result: Partial<DurableRecoveryRoundOutcome['result']>, decision: DurableRecoveryRoundOutcome['decision']): DurableRecoveryRoundOutcome => (
  { result: { ...createIncompleteDurableSyncResult(), ...result }, decision });

/** An exact request, which says when its work starts or that it is put off. */
type ExactRequest = (admission: DurableSyncAdmissionBoundary) => ExactRecoveryActionOutcome;
const exactReset: ExactRequest = (admission) => { admission.startWork(); throw new Error('peer reset'); };
const exactNeverStarts: ExactRequest = () => { throw new Error('local failure'); };
const exactWithoutThem: ExactRequest = (admission) => {
  admission.startWork();
  return exactRecoveryActionOutcome(createIncompleteDurableSyncResult(), true);
};

/** What the node of a test knows of its graphs: its runner and its store step share it. */
let progress: DurableRecoveryProgress;
/** What the node syncs. It subscribes to a graph when a test first recovers it there. */
let owner: ReturnType<typeof syncScopeOwner>;

/**
 * A request that is refused a sync slot counts the deferral itself. The real one does so in
 * sync-control-plane-reserve.test.ts, through the node's sync admission.
 */
const refusedSlot = (graph: string, admission: DurableSyncAdmissionBoundary): Partial<DurableRecoveryRoundOutcome['result']> => {
  admission.defer();
  syncProgressUsage.recordDurableDeferral(graph);
  return { deferredBackpressure: 1 };
};

/** One node's recovery runner. Its sync slots are free unless `slots.free` says otherwise. */
function node(options: {
  peers?: string[]; backedOff?: string[]; admit?: () => Promise<boolean>; exact?: ExactRequest;
} = {}) {
  const store = new MemorySyncCheckpointStore();
  const runner = new DurableRecoveryRunner({ observer: progress });
  const slots = { free: true };
  const plans = new Map<string, Step[]>();

  const slice = (graph: string, peerId: string, admission: DurableSyncAdmissionBoundary): DurableRecoveryRoundOutcome => {
    if (!slots.free) return round(refusedSlot(graph, admission), { strategy: 'not-started' });
    const plan = plans.get(graph)!;
    let next = plan.shift() ?? 'short';
    while (typeof next === 'function') { next(); next = plan.shift() ?? 'short'; }
    const { stores, outcome } = typeof next === 'object' ? next : { stores: 0, outcome: next };
    if (outcome === 'never starts') throw new Error('local failure');
    if (outcome === 'excluded') return round({}, { strategy: 'not-started' });
    admission.startWork();
    for (let asset = 0; asset < stores; asset += 1) progress.assetStored(graph);
    if (outcome === 'reads') {
      const key = getSyncCheckpointKey(peerId, graph, false, 'data');
      store.set(key, (store.get(key)?.offset ?? 0) + 1);
    }
    switch (outcome) {
      case 'fails': throw new Error('peer reset');
      case 'denied': return round({ deniedPhases: 1 }, { strategy: 'not-started' });
      case 'rejected': return round({ rejectedKcs: 1 }, { strategy: 'full', continuation: 'full-graph' });
      case 'refuses boundary': return round({ failedPhases: 1 }, {
        strategy: 'full', continuation: 'full-graph', resumeRejection: { manifestDigest: `sha256:${'a'.repeat(64)}`, offset: 1 },
      });
      case 'missing': return round({}, { strategy: 'exact-missing', batches: [[{ ual: 'did:dkg:test/1/2', assertionVersion: '1' }]] });
      case 'checks on': case 'waits': return round({}, { strategy: 'exact-missing', batches: [], unchecked: { assets: 3, wait: outcome === 'waits' } });
      case 'done': case 'empty': return round({ complete: true, emptyResponses: outcome === 'empty' ? 1 : 0 }, { strategy: 'legacy' });
      default: return round({}, { strategy: 'full', continuation: 'full-graph' });
    }
  };

  /** Asks for a recovery of the graph, whose next slices take `steps` in turn; after them every slice ends short. */
  const recover = (graph: string, ...steps: Step[]) => {
    if (!plans.has(graph)) owner.addSyncContextGraph(graph);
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
      executeSlice: async (peerId, _recovery, admission) => slice(graph, peerId, admission),
      executeExactSlice: async (_peerId, _assetUals, admission) => {
        if (!slots.free) {
          return exactRecoveryActionOutcome({ ...createIncompleteDurableSyncResult(), ...refusedSlot(graph, admission) }, true);
        }
        if (options.exact) return options.exact(admission);
        admission.startWork();
        progress.assetStored(graph);
        return exactRecoveryActionOutcome({ ...createIncompleteDurableSyncResult(), complete: true }, true);
      },
      logDebug: () => {}, logInfo: () => {}, logWarn: () => {},
      admissionAvailable: () => slots.free,
      inRecoveryScope: () => owner.syncScope.has(graph),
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
  owner = syncScopeOwner();
  progress = new DurableRecoveryProgress(owner.syncScope);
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

  it('show every waiting graph, which asks again at least every 75 seconds, also once it asks as seldom as it ever does', async () => {
    // The random part of each delay at its largest.
    const random = vi.spyOn(Math, 'random').mockReturnValue(1 - Number.EPSILON);
    const graphs = ['a', 'b', 'c'];
    // When each graph was put off, from its first refusal on.
    const putOffAt = new Map<string, number[]>(graphs.map((graph) => [graph, []]));
    const record = syncProgressUsage.recordDurableDeferral.bind(syncProgressUsage);
    const deferrals = vi.spyOn(syncProgressUsage, 'recordDurableDeferral').mockImplementation((graph) => {
      putOffAt.get(graph)!.push(Date.now());
      record(graph);
    });
    try {
      const { recover, slots } = node();
      slots.free = false;
      for (const graph of graphs) expect((await recover(graph, 'done')).outcome).toBe('deferred');
      syncProgressUsage.reset();
      const windows: SyncProgressSnapshot[] = [];
      for (let window = 0; window < 10; window += 1) {
        await vi.advanceTimersByTimeAsync(75_000);
        windows.push(syncProgressUsage.take());
      }
      for (const graph of graphs) {
        // The time since the last one counts as well: a graph that no longer asks would show there.
        const times = [...putOffAt.get(graph)!, Date.now()];
        const gaps = times.slice(1).map((time, index) => time - times[index]!);
        expect(gaps[0]).toBe(1_249);
        expect(Math.max(...gaps)).toBe(74_999);
      }
      expect(windows.map(({ deferredGraphs }) => deferredGraphs)).toEqual(windows.map(() => 3));
      // The delay grows: many asks in the first window, and one of each graph in the later ones.
      expect(windows[0]!.durableDeferrals).toBeGreaterThan(9);
      expect(windows.slice(2).map(({ durableDeferrals }) => durableDeferrals)).toEqual(windows.slice(2).map(() => 3));
    } finally { deferrals.mockRestore(); random.mockRestore(); }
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
    { name: 'was answered without them', exact: exactWithoutThem, recovers: 1 },
    { name: 'never started', exact: exactNeverStarts, recovers: 0 },
  ])('of a graph whose request for missing assets $name before it found no slot, counts $recovers', async ({ exact, recovers }) => {
    const { recover, slots } = node({ exact: (admission) => { slots.free = false; return exact(admission); } });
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

  it('counts a graph with an earlier unconfirmed asset from the first answer of its attempt', async () => {
    const { recover } = node();
    const during: number[] = [];
    const look = () => { during.push(recovering()); };
    progress.assetStored('g');
    await recover('g', look, 'refuses boundary', look, 'reads', look, 'done');
    expect(during).toEqual([0, 0, 1]);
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

  it('does not count a complete graph that a slow store cannot confirm, also when its metadata takes several slices', async () => {
    const { recover } = node();
    await recover('g', { stores: 1, outcome: 'done' });
    takeLine();
    for (const steps of [['waits'], ['checks on', 'waits'], ['reads', 'waits'], ['reads', 'checks on', 'waits']] satisfies Step[][]) {
      expect((await recover('g', ...steps)).outcome).toBe('no-progress');
      expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 0, assetsStored: 0 });
    }
    // An earlier failure counts no longer: a peer served the graph since, and nothing is known to be missing.
    await recover('g', 'fails');
    expect(recovering()).toBe(1);
    await recover('g', 'waits');
    expect(recovering()).toBe(0);
  });

  it('counts a graph with missing assets that it stored until a slow store has confirmed it', async () => {
    const { recover } = node();
    await recover('g', { stores: 1, outcome: 'done' });
    takeLine();
    expect((await recover('g', 'missing', 'waits')).outcome).toBe('no-progress');
    expect(takeLine()).toMatchObject({ graphsRecovering: 1, graphsReached: 0, assetsStored: 1 });
    await recover('g', 'waits');
    expect(recovering()).toBe(1);
    await recover('g', 'checks on', 'done');
    expect(takeLine()).toMatchObject({ graphsRecovering: 0, graphsReached: 1 });
  });

  it('leaves out a graph this node does not sync this way', async () => {
    const { recover } = node();
    await recover('excluded', 'excluded', 'excluded');
    expect(recovering()).toBe(0);
  });

  it('counts a graph whose attempt broke off once a peer was asked, and none that broke off before', async () => {
    let admissions = 0;
    const { recover } = node({ admit: async () => {
      admissions += 1;
      if (admissions !== 2) throw new Error('node stops');
      return true;
    } });
    progress.assetStored('before');
    await expect(recover('before', 'done')).rejects.toThrow('node stops');
    expect(recovering()).toBe(0);
    await expect(recover('after', 'reads')).rejects.toThrow('node stops');
    expect(recovering()).toBe(1);
  });
});

/** What the runner tells of every attempt from now on: what each action showed, and how each attempt ended. */
function observations() {
  const showed: RecoveryObservation[] = [];
  const ended: Array<DurableRecoveryExecutionOutcome | undefined> = [];
  const startAttempt = progress.startAttempt.bind(progress);
  progress.startAttempt = (graph) => {
    const attempt = startAttempt(graph);
    return {
      actionEnded: (observation) => { showed.push(observation); attempt.actionEnded(observation); },
      attemptEnded: (outcome) => { ended.push(outcome); attempt.attemptEnded(outcome); },
    };
  };
  return { showed, ended };
}

const nodeStops = new Error('node stops');
it.each<{ name: string; steps: Step[]; ended: DurableRecoveryExecutionOutcome | undefined; slot?: boolean; admit?: () => Promise<boolean> }>([
  { name: 'found the graph complete', steps: ['done'], ended: 'terminal' },
  { name: 'was answered by a peer without the graph', steps: ['empty'], ended: 'terminal' },
  { name: 'ended short', steps: ['short'], ended: 'no-progress' },
  { name: 'left a graph as it is that a slow store cannot confirm', steps: ['waits'], ended: 'no-progress' },
  { name: 'was put off', steps: [], slot: false, ended: 'deferred' },
  { name: 'was broken off', steps: ['done'], admit: async () => { throw nodeStops; }, ended: undefined },
])('ends an attempt that $name once, with its outcome', async ({ steps, ended, slot = true, admit }) => {
  const reported = observations();
  const { recover, slots } = node({ admit });
  slots.free = slot;
  const attempt = recover('g', ...steps);
  if (ended === undefined) await expect(attempt).rejects.toBe(nodeStops);
  else await expect(attempt).resolves.toMatchObject({ outcome: ended });
  expect(reported.ended).toEqual([ended]);
});

it.each<{ name: string; steps: Step[]; exact?: ExactRequest; showed: RecoveryObservation[] }>([
  { name: 'a peer that goes further, then the boundary', steps: ['reads', 'done'], showed: ['answered', 'complete'] },
  { name: 'missing assets, fetched and confirmed', steps: ['missing', 'done'], showed: ['answered', 'answered', 'complete'] },
  { name: 'missing assets that the peer did not have', steps: ['missing', 'done'],
    exact: exactWithoutThem, showed: ['answered', 'failed', 'complete'] },
  { name: 'a request for missing assets that threw', steps: ['missing', 'done'],
    exact: exactReset, showed: ['answered', 'failed', 'complete'] },
  { name: 'a request for missing assets that threw before its work started', steps: ['missing', 'done'],
    exact: exactNeverStarts, showed: ['answered', 'no-verdict', 'complete'] },
  ...[false, true].map((complete) => ({ name: `a request for ${complete ? 'no longer' : 'still'} missing assets that never reached the peer`,
    steps: ['missing', 'done'] satisfies Step[],
    exact: () => exactRecoveryActionOutcome({ ...createIncompleteDurableSyncResult(), complete }, true),
    showed: ['answered', 'no-verdict', 'complete'] satisfies RecoveryObservation[] })),
  { name: 'a request for missing assets without a slot', steps: ['missing'],
    exact: (admission) => { admission.defer(); return exactRecoveryActionOutcome(createIncompleteDurableSyncResult(), false); }, showed: ['answered', 'no-verdict'] },
  { name: 'a peer that did not serve', steps: ['short'], showed: ['failed'] },
  { name: 'a peer that denied the graph', steps: ['denied'], showed: ['failed'] },
  { name: 'a slice that threw', steps: ['fails'], showed: ['failed'] },
  { name: 'a slice that threw before its work started', steps: ['never starts'], showed: ['no-verdict'] },
  { name: 'a slice that threw after the peer had gone further', steps: ['reads', 'fails'], showed: ['answered', 'failed'] },
  { name: 'a graph that is not synced this way', steps: ['excluded'], showed: ['no-verdict'] },
  { name: 'a peer that is asked again from the start', steps: ['refuses boundary', 'short'], showed: ['no-verdict', 'failed'] },
  { name: 'a peer that has nothing', steps: ['empty'], showed: ['empty'] },
  { name: 'a store too slow for the whole check, which goes on and then waits', steps: ['checks on', 'waits'], showed: ['no-verdict', 'unconfirmed'] },
])('says of every action what it showed: $name', async ({ steps, exact, showed }) => {
  const reported = observations();
  await node({ exact }).recover('g', ...steps);
  expect(reported.showed).toEqual(showed);
});

it('says of an action without a free sync slot that it showed nothing', async () => {
  const reported = observations();
  const { recover, slots } = node();
  slots.free = false;
  await recover('g');
  expect(reported.showed).toEqual(['no-verdict']);
});

it('counts a requested peer in probe backoff once for every slice that goes without it', async () => {
  await node({ backedOff: ['peer-bbbbbbbb'] }).recover('g', { stores: 1, outcome: 'reads' }, 'done');
  expect(takeLine()).toMatchObject({ peerSkips: 2, skippedPeers: 1 });
  await node().recover('g', 'done');
  expect(takeLine()).toMatchObject({ peerSkips: 0, skippedPeers: 0 });
});
