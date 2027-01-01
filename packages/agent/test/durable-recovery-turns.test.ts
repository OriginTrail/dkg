import { collectCatchupAttempts } from '../src/sync/catchup-attempt-totals.js';
import { describe, expect, it, vi } from 'vitest';
import {
  DURABLE_RECOVERY_PARKED_IDLE_MS,
  DurableRecoveryTurns,
  durableRecoveryRetryDelayMs,
  type DurableRecoveryRetry,
} from '../src/sync/durable-recovery-turns.js';
import { DurableRecoveryRunner, type DurableRecoveryRunnerDependencies } from '../src/sync/durable-recovery-runner.js';
import { exactRecoveryActionOutcome, type ExactRecoveryActionOutcome } from '../src/sync/durable-recovery-action.js';
import { manualClock } from './_helpers/manual-clock.js';
import { getSyncCheckpointKey, MemorySyncCheckpointStore } from '../src/sync/checkpoint/state.js';
import { createIncompleteDurableSyncResult } from '../src/sync/durable-progress.js';
import type { DurableRecoveryRoundOutcome } from '../src/sync/durable-recovery-round.js';
import type { DurableSyncAdmissionBoundary } from '../src/sync/requester/admission-boundary.js';

const macrotask = () => new Promise<void>((resolve) => { setImmediate(resolve); });

/** Let the owners run until `done` holds, within a bounded number of event-loop turns, and at least one. */
async function settle(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 100; turn += 1) {
    await macrotask();
    if (done()) return;
  }
  expect(done()).toBe(true);
}

/** A retry that records its runs; `admissible` stands for the admission's answer. */
function retryOf(runs: string[], graph: string, admissible: () => boolean = () => true): DurableRecoveryRetry {
  return { run: () => { runs.push(graph); }, admissible };
}

describe('durable recovery turns', () => {
  it('backs off 1 s doubling to 60 s, plus up to a quarter more', () => {
    expect([1, 2, 3, 6, 7, 40].map((refusals) => durableRecoveryRetryDelayMs(refusals, () => 0)))
      .toEqual([1_000, 2_000, 4_000, 32_000, 60_000, 60_000]);
    expect(durableRecoveryRetryDelayMs(1, () => 0.999)).toBe(1_249);
    expect(durableRecoveryRetryDelayMs(7, () => 0.999)).toBe(74_985);
  });

  it('asks the admission after each back-off, and retries a graph only when it would take its slice', () => {
    const { clock, advance } = manualClock();
    const turns = new DurableRecoveryTurns(clock);
    const asked: number[] = [];
    const runs: string[] = [];
    let free = false;
    const retry = retryOf(runs, 'g', () => {
      asked.push(clock.now());
      return free;
    });
    turns.sliceStarting('g');
    turns.refused('g', retry);
    expect(turns.isDeferred('g')).toBe(true);

    // While the slot stays taken, each back-off counts as one more refusal, without a round.
    advance(200_000);
    expect(asked).toEqual([1_000, 3_000, 7_000, 15_000, 31_000, 63_000, 123_000, 183_000]);
    expect(runs).toEqual([]);
    free = true;
    advance(60_000);
    expect(runs).toEqual(['g']);
    expect(turns.isDeferred('g')).toBe(false);
  });

  it('retries during another graph\'s slice, but never while a turn is being handed over', () => {
    const { clock, advance } = manualClock();
    const turns = new DurableRecoveryTurns(clock);
    const runs: string[] = [];
    turns.sliceStarting('a');
    turns.refused('b', retryOf(runs, 'b'));
    turns.refused('c', retryOf(runs, 'c'));
    turns.sliceRan('a');
    void turns.handOver('a', retryOf(runs, 'a'));
    expect(runs).toEqual(['b']);

    // c's back-off ends while b has not started the slice it was handed: c waits.
    advance(10_000);
    expect(runs).toEqual(['b']);
    // Once b's slice starts, c may ask for a slot another slot frees.
    turns.sliceStarting('b');
    advance(1_000);
    expect(runs).toEqual(['b', 'c']);
  });

  it('reports each ask that puts a waiting graph off again, also while a turn is being handed over', () => {
    const { clock, advance } = manualClock();
    const putOff: string[] = [];
    const turns = new DurableRecoveryTurns(clock, (graph) => { putOff.push(graph); });
    const runs: string[] = [];
    turns.sliceStarting('a');
    turns.refused('b', retryOf(runs, 'b'));
    turns.refused('c', retryOf(runs, 'c'));
    turns.sliceRan('a');
    void turns.handOver('a', retryOf(runs, 'a'));
    expect(runs).toEqual(['b']);
    // The refusals of b and c are the admission's to count, and a gave its slot away.
    expect(putOff).toEqual([]);

    // b does not start the slice it was handed. c asks again every second: its delay does not grow.
    for (let second = 1; second <= 5; second += 1) {
      advance(1_000);
      expect(putOff.splice(0)).toEqual(['c']);
      expect(turns.isDeferred('c')).toBe(true);
    }
    expect(runs).toEqual(['b']);
    // The ask that gets a slot puts nothing off.
    turns.sliceStarting('b');
    advance(1_000);
    expect(runs).toEqual(['b', 'c']);
    expect(putOff).toEqual([]);
  });

  it('hands the slot on in the order graphs waited, and lets a continuing owner wait at the back', async () => {
    const { clock } = manualClock();
    const turns = new DurableRecoveryTurns(clock);
    const runs: string[] = [];
    const resumed: string[] = [];
    const handOver = (graph: string) => {
      void turns.handOver(graph, retryOf(runs, graph)).then((turn) => { resumed.push(`${graph}:${turn}`); });
    };

    turns.sliceStarting('a');
    turns.refused('b', retryOf(runs, 'b'));
    turns.refused('c', retryOf(runs, 'c'));
    turns.sliceRan('a');
    handOver('a');
    expect(runs).toEqual(['b']);

    turns.sliceStarting('b');
    turns.sliceRan('b');
    handOver('b');
    expect(runs).toEqual(['b', 'c']);

    turns.sliceStarting('c');
    turns.sliceRan('c');
    turns.roundEnded('c');
    await Promise.resolve();
    expect(resumed).toEqual(['a:true']);

    // b waited while a's next slice ran: b's turn, then a's.
    turns.sliceStarting('a');
    turns.sliceRan('a');
    handOver('a');
    await Promise.resolve();
    expect(resumed).toEqual(['a:true', 'b:true']);
    turns.sliceStarting('b');
    turns.sliceRan('b');
    turns.roundEnded('b');
    await Promise.resolve();
    expect(resumed).toEqual(['a:true', 'b:true', 'a:true']);

    // Alone in line, a keeps its turn.
    turns.sliceStarting('a');
    turns.sliceRan('a');
    await expect(turns.handOver('a', retryOf(runs, 'a'))).resolves.toBe(true);
    expect(runs).toEqual(['b', 'c']);
  });

  it('passes a slot its graph could not use to the first waiting owner that can, without trying the graphs that cannot', async () => {
    const { clock } = manualClock();
    const turns = new DurableRecoveryTurns(clock);
    const runs: string[] = [];
    const resumed: string[] = [];
    let cFits = false;
    turns.sliceStarting('s');
    turns.refused('b', retryOf(runs, 'b'));
    turns.refused('c', retryOf(runs, 'c', () => cFits));
    turns.sliceRan('s');
    void turns.handOver('s', retryOf(runs, 's')).then((turn) => { resumed.push(`s:${turn}`); });
    expect(runs).toEqual(['b']);

    // Other work took b's kind of slot first: the slot goes to s, whose kind is free. c, whose kind is
    // not, is not tried; b keeps its place and asks again after its back-off.
    turns.sliceStarting('b');
    turns.refused('b', retryOf(runs, 'b'));
    await Promise.resolve();
    expect(resumed).toEqual(['s:true']);
    expect(runs).toEqual(['b']);
    expect(turns.isDeferred('b')).toBe(true);
    expect(turns.isDeferred('c')).toBe(true);

    // With no graph in line whose slice would be taken, s keeps its turn and does not wait.
    turns.sliceStarting('s');
    turns.sliceRan('s');
    turns.refused('b', retryOf(runs, 'b', () => false));
    await expect(turns.handOver('s', retryOf(runs, 's'))).resolves.toBe(true);
    // Once c's kind is free, the slot s releases goes to c.
    cFits = true;
    turns.roundEnded('s');
    expect(runs).toEqual(['b', 'c']);
  });

  it('resumes a parked owner when a slot passed on after another graph\'s slice is refused', async () => {
    const { clock } = manualClock();
    const turns = new DurableRecoveryTurns(clock);
    const runs: string[] = [];
    let aTurn: boolean | undefined;
    turns.sliceStarting('a');
    turns.refused('b', retryOf(runs, 'b'));
    turns.refused('c', retryOf(runs, 'c'));
    turns.sliceRan('a');
    void turns.handOver('a', retryOf(runs, 'a')).then((turn) => { aTurn = turn; });
    expect(runs).toEqual(['b']);
    // b runs and is complete: the slot goes to c, which waited before a.
    turns.sliceStarting('b');
    turns.sliceRan('b');
    turns.roundEnded('b');
    expect(runs).toEqual(['b', 'c']);
    // c cannot use it after all. a can, and resumes at once, without a timer.
    turns.sliceStarting('c');
    turns.refused('c', retryOf(runs, 'c'));
    await Promise.resolve();
    expect(aTurn).toBe(true);
    expect(runs).toEqual(['b', 'c']);
  });

  it('passes on a turn its graph did not use, keeps the place of a graph refused in its turn, and passes nothing on for a retry', () => {
    const { clock, advance } = manualClock();
    const turns = new DurableRecoveryTurns(clock);
    const runs: string[] = [];

    turns.sliceStarting('a');
    turns.refused('b', retryOf(runs, 'b'));
    turns.refused('c', retryOf(runs, 'c'));
    turns.refused('d', retryOf(runs, 'd'));
    turns.roundEnded('a');
    expect(runs).toEqual(['b']);

    // b's round found no peer: its turn goes to c.
    turns.roundEnded('b');
    expect(runs).toEqual(['b', 'c']);

    // Other work took the slot before c's slice: c keeps its place, and nobody else is woken.
    turns.sliceStarting('c');
    turns.refused('c', retryOf(runs, 'c'));
    expect(runs).toEqual(['b', 'c']);
    expect(turns.isDeferred('c')).toBe(true);

    // A graph not in line runs a slice and ends: the slot goes to c again, ahead of d.
    turns.sliceStarting('e');
    turns.sliceRan('e');
    turns.roundEnded('e');
    expect(runs).toEqual(['b', 'c', 'c']);
    turns.roundEnded('c');
    expect(runs).toEqual(['b', 'c', 'c', 'd']);

    // A graph retried after its back-off holds no slot to pass on when its round ends unused.
    turns.roundEnded('d');
    turns.refused('f', retryOf(runs, 'f'));
    advance(1_000);
    expect(runs).toEqual(['b', 'c', 'c', 'd', 'f']);
    turns.refused('g', retryOf(runs, 'g', () => false));
    turns.refused('h', retryOf(runs, 'h'));
    turns.roundEnded('f');
    expect(runs).toEqual(['b', 'c', 'c', 'd', 'f']);
  });

  it('keeps a parked owner waiting while slices run, and stops it once none has run for the idle bound', async () => {
    const { clock, advance } = manualClock();
    const turns = new DurableRecoveryTurns(clock);
    const runs: string[] = [];
    // The slot is free when a slice releases it, and then taken again by other work.
    let free = true;
    const fits = () => free;
    turns.sliceStarting('a');
    turns.refused('d1', retryOf(runs, 'd1', fits));
    turns.refused('d2', retryOf(runs, 'd2', fits));
    turns.sliceRan('a');
    let aTurn: boolean | undefined;
    void turns.handOver('a', retryOf(runs, 'a', () => false)).then((turn) => { aTurn = turn; });
    expect(runs).toEqual(['d1']);
    // d1 uses the slot it was handed, and its graph is complete: the slot goes to d2, which waited before a.
    turns.sliceStarting('d1');
    turns.sliceRan('d1');
    turns.roundEnded('d1');
    expect(runs).toEqual(['d1', 'd2']);
    // Other work took the slot first: no graph-owned slice holds a turn, and a's kind is taken too.
    free = false;
    turns.sliceStarting('d2');
    turns.refused('d2', retryOf(runs, 'd2', fits));

    // A slice of another graph runs halfway through: the wait starts over from it.
    advance(DURABLE_RECOVERY_PARKED_IDLE_MS / 2);
    turns.sliceStarting('y');
    turns.sliceRan('y');
    turns.roundEnded('y');
    expect(runs).toEqual(['d1', 'd2']);
    advance(DURABLE_RECOVERY_PARKED_IDLE_MS - 1);
    await Promise.resolve();
    expect(aTurn).toBeUndefined();

    advance(1);
    await Promise.resolve();
    expect(aTurn).toBe(false);
    expect(turns.isDeferred('a')).toBe(true);
    // a waits as a refused graph now. Its own kind of slot stays taken, so only d2 is retried once the slot is free.
    free = true;
    advance(2_000);
    expect(runs).toEqual(['d1', 'd2', 'd2']);
  });

  it('reports a parked owner that stops waiting once, and no hand-over or stop', async () => {
    const { clock, advance } = manualClock();
    const putOff: string[] = [];
    const turns = new DurableRecoveryTurns(clock, (graph) => { putOff.push(graph); });
    const runs: string[] = [];
    // The slot is free when a's slice releases it, and b's round takes it. Then other work holds it.
    let free = true;
    const fits = () => free;
    const park = (stop?: AbortSignal) => {
      free = true;
      turns.sliceStarting('a');
      turns.refused('b', retryOf(runs, 'b', fits));
      turns.sliceRan('a');
      const turn = turns.handOver('a', retryOf(runs, 'a', fits), stop);
      turns.sliceStarting('b');
      turns.sliceRan('b');
      free = false;
      return turn;
    };

    // b ends its round while the slot is free: a goes on, and nothing was put off.
    const resumed = park();
    free = true;
    turns.roundEnded('b');
    await expect(resumed).resolves.toBe(true);
    // The node stops while a waits.
    const stop = new AbortController();
    const stopped = park(stop.signal);
    stop.abort();
    await expect(stopped).resolves.toBe(false);
    turns.roundEnded('b');
    expect(putOff).toEqual([]);

    // Other work holds the slot until a stops waiting. Its first retry then finds the slot free.
    const parked = park();
    turns.roundEnded('b');
    advance(DURABLE_RECOVERY_PARKED_IDLE_MS - 1);
    expect(putOff).toEqual([]);
    advance(1);
    await expect(parked).resolves.toBe(false);
    expect(turns.isDeferred('a')).toBe(true);
    runs.length = 0;
    free = true;
    advance(1_000);
    expect(runs).toEqual(['a']);
    expect(putOff).toEqual(['a']);
  });

  it('keeps time with the process clock by default', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const turns = new DurableRecoveryTurns();
      const runs: string[] = [];
      turns.sliceStarting('a');
      turns.refused('b', retryOf(runs, 'b'));
      turns.sliceRan('a');
      const turn = turns.handOver('a', retryOf(runs, 'a'));
      expect(runs).toEqual(['b']);
      turns.sliceStarting('b');
      turns.sliceRan('b');
      turns.refused('c', retryOf(runs, 'c'));
      vi.advanceTimersByTime(1_250);
      expect(runs).toEqual(['b', 'c']);
      turns.roundEnded('b');
      await expect(turn).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops a parked owner waiting at once when the node stops', async () => {
    const { clock, advance } = manualClock();
    const turns = new DurableRecoveryTurns(clock);
    const runs: string[] = [];
    const stop = new AbortController();
    turns.sliceStarting('a');
    turns.refused('b', retryOf(runs, 'b'));
    turns.sliceRan('a');
    const turn = turns.handOver('a', retryOf(runs, 'a'), stop.signal);
    expect(runs).toEqual(['b']);

    stop.abort();
    await expect(turn).resolves.toBe(false);
    // Its graph leaves the line: nothing wakes it later.
    expect(turns.isDeferred('a')).toBe(false);
    turns.sliceStarting('b');
    turns.sliceRan('b');
    turns.roundEnded('b');
    advance(10 * DURABLE_RECOVERY_PARKED_IDLE_MS);
    expect(runs).toEqual(['b']);
    // An owner of a stopped node does not wait at all.
    turns.sliceStarting('c');
    turns.refused('d', retryOf(runs, 'd'));
    turns.sliceRan('c');
    await expect(turns.handOver('c', retryOf(runs, 'c'), stop.signal)).resolves.toBe(false);
  });
});

const PEERS = ['peer-aaaaaaaa', 'peer-bbbbbbbb'];
/** What a round or an exact request came to, once it has told its owner's boundary whether it got a slot. */
type Request<T> = (admission: DurableSyncAdmissionBoundary) => T;
const inSlot = <T>(outcome: T): Request<T> => (admission) => { admission.startWork(); return outcome; };
const refusedSlot = <T>(outcome: T): Request<T> => (admission) => { admission.defer(); return outcome; };
const ASSET = { ual: 'did:dkg:test/1/2', assertionVersion: '1' };
/** What the runner has recorded about one peer of one graph. */
const peerHealth = (runner: DurableRecoveryRunner, graph: string, peerId: string) => (
  runner as unknown as { healthByGraphPeer: Map<string, { attempts: number; successfulSlices: number }> }
).healthByGraphPeer.get(`${graph}\0${peerId}`);

/** What one slice of a graph does once it has the slot. */
type Step = 'progress' | 'meta' | 'missing' | 'done';

/**
 * Graph owners of one runner on a node with one durable-sync slot, plus one
 * slot of its own for each graph listed in `selected`, as a selected graph may
 * take a slot that background recovery may not. A slice that finds its slot
 * taken comes back deferred, as the admission defers it; a slice that takes it
 * holds it until the test releases the slice.
 */
function oneSlotNode(steps: Record<string, Step[]>, options: { selected?: readonly string[]; stop?: AbortSignal; catalog?: () => boolean | Promise<boolean> } = {}) {
  const outOfScope = new Set<string>();
  const { clock, advance } = manualClock();
  const store = new MemorySyncCheckpointStore();
  const putOff: string[] = [];
  const runner = new DurableRecoveryRunner({
    clock,
    observer: {
      startAttempt: () => ({ actionEnded: () => {}, attemptEnded: () => {} }),
      putOffAgain: (graph) => { putOff.push(graph); },
      peerSkipped: () => {},
    },
  });
  const selected = new Set(options.selected ?? []);
  let holder: string | undefined;
  const attempts: Array<{ graph: string; peerId: string }> = [];
  const asked: number[] = [];
  const refused: string[] = [];
  const ran: string[] = [];
  const pending: Array<{ graph: string; release: () => void }> = [];
  const warnings: string[] = [];
  const deferredResult = () => ({ ...createIncompleteDurableSyncResult(), deferredBackpressure: 1 });

  const dependencies = (graph: string): DurableRecoveryRunnerDependencies => ({
    checkpointStore: store,
    graphRoundRefusal: async () => await options.catalog?.() ? 'catalog-authoritative' as const : undefined,
    isRunning: () => true,
    resolvePreferredPeerId: async () => undefined,
    connectRequestedPeer: async () => {},
    primeConnections: async () => {},
    liveConnectionPeerIds: () => PEERS,
    admitPeer: async () => true,
    isPrivateContextGraph: async () => false,
    orderPeerIds: (peerIds) => [...peerIds],
    isSyncCapable: async () => true,
    executeSlice: async (peerId, recovery, admission): Promise<DurableRecoveryRoundOutcome> => {
      attempts.push({ graph, peerId });
      if (!selected.has(graph)) {
        if (holder !== undefined) {
          refused.push(graph);
          admission.defer();
          return { result: deferredResult(), decision: { strategy: 'not-started' } };
        }
        holder = graph;
      }
      admission.startWork();
      await new Promise<void>((release) => { pending.push({ graph, release }); });
      if (!selected.has(graph)) holder = undefined;
      ran.push(graph);
      const step = steps[graph]!.shift()!;
      recovery.meta.state = step === 'meta'
        ? { checkpointKey: `meta:${graph}`, quads: [], bytesReceived: 0, nextOffset: 1, rawNextOffset: 1 }
        : undefined;
      if (step === 'done') {
        return { result: { ...createIncompleteDurableSyncResult(), complete: true }, decision: { strategy: 'legacy' } };
      }
      if (step === 'missing') {
        // Other work takes the slot before the owner's exact request.
        holder = 'other';
        return { result: createIncompleteDurableSyncResult(), decision: { strategy: 'exact-missing', batches: [[ASSET]] } };
      }
      if (step === 'meta') return { result: { ...createIncompleteDurableSyncResult(), checkpointAdvances: 1 }, decision: { strategy: 'full', continuation: 'full-graph' } };
      const key = getSyncCheckpointKey(peerId, graph, false, 'data');
      store.set(key, (store.get(key)?.offset ?? 0) + 1);
      return { result: createIncompleteDurableSyncResult(), decision: { strategy: 'full', continuation: 'full-graph' } };
    },
    executeExactSlice: async (_peerId, _assetUals, admission) => {
      attempts.push({ graph, peerId: 'exact' });
      if (holder !== undefined) {
        refused.push(graph);
        admission.defer();
        return exactRecoveryActionOutcome(deferredResult(), false);
      }
      admission.startWork();
      return exactRecoveryActionOutcome({ ...createIncompleteDurableSyncResult(), complete: true }, true);
    },
    logDebug: () => {},
    logInfo: () => {},
    logWarn: (message) => { warnings.push(message); },
    stopSignal: () => options.stop,
    admissionAvailable: () => {
      asked.push(clock.now());
      return selected.has(graph) || holder === undefined;
    },
    inRecoveryScope: () => !outOfScope.has(graph),
  });
  const run = (graph: string, candidatePeerIds?: string[]) => runner.run({
    contextGraphId: graph,
    ...(candidatePeerIds ? { options: { candidatePeerIds, restrictToCandidatePeerIds: candidatePeerIds.length === 0 } } : {}),
    dependencies: dependencies(graph),
  });
  /** Release the one slice that holds the slot, which must be `graph`'s. */
  const release = async (graph: string) => {
    await settle(() => pending.length === 1);
    expect(pending[0]!.graph).toBe(graph);
    pending.shift()!.release();
  };
  const health = (graph: string, peerId: string) => peerHealth(runner, graph, peerId);
  return {
    run, release, health, advance, turns: runner.turns, attempts, asked, refused, ran, pending, warnings, putOff,
    takeSlot: () => { holder = 'other'; },
    freeSlot: () => { holder = undefined; },
    unsubscribe: (graph: string) => { outOfScope.add(graph); },
  };
}

/** One owner: its first slice leaves a missing asset to it, its exact request ends as `exact`, and any later slice completes the graph. */
async function ownerWithExactRequest(exact: Request<ExactRecoveryActionOutcome>, disableAfterSlice = false) {
  const runner = new DurableRecoveryRunner({ clock: manualClock().clock });
  const slices: Array<{ peerId: string; ownerFetchesMissingAssets?: boolean }> = [];
  const warnings: string[] = [];
  let exactRequests = 0;
  const assets: string[] = [];
  const execution = await runner.run({ contextGraphId: 'g', dependencies: {
    checkpointStore: new MemorySyncCheckpointStore(), isRunning: () => true, resolvePreferredPeerId: async () => undefined,
    connectRequestedPeer: async () => {}, primeConnections: async () => {}, liveConnectionPeerIds: () => PEERS,
    admitPeer: async () => true, isPrivateContextGraph: async () => false, orderPeerIds: (peerIds) => [...peerIds],
    isSyncCapable: async () => true,
    executeSlice: async (peerId, { holdings }, admission) => {
      slices.push({ peerId, ownerFetchesMissingAssets: holdings.ownerFetchesMissingAssets });
      return inSlot<DurableRecoveryRoundOutcome>(slices.length === 1
        ? { result: createIncompleteDurableSyncResult(), decision: { strategy: 'exact-missing', batches: [[ASSET]] } }
        : { result: { ...createIncompleteDurableSyncResult(), complete: true }, decision: { strategy: 'legacy' } })(admission);
    },
    graphRoundRefusal: async () => disableAfterSlice && slices.length > 0 ? 'durable-disabled' : undefined,
    executeExactSlice: async (_peerId, batch, admission) => { exactRequests += 1; assets.push(...batch); return exact(admission); },
    logDebug: () => {}, logInfo: () => {}, logWarn: (message) => { warnings.push(message); },
  } });
  return { execution, slices, warnings, exactRequests, assets, health: peerHealth(runner, 'g', PEERS[0]!) };
}

describe('durable recovery under local backpressure', () => {
  it('skips ten thousand unsubscribed waiters without rejecting the completed owner or losing the next turn', async () => {
    const node = oneSlotNode({ healthy: ['done'], next: ['done'] });
    const healthy = node.run('healthy');
    // Observe rejection immediately; the assertion below still checks the original promise.
    void healthy.catch(() => undefined);
    await settle(() => node.pending.length === 1);
    const removed = Array.from({ length: 10_000 }, (_, index) => `removed-${index}`);
    const deferred = await Promise.all(removed.map(graph => node.run(graph)));
    expect(deferred.every(result => result.outcome === 'deferred')).toBe(true);
    for (const graph of removed) node.unsubscribe(graph);
    expect((await node.run('next')).outcome).toBe('deferred');

    await node.release('healthy');
    await expect(healthy).resolves.toMatchObject({ outcome: 'terminal', result: { complete: true } });
    await node.release('next');
    await settle(() => node.ran.length === 2);
    expect(node.ran).toEqual(['healthy', 'next']);
    expect(removed.every(graph => !node.turns.isDeferred(graph))).toBe(true);
    expect(node.attempts.filter(attempt => attempt.graph.startsWith('removed-'))).toHaveLength(removed.length);
    expect(node.warnings).toEqual([]);
  });

  it('reports zero durable attempts when recovery has no candidates', async () => {
    const node = oneSlotNode({ g: [] });
    expect(await node.run('g', [])).toMatchObject({
      slices: 0, peerResults: [], result: { recoveryAttempts: { attempts: 0 } },
    });
    expect(node.attempts).toEqual([]);
  });

  it('returns catalog ownership to a foreground joiner while the slot stays occupied', async () => {
    let catalog = false;
    const node = oneSlotNode({ g: ['done'] }, { catalog: () => catalog });
    node.takeSlot();
    expect((await node.run('g', [PEERS[0]])).outcome).toBe('deferred');
    catalog = true;
    expect(await node.run('g', [PEERS[1]])).toMatchObject({
      outcome: 'no-progress', result: { notAttempted: 'catalog-authoritative', deferredBackpressure: 0 },
      peerResults: [], slices: 0,
    });
    expect(node.attempts).toHaveLength(1);
    // The admission counts the first refusal, and a caller that no longer wants the graph puts nothing off.
    expect(node.putOff).toEqual([]);
    catalog = false;
    node.freeSlot();
    node.advance(1_000);
    await node.release('g');
    await settle(() => node.ran.length === 1);
    expect(node.attempts.map(a => a.peerId)).toEqual([PEERS[0], PEERS[0]]);
  });

  it.each([['newer first', [1, 0]], ['older first', [0, 1]]] as const)(
    'retries with the newest caller\'s peers when eligibility reads overlap (%s)', async (_label, order) => {
      const gates = [Promise.withResolvers<boolean>(), Promise.withResolvers<boolean>()];
      const eligible = vi.fn<() => boolean | Promise<boolean>>(() => false);
      const node = oneSlotNode({ g: ['done'] }, { catalog: eligible });
      node.takeSlot();
      expect((await node.run('g', [PEERS[1]])).outcome).toBe('deferred');
      for (const gate of gates) eligible.mockReturnValueOnce(gate.promise);
      const callers = [node.run('g', [PEERS[1]]), node.run('g', [PEERS[0]])];
      for (const index of order) {
        gates[index]!.resolve(false);
        expect((await callers[index]!).outcome).toBe('deferred');
      }
      // Each caller finds the graph waiting, also the one whose peers are not used.
      expect(node.putOff).toEqual(['g', 'g']);
      node.freeSlot();
      node.advance(1_000);
      await node.release('g');
      await settle(() => node.ran.length === 1);
      expect(node.attempts.map(a => a.peerId)).toEqual([PEERS[1], PEERS[0]]);
    });

  it('joins recovery when the queued owner starts during a foreground eligibility read', async () => {
    const gate = Promise.withResolvers<boolean>();
    const eligible = vi.fn<() => boolean | Promise<boolean>>(() => false);
    const node = oneSlotNode({ g: ['done'] }, { catalog: eligible });
    node.takeSlot();
    expect((await node.run('g', [PEERS[0]])).outcome).toBe('deferred');
    eligible.mockReturnValueOnce(gate.promise);
    const foreground = node.run('g', [PEERS[1]]);
    node.freeSlot();
    node.advance(1_000);
    await settle(() => node.pending.length === 1);
    gate.resolve(false);
    await macrotask();
    await node.release('g');
    expect(await foreground).toMatchObject({ outcome: 'terminal', slices: 1, peerId: PEERS[0], result: { complete: true } });
    expect(node.attempts).toHaveLength(2);
  });

  it('ends a round whose slice finds no free slot, charges no peer, and retries after its back-off', async () => {
    const node = oneSlotNode({ g: ['done', 'done'] });
    node.takeSlot();

    const first = await node.run('g');
    expect(first.outcome).toBe('deferred');
    expect(first.result).toMatchObject({ complete: false, deferredBackpressure: 1, failedPeers: 0 });
    // The other peer would meet the same busy slot: it is not tried.
    expect(node.attempts).toEqual([{ graph: 'g', peerId: PEERS[0] }]);
    expect(first.peerResults.map(({ peerId, result }) => [peerId, result.deferredBackpressure])).toEqual([[PEERS[0], 1]]);
    for (const peerId of PEERS) expect(node.health('g', peerId)).toMatchObject({ attempts: 0, successfulSlices: 0 });

    // A trigger while the graph waits is answered at once, without a round.
    const again = await node.run('g', [PEERS[1]]);
    expect(again).toMatchObject({ outcome: 'deferred', slices: 0, result: { deferredBackpressure: 1 } });
    expect(again.peerResults.map(({ peerId }) => peerId)).toEqual([PEERS[1]]);
    const expected = { recoveryAttempts: { attempts: 0, deferredBackpressure: 1 } };
    expect(again.result).toMatchObject(expected);
    expect(again.peerResults[0]?.result).toMatchObject(expected);
    expect(node.attempts).toHaveLength(1);

    // While the slot stays taken the runner only asks the admission, after 1 s, 2 s and 4 s.
    node.advance(999);
    expect(node.asked).toEqual([]);
    node.advance(1 + 2_000 + 4_000);
    expect(node.asked).toEqual([1_000, 3_000, 7_000]);
    await macrotask();
    expect(node.attempts).toHaveLength(1);

    // Once the slot is free, the next retry completes the graph, which then waits no more.
    node.freeSlot();
    node.advance(8_000);
    await node.release('g');
    await settle(() => node.ran.length === 1);
    const after = node.run('g');
    await node.release('g');
    expect((await after).outcome).toBe('terminal');
    expect(node.warnings).toEqual([]);
  });

  it('ends the round in the same step as its refused slice, so that no wake can land in between', async () => {
    const node = oneSlotNode({ g: ['done'] });
    const order: string[] = [];
    const { refused, roundEnded } = node.turns;
    node.turns.refused = (graph, retry) => {
      order.push('refused');
      refused.call(node.turns, graph, retry);
      queueMicrotask(() => order.push('next microtask'));
    };
    node.turns.roundEnded = (graph) => {
      order.push('round ended');
      roundEnded.call(node.turns, graph);
    };
    node.takeSlot();

    expect((await node.run('g')).outcome).toBe('deferred');
    expect(order).toEqual(['refused', 'round ended', 'next microtask']);
  });

  it('retries no graph that left the recovery scope while it waited', async () => {
    const node = oneSlotNode({ g: ['done'], h: ['progress', 'done'] });
    node.takeSlot();
    expect((await node.run('g')).outcome).toBe('deferred');
    node.unsubscribe('g');
    node.freeSlot();

    // The back-off ends with the slot free, but g is no longer one the node recovers: no round.
    node.advance(1_000);
    await macrotask();
    await macrotask();
    expect(node.attempts).toEqual([{ graph: 'g', peerId: PEERS[0] }]);
    expect(node.turns.isDeferred('g')).toBe(false);
    // g has left the line: another graph's slice hands the slot to nobody and continues.
    const h = node.run('h');
    for (const graph of ['h', 'h']) await node.release(graph);
    expect((await h).outcome).toBe('terminal');
    expect(node.attempts.map(({ graph }) => graph)).toEqual(['g', 'h', 'h']);
  });

  it('gives graphs turns slice by slice under one slot', async () => {
    const node = oneSlotNode({
      a: ['progress', 'progress', 'progress', 'done'], b: ['done'], c: ['progress', 'done'],
    });
    const a = node.run('a');
    await settle(() => node.pending.length === 1);
    expect((await node.run('b')).outcome).toBe('deferred');
    expect((await node.run('c')).outcome).toBe('deferred');
    expect(node.refused).toEqual(['b', 'c']);

    // Each slice that ends hands the slot to the graph that waited longest.
    for (const graph of ['a', 'b', 'c', 'a', 'c', 'a', 'a']) await node.release(graph);
    expect((await a).outcome).toBe('terminal');
    expect(node.ran).toEqual(['a', 'b', 'c', 'a', 'c', 'a', 'a']);
    // Nobody asked for the slot while it was handed on.
    expect(node.refused).toEqual(['b', 'c']);
  });

  it('keeps a selected graph running while a waiting graph cannot use its slot', async () => {
    const node = oneSlotNode({ s: ['progress', 'progress', 'done'], b: ['done'] }, { selected: ['s'] });
    node.takeSlot();
    const s = node.run('s');
    await settle(() => node.pending.length === 1);
    expect((await node.run('b')).outcome).toBe('deferred');

    // b's kind of slot stays taken: s never hands its turn to b, waits for nothing, and b is not tried again.
    for (const graph of ['s', 's', 's']) await node.release(graph);
    expect((await s).outcome).toBe('terminal');
    expect(node.ran).toEqual(['s', 's', 's']);
    await macrotask();
    expect(node.refused).toEqual(['b']);
  });

  it('ends the round of a waiting owner at once when the node stops, with the deferral on its peer too', async () => {
    const stop = new AbortController();
    const node = oneSlotNode({ a: ['progress', 'done'], b: ['progress', 'done'] }, { stop: stop.signal });
    const a = node.run('a');
    await settle(() => node.pending.length === 1);
    expect((await node.run('b')).outcome).toBe('deferred');
    // a hands the slot to b and waits for its next turn.
    await node.release('a');
    await settle(() => node.pending.length === 1);
    expect(node.pending[0]!.graph).toBe('b');

    stop.abort();
    const execution = await a;
    expect(execution.outcome).toBe('deferred');
    expect(execution.result).toMatchObject({ deferredBackpressure: 1, complete: false });
    expect(execution.peerResults.map(({ peerId, result }) => [peerId, result.deferredBackpressure])).toEqual([[PEERS[0], 1]]);
    await node.release('b');
  });

  it('keeps the turn of an owner that retains a META prefix until its META is complete', async () => {
    const node = oneSlotNode({ a: ['meta', 'progress', 'done'], b: ['done'] });
    const a = node.run('a');
    await settle(() => node.pending.length === 1);
    expect((await node.run('b')).outcome).toBe('deferred');

    for (const graph of ['a', 'a', 'b', 'a']) await node.release(graph);
    expect((await a).outcome).toBe('terminal');
    expect(node.ran).toEqual(['a', 'a', 'b', 'a']);
  });

  it.each(['changed', 'error', 'unavailable'] as const)('settles on eligibility change or lookup failure (%s)', async mode => {
    const runner = new DurableRecoveryRunner({ clock: manualClock().clock });
    const checkpointStore = new MemorySyncCheckpointStore();
    const remove = vi.spyOn(checkpointStore, 'delete');
    const logWarn = vi.fn();
    let discovered = false;
    let ran = false;
    const execution = await runner.run({ contextGraphId: 'g', dependencies: {
      checkpointStore, isRunning: () => true, resolvePreferredPeerId: async () => undefined,
      connectRequestedPeer: async () => {}, primeConnections: async () => {}, liveConnectionPeerIds: () => PEERS,
      admitPeer: async () => true, isPrivateContextGraph: async () => false, orderPeerIds: ids => [...ids],
      isSyncCapable: async () => { discovered = true; return true; },
      graphRoundRefusal: async () => {
        if (mode === 'changed' && discovered) return true as const;
        if (ran || mode === 'unavailable') throw new Error('registry unavailable');
      },
      executeSlice: async (_peer, recovery, admission) => {
        ran = true;
        admission.startWork();
        recovery.meta.state = { checkpointKey: 'meta:g', quads: [], bytesReceived: 3, nextOffset: 1, rawNextOffset: 1 };
        return { result: { ...createIncompleteDurableSyncResult(), insertedTriples: 7, checkpointAdvances: 1 },
          decision: { strategy: 'full', continuation: 'full-graph' } };
      },
      logDebug: () => {}, logInfo: () => {}, logWarn,
    } });
    if (mode === 'unavailable') {
      expect(execution).toMatchObject({ eligibilityFailed: true, slices: 0, peerResults: [], result: { notAttempted: true } });
      expect(discovered).toBe(false);
      expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('registry unavailable'));
    } else if (mode === 'changed') {
      expect(execution.eligibilityFailed).toBeUndefined();
      expect(execution).toMatchObject({ slices: 0, peerResults: [], result: { notAttempted: true } });
      expect(ran).toBe(false);
      expect(logWarn).not.toHaveBeenCalled();
    } else {
      expect(execution).toMatchObject({ outcome: 'no-progress', eligibilityFailed: true, slices: 1,
        result: { insertedTriples: 7, checkpointAdvances: 1, complete: false },
        peerResults: [{ result: { eligibilityFailed: true, insertedTriples: 7, failedPeers: 0 } }] });
      expect(execution.result.eligibilityFailed).toBe(true);
      expect(execution.result.notAttempted).toBeUndefined();
      expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('registry unavailable'));
      expect(remove).toHaveBeenCalledWith('meta:g');
    }
  });

  it.each([false, true])('distinguishes a skipped graph from prior real slices (prior=%s)', async prior => {
    const runner = new DurableRecoveryRunner({ clock: manualClock().clock });
    const peers: string[] = [];
    const slices: Array<Request<DurableRecoveryRoundOutcome>> = [];
    if (prior) slices.push(inSlot({ result: { ...createIncompleteDurableSyncResult(), bytesReceived: 29 },
      decision: { strategy: 'full', continuation: 'full-graph' } }));
    const discover = vi.fn(async () => undefined);
    const graphRoundRefusal = vi.fn(async () => slices.length ? undefined : true as const);
    const execution = await runner.run({ contextGraphId: 'g', dependencies: {
      checkpointStore: new MemorySyncCheckpointStore(), isRunning: () => true,
      connectRequestedPeer: async () => {}, primeConnections: async () => {}, liveConnectionPeerIds: () => PEERS,
      admitPeer: async () => true, isPrivateContextGraph: async () => false, orderPeerIds: (peerIds) => [...peerIds],
      isSyncCapable: async () => true,
      graphRoundRefusal, resolvePreferredPeerId: discover,
      executeSlice: async (peerId, _recovery, admission) => { peers.push(peerId); return slices.shift()!(admission); },
      logDebug: () => {}, logInfo: () => {}, logWarn: () => {},
    } });

    expect(graphRoundRefusal).toHaveBeenCalledTimes(prior ? 3 : 1);
    expect(discover).toHaveBeenCalledTimes(prior ? 1 : 0);
    expect(peers).toHaveLength(prior ? 1 : 0);
    expect(execution.slices).toBe(prior ? 1 : 0);
    expect(execution.peerResults).toHaveLength(prior ? 1 : 0);
    expect(execution.result.notAttempted).toBe(prior ? undefined : true);
    expect(execution.result.bytesReceived).toBe(prior ? 29 : 0);
  });

  it.each([1, 2])('stops while graph eligibility lookup %i is pending', async lookup => {
    const runner = new DurableRecoveryRunner({ clock: manualClock().clock });
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const discover = vi.fn(async () => undefined);
    const executeSlice = vi.fn(async (): Promise<never> => { throw new Error('unexpected slice'); });
    let running = true;
    let checks = 0;
    const result = runner.run({ contextGraphId: 'g', dependencies: {
      checkpointStore: new MemorySyncCheckpointStore(), isRunning: () => running, resolvePreferredPeerId: discover,
      connectRequestedPeer: async () => {}, primeConnections: async () => {}, liveConnectionPeerIds: () => PEERS,
      admitPeer: async () => true, isPrivateContextGraph: async () => false, orderPeerIds: ids => [...ids],
      isSyncCapable: async () => true, executeSlice,
      graphRoundRefusal: async () => {
        if (++checks === lookup) { entered.resolve(); await gate.promise; }
        return undefined;
      },
      logDebug: () => {}, logInfo: () => {}, logWarn: vi.fn(),
    } });
    await entered.promise;
    running = false;
    gate.resolve();
    expect(await result).toMatchObject({ slices: 0, peerResults: [], result: { notAttempted: true } });
    expect(discover).toHaveBeenCalledTimes(lookup - 1);
    expect(executeSlice).not.toHaveBeenCalled();
  });

  it('reads a deferral from the slice\'s admission, not from its diagnostics', async () => {
    const runner = new DurableRecoveryRunner({ clock: manualClock().clock });
    const slices: Array<Request<DurableRecoveryRoundOutcome>> = [
      // Admitted work whose diagnostics carry a deferral of something else: an ordinary slice without progress.
      inSlot({ result: { ...createIncompleteDurableSyncResult(), deferredBackpressure: 1 }, decision: { strategy: 'full', continuation: 'full-graph' } }),
      // Refused by admission with no deferral counted: the round still ends deferred, and says so.
      refusedSlot({ result: createIncompleteDurableSyncResult(), decision: { strategy: 'not-started' } }),
    ];
    const peers: string[] = [];
    const execution = await runner.run({ contextGraphId: 'g', dependencies: {
      checkpointStore: new MemorySyncCheckpointStore(), isRunning: () => true, resolvePreferredPeerId: async () => undefined,
      connectRequestedPeer: async () => {}, primeConnections: async () => {}, liveConnectionPeerIds: () => PEERS,
      admitPeer: async () => true, isPrivateContextGraph: async () => false, orderPeerIds: (peerIds) => [...peerIds],
      isSyncCapable: async () => true,
      executeSlice: async (peerId, _recovery, admission) => { peers.push(peerId); return slices.shift()!(admission); },
      logDebug: () => {}, logInfo: () => {}, logWarn: () => {},
    } });

    expect(peers).toEqual(PEERS);
    expect(execution.outcome).toBe('deferred');
    expect(execution.result.deferredBackpressure).toBe(1);
    expect(execution.peerResults.find(({ peerId }) => peerId === PEERS[1])?.result.deferredBackpressure).toBe(1);
    const totals = [];
    for (const answers of [[execution.result], execution.peerResults.map(row => row.result)]) {
      const diagnostics = {};
      const record = collectCatchupAttempts(diagnostics);
      record('durable', { notAttempted: 'durable-disabled' });
      record('sharedMemory', { notAttempted: 'durable-disabled' });
      for (const answer of answers) record('durable', answer);
      expect(diagnostics).toMatchObject({ attemptTotals: {
        durable: { attempts: 2, deferredBackpressure: 2 }, sharedMemory: { attempts: 0 },
      } });
      totals.push(diagnostics);
    }
    expect(totals[0]).toEqual(totals[1]);
  });

  it('treats a slice that leaves missing assets as an ordinary one when the owner has no exact request', async () => {
    const runner = new DurableRecoveryRunner({ clock: manualClock().clock });
    const peers: string[] = [];
    const execution = await runner.run({ contextGraphId: 'g', dependencies: {
      checkpointStore: new MemorySyncCheckpointStore(), isRunning: () => true, resolvePreferredPeerId: async () => undefined,
      connectRequestedPeer: async () => {}, primeConnections: async () => {}, liveConnectionPeerIds: () => PEERS,
      admitPeer: async () => true, isPrivateContextGraph: async () => false, orderPeerIds: (peerIds) => [...peerIds],
      isSyncCapable: async () => true,
      executeSlice: async (peerId, _recovery, admission) => {
        peers.push(peerId);
        if (peers.length > 4) throw new Error('the round did not end');
        return inSlot<DurableRecoveryRoundOutcome>({ result: createIncompleteDurableSyncResult(), decision: { strategy: 'exact-missing', batches: [[ASSET]] } })(admission);
      },
      logDebug: () => {}, logInfo: () => {}, logWarn: () => {},
    } });

    // Nothing to fetch the assets with: each peer's slice made no progress, and the round ends.
    expect(peers).toEqual(PEERS);
    expect(execution.outcome).toBe('no-progress');
  });

  it('ends the round when an exact request finds no free slot, without falling back or charging the peer', async () => {
    const node = oneSlotNode({ g: ['missing'] });
    const round = node.run('g');
    await node.release('g');

    const execution = await round;
    expect(execution.outcome).toBe('deferred');
    expect(node.attempts).toEqual([{ graph: 'g', peerId: PEERS[0] }, { graph: 'g', peerId: 'exact' }]);
    expect(node.warnings).toEqual([]);
    expect(node.health('g', PEERS[0])).toMatchObject({ attempts: 1 });
  });

  it('finishes a queued exact request after graph eligibility changes and declines graph fallback', async () => {
    const result = await ownerWithExactRequest(
      inSlot(exactRecoveryActionOutcome(createIncompleteDurableSyncResult(), false)), true,
    );
    expect(result.assets).toEqual([ASSET.ual]);
    expect(result.slices).toEqual([{ peerId: PEERS[0], ownerFetchesMissingAssets: true }]);
  });

  it('ends the round when admission refuses an exact request, even with no deferral in its diagnostics', async () => {
    const { execution, slices, warnings, exactRequests, health } = await ownerWithExactRequest(
      refusedSlot(exactRecoveryActionOutcome(createIncompleteDurableSyncResult(), false)),
    );

    expect(execution.outcome).toBe('deferred');
    expect(execution.peerResults).toEqual([
      expect.objectContaining({ peerId: PEERS[0], result: expect.objectContaining({ deferredBackpressure: 1 }) }),
    ]);
    expect(exactRequests).toBe(1);
    // No fallback: no further slice, and no report of assets left unstored.
    expect(slices).toEqual([{ peerId: PEERS[0], ownerFetchesMissingAssets: true }]);
    expect(warnings).toEqual([]);
    // The peer's one slice counts, and the refused request does not.
    expect(health).toMatchObject({ attempts: 1, successfulSlices: 1 });
  });

  it('falls back to full-graph rounds when an admitted exact request is incomplete, even with a deferral in its diagnostics', async () => {
    const { execution, slices, warnings, exactRequests, health } = await ownerWithExactRequest(
      inSlot(exactRecoveryActionOutcome({ ...createIncompleteDurableSyncResult(), deferredBackpressure: 1 }, false)),
    );

    expect(execution.outcome).toBe('terminal');
    expect(exactRequests).toBe(1);
    expect(slices).toEqual([
      { peerId: PEERS[0], ownerFetchesMissingAssets: true },
      { peerId: PEERS[0], ownerFetchesMissingAssets: false },
    ]);
    expect(warnings).toEqual([expect.stringContaining('did not store 1 missing asset(s)')]);
    // The two slices and the request are attempts on the peer, and the request is not a successful one.
    expect(health).toMatchObject({ attempts: 3, successfulSlices: 2 });
  });
});
