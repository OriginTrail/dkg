import { describe, expect, it, vi } from 'vitest';

import {
  Rfc64PublicCatalogReceiverV1,
  normalizeRfc64PublicCatalogReceiverReconcilerV1,
  type Rfc64PublicCatalogLegacyReceiverReconcilerV1,
  type Rfc64PublicCatalogReceiverTerminalEventV1,
  type Rfc64PublicCatalogReceiverReconcilerV1,
  type Rfc64PublicCatalogHeadSatisfactionCheckV1,
  type Rfc64PublicCatalogReconcileResultV1,
} from '../src/rfc64/public-catalog-receiver-v1.js';
import {
  Rfc64CatalogProviderFailureAggregateV1,
} from '../src/rfc64/public-catalog-reconciliation-failure-v1.js';
import type { Rfc64PublicCatalogHeadAnnouncementV1 } from '../src/rfc64/public-catalog-transport-v1.js';

function announcement(
  overrides: Partial<Rfc64PublicCatalogHeadAnnouncementV1> = {},
): Rfc64PublicCatalogHeadAnnouncementV1 {
  return {
    kind: 'rfc64-author-catalog-head-availability-v1',
    networkId: 'otp:20430',
    contextGraphId: '0x1111111111111111111111111111111111111111/lane',
    subGraphName: null,
    authorAddress: '0x2222222222222222222222222222222222222222',
    catalogEra: '0',
    catalogVersion: '1',
    policyDigest: `0x${'71'.repeat(32)}`,
    catalogHeadObjectDigest: `0x${'aa'.repeat(32)}`,
    signatureVariantDigest: `0x${'bb'.repeat(32)}`,
    ...overrides,
  } as Rfc64PublicCatalogHeadAnnouncementV1;
}

function headWith(objectDigest: string): Rfc64PublicCatalogHeadAnnouncementV1 {
  return announcement({ catalogHeadObjectDigest: objectDigest as `0x${string}` & string });
}

function adaptReceiverTerminalEventV1(
  observer: (
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    outcome: Rfc64PublicCatalogReceiverTerminalEventV1['outcome'],
  ) => void,
): (event: Rfc64PublicCatalogReceiverTerminalEventV1) => void {
  return ({ announcement: terminalAnnouncement, outcome }) => {
    observer(terminalAnnouncement, outcome);
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (v: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function reconciler(
  reconcileHead: Rfc64PublicCatalogReceiverReconcilerV1['reconcileHead'],
  isHeadSatisfied: Rfc64PublicCatalogHeadSatisfactionCheckV1
    = async () => false,
): Rfc64PublicCatalogReceiverReconcilerV1 {
  return { isHeadSatisfied, reconcileHead };
}

const OTHER_CONTEXT_GRAPH_ID = '0x3333333333333333333333333333333333333333/other' as
  Rfc64PublicCatalogHeadAnnouncementV1['contextGraphId'];

/**
 * A wake-up that never comes would otherwise hang until the suite timeout and
 * report nothing; fail in seconds, by expectation, instead.
 */
async function resolvesPromptly(wait: Promise<void>, withinMs = 2_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'still parked'>((resolve) => {
    timer = setTimeout(() => resolve('still parked'), withinMs);
  });
  try {
    expect(await Promise.race([wait.then(() => 'released' as const), timedOut]))
      .toBe('released');
  } finally {
    clearTimeout(timer);
  }
}

/** A reconcile that honours cancellation, even one that landed before it started. */
function settleOnAbort(signal: AbortSignal): Promise<Rfc64PublicCatalogReconcileResultV1> {
  return new Promise<Rfc64PublicCatalogReconcileResultV1>((resolve) => {
    if (signal.aborted) {
      resolve('not-found');
      return;
    }
    signal.addEventListener('abort', () => resolve('not-found'), { once: true });
  });
}

/** Small deterministic script for multi-provider scheduler scenarios. */
function scriptedReconciler(peerIds: readonly string[]) {
  const steps: Array<{
    readonly peerId: string;
    readonly started: ReturnType<typeof deferred<void>>;
    readonly result: ReturnType<typeof deferred<Rfc64PublicCatalogReconcileResultV1>>;
    signal?: AbortSignal;
  }> = peerIds.map((peerId) => ({
    peerId,
    started: deferred<void>(),
    result: deferred<Rfc64PublicCatalogReconcileResultV1>(),
  }));
  const peers: string[] = [];
  let cursor = 0;
  return {
    peers,
    steps,
    reconciler: reconciler(async (peerId, _head, signal) => {
      const step = steps[cursor];
      cursor += 1;
      if (step === undefined) throw new Error(`Unexpected reconcile call for ${peerId}`);
      expect(peerId).toBe(step.peerId);
      step.signal = signal;
      peers.push(peerId);
      step.started.resolve();
      return step.result.promise;
    }),
  };
}

describe('RFC-64 public catalog receiver scheduler v1', () => {
  it('accepts and executes the legacy V1 isHeadApplied reconciler contract', async () => {
    const isHeadApplied = vi.fn(async () => false);
    const reconcileHead = vi.fn(async () => 'applied' as const);
    const legacyReconciler: Rfc64PublicCatalogLegacyReceiverReconcilerV1 = {
      isHeadApplied,
      reconcileHead,
    };
    const receiver = new Rfc64PublicCatalogReceiverV1(legacyReconciler, {
      retryBackoffMs: 0,
    });
    const head = announcement();

    receiver.schedule(head, 'legacy-peer');
    await receiver.whenIdle();

    expect(isHeadApplied).toHaveBeenCalledWith(head);
    expect(reconcileHead).toHaveBeenCalledWith(
      'legacy-peer',
      head,
      expect.any(AbortSignal),
    );
    expect(receiver.stats().applied).toBe(1);
  });

  it('reconciles and reports one durably applied inventory head', async () => {
    const appliedPeers: string[] = [];
    const onHeadApplied = vi.fn();
    const onCompletion = vi.fn();
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async (peerId) => { appliedPeers.push(peerId); return 'applied'; }),
      { onHeadApplied, onTerminalEvent: adaptReceiverTerminalEventV1(onCompletion) },
    );
    const head = announcement();
    receiver.schedule(head, 'peerA');
    await receiver.whenIdle();

    expect(appliedPeers).toEqual(['peerA']);
    expect(onHeadApplied).toHaveBeenCalledTimes(1);
    expect(onCompletion).toHaveBeenCalledExactlyOnceWith(head, 'applied');
    expect(receiver.stats()).toMatchObject({ scheduled: 1, applied: 1, notFound: 0, failed: 0 });
  });

  it('a scoped idle wait wakes while another context graph is still busy', async () => {
    const busy = deferred<Rfc64PublicCatalogReconcileResultV1>();
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (_peerId, head) => {
      if (head.contextGraphId === OTHER_CONTEXT_GRAPH_ID) return busy.promise;
      return 'applied';
    }), { retryBackoffMs: 0 });

    receiver.schedule(announcement({ contextGraphId: OTHER_CONTEXT_GRAPH_ID }), 'peerOther');
    receiver.schedule(announcement(), 'peerMine');

    // The node is NOT idle — the other graph is still in flight — but this
    // graph's own work has drained, which is the whole point of the scope.
    await resolvesPromptly(receiver.whenIdleForContextGraph(announcement().contextGraphId));

    let globalIdle = false;
    void receiver.whenIdle().then(() => { globalIdle = true; });
    await Promise.resolve();
    expect(globalIdle).toBe(false);

    busy.resolve('applied');
    await receiver.whenIdle();
    expect(globalIdle).toBe(true);
  });

  it('a scoped idle wait does not wake while its own context graph is busy', async () => {
    const gate = deferred<Rfc64PublicCatalogReconcileResultV1>();
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async () => gate.promise),
      { retryBackoffMs: 0 },
    );
    const head = announcement();
    receiver.schedule(head, 'peerA');

    let woke = false;
    void receiver.whenIdleForContextGraph(head.contextGraphId).then(() => { woke = true; });
    await Promise.resolve();
    // Fail-closed: a graph with work in flight must keep its waiter parked, or
    // a replay pass would declare completion before admissions land.
    expect(woke).toBe(false);

    gate.resolve('applied');
    await receiver.whenIdle();
    expect(woke).toBe(true);
  });

  it('another context graph draining does not wake a scoped waiter whose own graph is busy', async () => {
    const mine = deferred<Rfc64PublicCatalogReconcileResultV1>();
    const other = deferred<Rfc64PublicCatalogReconcileResultV1>();
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async (_peerId, head) => (
        head.contextGraphId === OTHER_CONTEXT_GRAPH_ID ? other.promise : mine.promise
      )),
      { retryBackoffMs: 0 },
    );
    const head = announcement();
    receiver.schedule(announcement({ contextGraphId: OTHER_CONTEXT_GRAPH_ID }), 'peerOther');
    receiver.schedule(head, 'peerMine');

    let woke = false;
    void receiver.whenIdleForContextGraph(head.contextGraphId).then(() => { woke = true; });

    // The test above never runs a settlement while its waiter is parked, so it
    // only pins the registration fast path. Here a settlement DOES fire, for
    // another graph, and it must evaluate this waiter against its own scope:
    // waking it would let a replay pass read parity before its own admissions
    // land.
    other.resolve('applied');
    await resolvesPromptly(receiver.whenIdleForContextGraph(OTHER_CONTEXT_GRAPH_ID));
    expect(woke).toBe(false);

    mine.resolve('applied');
    await receiver.whenIdle();
    expect(woke).toBe(true);
  });

  it('close releases a scoped waiter whose task is running, through the aborted run', async () => {
    const entered = deferred<void>();
    const receiver = new Rfc64PublicCatalogReceiverV1(
      // Honour the abort the way a real reconciler does; a task that ignores
      // it keeps close() itself waiting, which is separate behaviour.
      reconciler((_peerId, _head, signal) => {
        entered.resolve();
        return settleOnAbort(signal);
      }),
      { retryBackoffMs: 0 },
    );
    const head = announcement();
    receiver.schedule(head, 'peerA');
    await entered.promise;
    const scoped = receiver.whenIdleForContextGraph(head.contextGraphId);

    let woke = false;
    void scoped.then(() => { woke = true; });
    await Promise.resolve();
    expect(woke).toBe(false);

    // The graceful-close fence awaits this same wait: a waiter stranded here
    // would park the replay pass forever and hang shutdown.
    await receiver.close();
    await resolvesPromptly(scoped);
  });

  it('close releases a scoped waiter whose only task is deferred, with no run to do it', async () => {
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async () => { throw new Error('finalized chain lane busy'); }),
      {
        retryBackoffMs: 0,
        admissionDeferralMs: 60_000,
        isDeferrableError: (error) =>
          error instanceof Error && error.message === 'finalized chain lane busy',
      },
    );
    const head = announcement();
    receiver.schedule(head, 'peerA');
    await vi.waitFor(() => {
      expect(receiver.stats()).toMatchObject({ deferred: 1, inFlight: 0, queued: 0 });
    });

    const scoped = receiver.whenIdleForContextGraph(head.contextGraphId);
    const global = receiver.whenIdle();
    let woke = false;
    void scoped.then(() => { woke = true; });
    await Promise.resolve();
    expect(woke).toBe(false);

    // Nothing is in flight, so no run's `.finally` can release these waiters:
    // only close()'s own settlement can.
    await receiver.close();
    await resolvesPromptly(scoped);
    await resolvesPromptly(global);
    expect(receiver.stats()).toMatchObject({ deferred: 0, inFlight: 0, queued: 0 });
  });

  it('close still releases every waiter when it lands between a run deferring its task and finishing', async () => {
    let receiver!: Rfc64PublicCatalogReceiverV1;
    let closed: Promise<void> | undefined;
    const onCompletion = vi.fn();
    receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async () => { throw new Error('finalized chain lane busy'); }),
      {
        retryBackoffMs: 0,
        admissionDeferralMs: 60_000,
        onTerminalEvent: adaptReceiverTerminalEventV1(onCompletion),
        isDeferrableError: () => {
          // Two hops later the run's `.then` has deferred the task but its
          // `.finally` has not yet cleared `running`: the task is deferred AND
          // in flight, so close()'s first finalize pass has to skip it.
          queueMicrotask(() => queueMicrotask(() => {
            expect(receiver.stats()).toMatchObject({ deferred: 1, inFlight: 1 });
            closed = receiver.close();
          }));
          return true;
        },
      },
    );
    const head = announcement();
    const completion = receiver.scheduleManyAndWait([{ announcement: head, remotePeerId: 'peerA' }]);
    const scoped = receiver.whenIdleForContextGraph(head.contextGraphId);
    const global = receiver.whenIdle();

    await vi.waitFor(() => { expect(closed).toBeDefined(); });
    await closed;

    // Without the post-drain sweep the task stays deferred forever: its timer
    // is cleared and a closed receiver never pumps, so neither waiter nor the
    // task's own completion would ever settle.
    await expect(completion).resolves.toMatchObject({ outcome: 'closed' });
    await resolvesPromptly(scoped);
    await resolvesPromptly(global);
    expect(receiver.stats()).toMatchObject({ deferred: 0, inFlight: 0, queued: 0 });
    expect(onCompletion).toHaveBeenCalledExactlyOnceWith(head, 'closed');
  });

  it('cancelContextGraph releases a scoped waiter whose task is running, through the aborted run', async () => {
    const entered = deferred<void>();
    const busy = deferred<Rfc64PublicCatalogReconcileResultV1>();
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler((_peerId, head, signal) => {
        if (head.contextGraphId === OTHER_CONTEXT_GRAPH_ID) return busy.promise;
        entered.resolve();
        return settleOnAbort(signal);
      }),
      { retryBackoffMs: 0 },
    );

    const head = announcement();
    receiver.schedule(announcement({ contextGraphId: OTHER_CONTEXT_GRAPH_ID }), 'peerOther');
    receiver.schedule(head, 'peerA');
    await entered.promise;
    const scoped = receiver.whenIdleForContextGraph(head.contextGraphId);
    let woke = false;
    void scoped.then(() => { woke = true; });
    await Promise.resolve();
    expect(woke).toBe(false);

    // Released even though the node is still busy with the other graph.
    receiver.cancelContextGraph(head.contextGraphId);
    await resolvesPromptly(scoped);

    busy.resolve('applied');
    await receiver.close();
  });

  it('cancelContextGraph releases a scoped waiter whose only task is queued, with no run to do it', async () => {
    const busy = deferred<Rfc64PublicCatalogReconcileResultV1>();
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async () => busy.promise),
      { retryBackoffMs: 0, maxConcurrent: 1 },
    );

    const head = announcement();
    // The other graph takes the only slot, so this graph's task never starts.
    receiver.schedule(announcement({ contextGraphId: OTHER_CONTEXT_GRAPH_ID }), 'peerOther');
    receiver.schedule(head, 'peerA');
    expect(receiver.stats()).toMatchObject({ inFlight: 1, queued: 1 });

    const scoped = receiver.whenIdleForContextGraph(head.contextGraphId);
    let woke = false;
    void scoped.then(() => { woke = true; });
    await Promise.resolve();
    expect(woke).toBe(false);

    // A queued task is finalized synchronously and no run ever existed for it,
    // so cancelContextGraph's own settlement is the only thing that can release
    // the waiter while the other graph keeps the node busy.
    receiver.cancelContextGraph(head.contextGraphId);
    await resolvesPromptly(scoped);
    expect(receiver.stats()).toMatchObject({ inFlight: 1, queued: 0 });

    busy.resolve('applied');
    await receiver.close();
  });

  it('a queue-full eviction releases the scoped waiter of the graph whose last task it removed', async () => {
    const wedged = deferred<Rfc64PublicCatalogReconcileResultV1>();
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async () => wedged.promise),
      { retryBackoffMs: 0, maxConcurrent: 1, maxQueue: 1 },
    );

    const head = announcement();
    receiver.schedule(announcement({ contextGraphId: OTHER_CONTEXT_GRAPH_ID }), 'peerOther');
    receiver.schedule(head, 'peerMine');
    expect(receiver.stats()).toMatchObject({ inFlight: 1, queued: 1 });

    const scoped = receiver.whenIdleForContextGraph(head.contextGraphId);
    let woke = false;
    void scoped.then(() => { woke = true; });
    await Promise.resolve();
    expect(woke).toBe(false);

    // A verified current head for ANOTHER scope arrives at capacity and evicts
    // the one queued ambient task, which is this graph's last. The other graph
    // stays wedged, so no run's `.finally` will ever rescue the waiter.
    const verified = receiver.scheduleVerifiedCurrentHeadAndWait([{
      remotePeerId: 'peerVerified',
      announcement: announcement({
        contextGraphId: OTHER_CONTEXT_GRAPH_ID,
        authorAddress: '0x4444444444444444444444444444444444444444',
        catalogVersion: '2',
      }),
    }]);
    expect(receiver.stats()).toMatchObject({ inFlight: 1, queued: 1, droppedQueueFull: 1 });
    await resolvesPromptly(scoped);

    wedged.resolve('applied');
    await expect(verified).resolves.toMatchObject({ outcome: 'applied' });
    await receiver.close();
  });

  it('an eviction that admits work for the SAME context graph keeps its scoped waiter parked', async () => {
    const wedged = deferred<Rfc64PublicCatalogReconcileResultV1>();
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async () => wedged.promise),
      { retryBackoffMs: 0, maxConcurrent: 1, maxQueue: 1 },
    );

    const head = announcement();
    receiver.schedule(announcement({ contextGraphId: OTHER_CONTEXT_GRAPH_ID }), 'peerOther');
    receiver.schedule(head, 'peerMine');

    let woke = false;
    void receiver.whenIdleForContextGraph(head.contextGraphId).then(() => { woke = true; });

    // Same graph, different scope: the eviction empties this graph for an
    // instant, but the verified head is admitted in the same turn, so the
    // settlement must run after the admission, never in the gap.
    const verified = receiver.scheduleVerifiedCurrentHeadAndWait([{
      remotePeerId: 'peerVerified',
      announcement: announcement({
        authorAddress: '0x4444444444444444444444444444444444444444',
        catalogVersion: '2',
      }),
    }]);
    expect(receiver.stats()).toMatchObject({ inFlight: 1, queued: 1, droppedQueueFull: 1 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(woke).toBe(false);

    wedged.resolve('applied');
    await expect(verified).resolves.toMatchObject({ outcome: 'applied' });
    await receiver.whenIdle();
    expect(woke).toBe(true);
  });

  it('schedule returns synchronously without awaiting reconciliation', () => {
    const started = deferred<void>();
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async () => {
      started.resolve();
      return new Promise<Rfc64PublicCatalogReconcileResultV1>(() => {});
    }));
    expect(receiver.schedule(announcement(), 'peerA')).toBeUndefined();
    expect(receiver.stats().scheduled).toBe(1);
  });

  it('deduplicates one head while retaining an alternate provider', async () => {
    const gate = deferred<Rfc64PublicCatalogReconcileResultV1>();
    const peers: string[] = [];
    let calls = 0;
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (peerId) => {
      peers.push(peerId);
      calls += 1;
      if (calls === 1) return gate.promise;
      return 'applied';
    }), { maxAttempts: 2, retryBackoffMs: 0 });

    receiver.schedule(announcement(), 'peerA');
    receiver.schedule(announcement(), 'peerB');
    expect(receiver.stats().dedupedInFlight).toBe(1);
    gate.resolve('not-found');
    await receiver.whenIdle();

    expect(peers).toEqual(['peerA', 'peerB']);
    expect(receiver.stats()).toMatchObject({ scheduled: 2, applied: 1, notFound: 0 });
  });

  it('retains a complete provider set before work and fails over immediately', async () => {
    const peers: string[] = [];
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (peerId) => {
      peers.push(peerId);
      if (peerId === 'peerA') throw new Error('provider lost during transfer');
      return 'applied';
    }), { maxAttempts: 2, maxProvidersPerHead: 1, retryBackoffMs: 0 });

    const completion = await receiver.scheduleManyAndWait([
      { announcement: announcement(), remotePeerId: 'peerA' },
      { announcement: announcement(), remotePeerId: 'peerB' },
    ]);

    expect(peers).toEqual(['peerA', 'peerB']);
    expect(completion).toMatchObject({
      outcome: 'applied',
      appliedProviderPeerId: 'peerB',
      providerAttempts: 2,
      error: null,
    });
    expect(receiver.stats()).toMatchObject({
      scheduled: 2,
      applied: 1,
      failed: 0,
      providerAttempts: 2,
      providerSwitches: 1,
      providerSuccesses: 1,
      providerBackoffMs: 0,
    });
  });

  it('prioritizes a verified current head and retires only older ambient work after apply', async () => {
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const versions: string[] = [];
    const onCompletion = vi.fn();
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (_peerId, head) => {
      versions.push(head.catalogVersion);
      if (head.catalogVersion === '1') {
        firstStarted.resolve();
        await releaseFirst.promise;
        throw new Error('stale provider');
      }
      return 'applied';
    }), {
      maxConcurrent: 1,
      maxAttempts: 1,
      retryBackoffMs: 0,
      onTerminalEvent: adaptReceiverTerminalEventV1(onCompletion),
    });

    receiver.schedule(announcement({ catalogVersion: '1' }), 'peer-ambient');
    await firstStarted.promise;
    receiver.schedule(announcement({
      catalogVersion: '2',
      catalogHeadObjectDigest: `0x${'a2'.repeat(32)}`,
    }), 'peer-ambient');
    receiver.schedule(announcement({
      catalogVersion: '3',
      catalogHeadObjectDigest: `0x${'a3'.repeat(32)}`,
    }), 'peer-ambient');
    const current = receiver.scheduleVerifiedCurrentHeadAndWait([{
      announcement: announcement({
        catalogVersion: '100',
        catalogHeadObjectDigest: `0x${'f1'.repeat(32)}`,
      }),
      remotePeerId: 'peer-current',
    }]);
    releaseFirst.resolve();

    await expect(current).resolves.toMatchObject({ outcome: 'applied' });
    await receiver.whenIdle();
    expect(versions).toEqual(['1', '100']);
    // The strictly older ACTIVE ambient head is preempted (aborted -> closed)
    // so the verified head does not wait behind it; the older QUEUED heads
    // are retired only after the verified head became durable.
    expect(receiver.stats()).toMatchObject({
      applied: 1,
      failed: 0,
      preemptedActive: 1,
      supersededQueued: 2,
      queued: 0,
      inFlight: 0,
    });
    expect(onCompletion.mock.calls.map(([head, outcome]) => [
      head.catalogVersion,
      outcome,
    ]).sort()).toEqual([
      ['1', 'closed'],
      ['100', 'applied'],
      ['2', 'closed'],
      ['3', 'closed'],
    ]);
  });

  it('preserves deprecated verified-target callbacks beside the typed lifecycle', async () => {
    const typedEvents = vi.fn();
    const onAccepted = vi.fn();
    const onRejected = vi.fn();
    const onSettled = vi.fn();
    const appliedHead = announcement({
      catalogHeadObjectDigest: `0x${'c1'.repeat(32)}`,
    });
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async () => 'applied'),
      {
        onVerifiedCurrentHeadTargetLifecycleEvent: typedEvents,
        onVerifiedCurrentHeadTargetAccepted: onAccepted,
        onVerifiedCurrentHeadTargetRejected: onRejected,
        onVerifiedCurrentHeadTargetSettled: onSettled,
      },
    );

    await expect(receiver.scheduleVerifiedCurrentHeadAndWait([{
      announcement: appliedHead,
      remotePeerId: 'verified-applied',
    }])).resolves.toMatchObject({ outcome: 'applied' });

    expect(typedEvents).toHaveBeenCalledTimes(2);
    expect(typedEvents.mock.calls.map(([event]) => (
      event.kind === 'settled' ? event.kind : event.result
    ))).toEqual(['accepted', 'settled']);
    expect(onAccepted).toHaveBeenCalledExactlyOnceWith(appliedHead, 1);
    expect(onRejected).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(appliedHead, 1, null, 'applied');

    await receiver.close();
  });

  it('invokes the deprecated verified-target rejection hook exactly once', async () => {
    const onRejected = vi.fn();
    const blocker = deferred<Rfc64PublicCatalogReconcileResultV1>();
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async () => blocker.promise),
      {
        maxConcurrent: 1,
        maxQueue: 1,
        onVerifiedCurrentHeadTargetRejected: onRejected,
      },
    );
    const active = receiver.scheduleManyAndWait([{
      announcement: headWith(`0x${'c2'.repeat(32)}`),
      remotePeerId: 'explicit-active',
    }]);
    const queued = receiver.scheduleManyAndWait([{
      announcement: headWith(`0x${'c3'.repeat(32)}`),
      remotePeerId: 'explicit-queued',
    }]);
    const rejectedHead = headWith(`0x${'c4'.repeat(32)}`);

    await expect(receiver.scheduleVerifiedCurrentHeadAndWait([{
      announcement: rejectedHead,
      remotePeerId: 'verified-rejected',
    }])).resolves.toMatchObject({ outcome: 'dropped' });
    expect(onRejected).toHaveBeenCalledExactlyOnceWith(rejectedHead, 'dropped');

    blocker.resolve('not-found');
    await expect(active).resolves.toMatchObject({ outcome: 'not-found' });
    await expect(queued).resolves.toMatchObject({ outcome: 'not-found' });
    await receiver.close();
  });

  it('preserves older ambient history when a verified current-head jump fails', async () => {
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const versions: string[] = [];
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (_peerId, head) => {
      versions.push(head.catalogVersion);
      if (head.catalogVersion === '1') {
        firstStarted.resolve();
        await releaseFirst.promise;
        throw new Error('first head unavailable');
      }
      if (head.catalogVersion === '3') throw new Error('jump is not monotonic');
      return 'applied';
    }), { maxConcurrent: 1, maxAttempts: 1, retryBackoffMs: 0 });

    receiver.schedule(announcement({ catalogVersion: '1' }), 'peer-ambient');
    await firstStarted.promise;
    receiver.schedule(announcement({
      catalogVersion: '2',
      catalogHeadObjectDigest: `0x${'a2'.repeat(32)}`,
    }), 'peer-ambient');
    const current = receiver.scheduleVerifiedCurrentHeadAndWait([{
      announcement: announcement({
        catalogVersion: '3',
        catalogHeadObjectDigest: `0x${'a3'.repeat(32)}`,
      }),
      remotePeerId: 'peer-current',
    }]);
    releaseFirst.resolve();

    await expect(current).resolves.toMatchObject({ outcome: 'failed' });
    await receiver.whenIdle();
    // The queued history (v2) survives the failed jump untouched. Only the
    // strictly older ACTIVE ambient head (v1) was preempted for the verified
    // head, so it settles as closed rather than running to its own failure.
    expect(versions).toEqual(['1', '3', '2']);
    expect(receiver.stats()).toMatchObject({
      applied: 1,
      failed: 1,
      preemptedActive: 1,
      supersededQueued: 0,
    });
  });

  it('does not prioritize an unverified awaited provider set', async () => {
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const versions: string[] = [];
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (_peerId, head) => {
      versions.push(head.catalogVersion);
      if (head.catalogVersion === '1') {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return 'applied';
    }), { maxConcurrent: 1, maxAttempts: 1, retryBackoffMs: 0 });

    receiver.schedule(announcement({ catalogVersion: '1' }), 'peer-ambient');
    await firstStarted.promise;
    receiver.schedule(announcement({
      catalogVersion: '2',
      catalogHeadObjectDigest: `0x${'a2'.repeat(32)}`,
    }), 'peer-ambient');
    const unverified = receiver.scheduleManyAndWait([{
      announcement: announcement({
        catalogVersion: '100',
        catalogHeadObjectDigest: `0x${'f1'.repeat(32)}`,
      }),
      remotePeerId: 'peer-explicit',
    }]);
    releaseFirst.resolve();

    await expect(unverified).resolves.toMatchObject({ outcome: 'applied' });
    await receiver.whenIdle();
    expect(versions).toEqual(['1', '2', '100']);
    expect(receiver.stats().supersededQueued).toBe(0);
  });

  it('never retires an older caller-awaited request as ambient work', async () => {
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const versions: string[] = [];
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (_peerId, head) => {
      versions.push(head.catalogVersion);
      if (head.catalogVersion === '1') {
        firstStarted.resolve();
        await releaseFirst.promise;
        throw new Error('stale provider');
      }
      return 'applied';
    }), { maxConcurrent: 1, maxAttempts: 1, retryBackoffMs: 0 });

    receiver.schedule(announcement({ catalogVersion: '1' }), 'peer-ambient');
    await firstStarted.promise;
    const awaitedOlder = receiver.scheduleManyAndWait([{
      announcement: announcement({
        catalogVersion: '2',
        catalogHeadObjectDigest: `0x${'a2'.repeat(32)}`,
      }),
      remotePeerId: 'peer-explicit',
    }]);
    const current = receiver.scheduleVerifiedCurrentHeadAndWait([{
      announcement: announcement({
        catalogVersion: '100',
        catalogHeadObjectDigest: `0x${'f1'.repeat(32)}`,
      }),
      remotePeerId: 'peer-current',
    }]);
    releaseFirst.resolve();

    await expect(current).resolves.toMatchObject({ outcome: 'applied' });
    await expect(awaitedOlder).resolves.toMatchObject({ outcome: 'applied' });
    expect(versions).toEqual(['1', '100', '2']);
    expect(receiver.stats().supersededQueued).toBe(0);
  });

  it('isolates an explicit provider set from pre-existing same-head ambient work', async () => {
    const ambientStarted = deferred<void>();
    const releaseAmbient = deferred<void>();
    const peers: string[] = [];
    let applied = false;
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(
      async (peerId) => {
        peers.push(peerId);
        if (peerId !== 'peerC') throw new Error('explicit provider must not be needed');
        ambientStarted.resolve(undefined);
        await releaseAmbient.promise;
        applied = true;
        return 'applied';
      },
      async () => applied,
    ), { maxProvidersPerHead: 1, retryBackoffMs: 0 });

    receiver.schedule(announcement(), 'peerC');
    await ambientStarted.promise;
    const explicit = receiver.scheduleManyAndWait([
      { announcement: announcement(), remotePeerId: 'peerA' },
      { announcement: announcement(), remotePeerId: 'peerB' },
    ]);
    releaseAmbient.resolve(undefined);

    await expect(explicit).resolves.toMatchObject({
      outcome: 'already-applied',
      appliedProviderPeerId: null,
    });
    expect(peers).toEqual(['peerC']);
    expect(receiver.stats()).toMatchObject({
      scheduled: 3,
      applied: 1,
      dedupedAlreadyApplied: 1,
    });
    await receiver.close();
  });

  it('accounts positive provider retry backoff in the task result path', async () => {
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (peerId) => {
      if (peerId === 'peerA') throw new Error('provider lost');
      return 'applied';
    }), { maxAttempts: 1, retryBackoffMs: 4 });

    const completion = await receiver.scheduleManyAndWait([
      { announcement: announcement(), remotePeerId: 'peerA' },
      { announcement: announcement(), remotePeerId: 'peerB' },
    ]);
    expect(completion).toMatchObject({
      outcome: 'applied',
      appliedProviderPeerId: 'peerB',
      providerAttempts: 2,
    });
    expect(receiver.stats().providerBackoffMs).toBe(4);
  });

  it('never retries an authoritative not-found peer while a viable peer can retry', async () => {
    const peers: string[] = [];
    let peerBAttempts = 0;
    const firstAttempt = deferred<void>();
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (peerId) => {
      peers.push(peerId);
      if (peerId === 'peerA') {
        firstAttempt.resolve();
        return 'not-found';
      }
      peerBAttempts += 1;
      if (peerBAttempts === 1) throw new Error('peerB transient');
      return 'applied';
    }), { maxAttempts: 3, retryBackoffMs: 0 });

    receiver.schedule(announcement(), 'peerA');
    await firstAttempt.promise;
    receiver.schedule(announcement(), 'peerB');
    await receiver.whenIdle();

    expect(peers).toEqual(['peerA', 'peerB', 'peerB']);
    expect(receiver.stats()).toMatchObject({ applied: 1, notFound: 0, failed: 0 });
  });

  it('tries a newly retained provider even when the first provider used its only attempt', async () => {
    const peers: string[] = [];
    const firstAttempt = deferred<void>();
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (peerId) => {
      peers.push(peerId);
      if (peerId === 'peerA') {
        firstAttempt.resolve();
        return 'not-found';
      }
      return 'applied';
    }), { maxAttempts: 1, retryBackoffMs: 0 });
    receiver.schedule(announcement(), 'peerA');
    await firstAttempt.promise;
    receiver.schedule(announcement(), 'peerB');
    await receiver.whenIdle();
    expect(peers).toEqual(['peerA', 'peerB']);
    expect(receiver.stats()).toMatchObject({ applied: 1, notFound: 0, failed: 0 });
  });

  it('retries a provider when a new hint supersedes its in-flight not-found observation', async () => {
    const script = scriptedReconciler(['peerA', 'peerB', 'peerA']);
    const receiver = new Rfc64PublicCatalogReceiverV1(
      script.reconciler,
      { maxAttempts: 3, retryBackoffMs: 0 },
    );

    receiver.schedule(announcement(), 'peerA');
    receiver.schedule(announcement(), 'peerB');
    await script.steps[0]!.started.promise;
    script.steps[0]!.result.resolve('not-found');
    await script.steps[1]!.started.promise;

    // peerA has made the content available since its first fetch. The exact
    // repeated hint must revive it without creating duplicate semantic work.
    receiver.schedule(announcement(), 'peerA');
    script.steps[1]!.result.resolve('not-found');
    await script.steps[2]!.started.promise;
    script.steps[2]!.result.resolve('applied');
    await receiver.whenIdle();

    expect(script.peers).toEqual(['peerA', 'peerB', 'peerA']);
    expect(receiver.stats()).toMatchObject({
      scheduled: 3,
      dedupedInFlight: 2,
      applied: 1,
      notFound: 0,
      failed: 0,
    });
  });

  it('does not lose a refreshed hint accepted during terminal promise settlement', async () => {
    const script = scriptedReconciler(['peerA', 'peerB', 'peerA']);
    const receiver = new Rfc64PublicCatalogReceiverV1(
      script.reconciler,
      { maxAttempts: 2, retryBackoffMs: 0 },
    );

    receiver.schedule(announcement(), 'peerA');
    receiver.schedule(announcement(), 'peerB');
    await script.steps[0]!.started.promise;
    script.steps[0]!.result.resolve('not-found');
    await script.steps[1]!.started.promise;

    // Resolving B queues #runTask's terminal continuation first. This queued
    // refresh runs after that decision but before the completion handler that
    // used to delete the pending task.
    script.steps[1]!.result.resolve('not-found');
    queueMicrotask(() => receiver.schedule(announcement(), 'peerA'));

    await script.steps[2]!.started.promise;
    script.steps[2]!.result.resolve('applied');
    await receiver.whenIdle();

    expect(script.peers).toEqual(['peerA', 'peerB', 'peerA']);
    expect(receiver.stats()).toMatchObject({
      scheduled: 3,
      dedupedInFlight: 2,
      applied: 1,
      notFound: 0,
      failed: 0,
    });
  });

  it('reports an explicit error when a fresh hint arrives after the last attempt starts', async () => {
    const script = scriptedReconciler(['peerA']);
    const onError = vi.fn();
    const receiver = new Rfc64PublicCatalogReceiverV1(
      script.reconciler,
      { maxAttempts: 1, retryBackoffMs: 0, onError },
    );

    receiver.schedule(announcement(), 'peerA');
    await script.steps[0]!.started.promise;
    receiver.schedule(announcement(), 'peerA');
    script.steps[0]!.result.resolve('not-found');
    await receiver.whenIdle();

    expect(script.peers).toEqual(['peerA']);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBeInstanceOf(Error);
    expect((onError.mock.calls[0]?.[1] as Error).message)
      .toMatch(/attempt budget.*latest accepted provider hint/);
    expect(receiver.stats()).toMatchObject({ notFound: 0, failed: 1 });
  });

  it('coalesces repeated refreshed hints into one bounded retry per provider observation', async () => {
    const script = scriptedReconciler(['peerA', 'peerB', 'peerA', 'peerB']);
    const receiver = new Rfc64PublicCatalogReceiverV1(
      script.reconciler,
      { maxAttempts: 32, retryBackoffMs: 0 },
    );

    receiver.schedule(announcement(), 'peerA');
    await script.steps[0]!.started.promise;
    for (let index = 0; index < 50; index += 1) {
      receiver.schedule(announcement(), 'peerA');
    }
    receiver.schedule(announcement(), 'peerB');
    script.steps[0]!.result.resolve('not-found');

    await script.steps[1]!.started.promise;
    for (let index = 0; index < 50; index += 1) {
      receiver.schedule(announcement(), 'peerB');
    }
    script.steps[1]!.result.resolve('not-found');
    await script.steps[2]!.started.promise;
    script.steps[2]!.result.resolve('not-found');
    await script.steps[3]!.started.promise;
    script.steps[3]!.result.resolve('not-found');
    await receiver.whenIdle();

    // Fifty duplicates for each peer collapse to the newest observation. With
    // no later observation, both providers settle after exactly one refresh.
    expect(script.peers).toEqual(['peerA', 'peerB', 'peerA', 'peerB']);
    expect(receiver.stats()).toMatchObject({
      scheduled: 102,
      dedupedInFlight: 101,
      applied: 0,
      notFound: 1,
      failed: 0,
      inFlight: 0,
      queued: 0,
    });
  });

  it('fairly alternates two providers when each advertises a fresher in-flight observation', async () => {
    const script = scriptedReconciler(['peerA', 'peerB', 'peerA', 'peerB']);
    const receiver = new Rfc64PublicCatalogReceiverV1(
      script.reconciler,
      { maxAttempts: 2, retryBackoffMs: 0 },
    );

    receiver.schedule(announcement(), 'peerA');
    await script.steps[0]!.started.promise;
    receiver.schedule(announcement(), 'peerB');
    script.steps[0]!.result.resolve('not-found');

    await script.steps[1]!.started.promise;
    receiver.schedule(announcement(), 'peerA');
    script.steps[1]!.result.resolve('not-found');

    await script.steps[2]!.started.promise;
    receiver.schedule(announcement(), 'peerB');
    script.steps[2]!.result.resolve('not-found');

    await script.steps[3]!.started.promise;
    script.steps[3]!.result.resolve('applied');
    await receiver.whenIdle();

    expect(script.peers).toEqual(['peerA', 'peerB', 'peerA', 'peerB']);
    expect(receiver.stats()).toMatchObject({
      scheduled: 4,
      dedupedInFlight: 3,
      applied: 1,
      notFound: 0,
      failed: 0,
    });
  });

  it('does not reset an exhausted provider budget when refreshed during an alternate fetch', async () => {
    const script = scriptedReconciler(['peerA', 'peerB']);
    const onError = vi.fn();
    const peerAError = new Error('peerA exhausted');
    const receiver = new Rfc64PublicCatalogReceiverV1(
      script.reconciler,
      { maxAttempts: 1, retryBackoffMs: 0, onError },
    );

    receiver.schedule(announcement(), 'peerA');
    await script.steps[0]!.started.promise;
    receiver.schedule(announcement(), 'peerB');
    script.steps[0]!.result.reject(peerAError);

    await script.steps[1]!.started.promise;
    for (let index = 0; index < 50; index += 1) {
      receiver.schedule(announcement(), 'peerA');
    }
    script.steps[1]!.result.resolve('not-found');
    await receiver.whenIdle();

    expect(script.peers).toEqual(['peerA', 'peerB']);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBeInstanceOf(
      Rfc64CatalogProviderFailureAggregateV1,
    );
    expect((onError.mock.calls[0]?.[1] as Rfc64CatalogProviderFailureAggregateV1))
      .toMatchObject({
        attemptedProviderCount: 2,
        providerFailures: [{ providerPeerId: 'peerA', error: peerAError }],
      });
    expect(receiver.stats()).toMatchObject({
      scheduled: 52,
      dedupedInFlight: 51,
      applied: 0,
      notFound: 0,
      failed: 1,
      inFlight: 0,
      queued: 0,
    });
  });

  it('close aborts an alternate fetch without starting a freshly revived provider', async () => {
    const script = scriptedReconciler(['peerA', 'peerB']);
    const receiver = new Rfc64PublicCatalogReceiverV1(
      script.reconciler,
      { maxAttempts: 3, retryBackoffMs: 0 },
    );

    receiver.schedule(announcement(), 'peerA');
    await script.steps[0]!.started.promise;
    receiver.schedule(announcement(), 'peerB');
    script.steps[0]!.result.resolve('not-found');

    await script.steps[1]!.started.promise;
    receiver.schedule(announcement(), 'peerA');
    const closing = receiver.close();
    expect(script.steps[1]!.signal?.aborted).toBe(true);
    script.steps[1]!.result.resolve('not-found');
    await closing;

    expect(script.peers).toEqual(['peerA', 'peerB']);
    expect(receiver.stats()).toMatchObject({ scheduled: 3, applied: 0, inFlight: 0, queued: 0 });
  });

  it('cancels and fences an in-flight reconciliation when its CG becomes inactive', async () => {
    const entered = deferred<void>();
    const onHeadApplied = vi.fn();
    let observedSignal: AbortSignal | undefined;
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(
      async (_peerId, _announcement, signal) => {
        observedSignal = signal;
        entered.resolve();
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return 'applied';
      },
    ), { onHeadApplied });
    const current = announcement();
    const completion = receiver.scheduleManyAndWait([{
      announcement: current,
      remotePeerId: 'peerA',
    }]);

    await entered.promise;
    receiver.cancelContextGraph(current.contextGraphId);

    expect(observedSignal?.aborted).toBe(true);
    await expect(completion).resolves.toEqual({
      outcome: 'closed',
      appliedProviderPeerId: null,
      providerAttempts: 0,
      error: null,
    });
    await receiver.whenIdle();
    expect(onHeadApplied).not.toHaveBeenCalled();
    expect(receiver.stats()).toMatchObject({ applied: 0, inFlight: 0, queued: 0 });
    await receiver.close();
  });

  it('requeues the same head when resubscribed while its cancelled run settles', async () => {
    const firstEntered = deferred<void>();
    const releaseFirst = deferred<Rfc64PublicCatalogReconcileResultV1>();
    const current = announcement();
    const peers: string[] = [];
    let attempts = 0;
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (peerId) => {
      peers.push(peerId);
      attempts += 1;
      if (attempts === 1) {
        firstEntered.resolve();
        return releaseFirst.promise;
      }
      return 'applied';
    }));

    const cancelled = receiver.scheduleManyAndWait([{
      announcement: current,
      remotePeerId: 'peerA',
    }]);
    await firstEntered.promise;
    receiver.cancelContextGraph(current.contextGraphId);
    const replacement = receiver.scheduleManyAndWait([{
      announcement: current,
      remotePeerId: 'peerA',
    }]);
    releaseFirst.resolve('applied');

    await expect(cancelled).resolves.toMatchObject({ outcome: 'closed' });
    await expect(replacement).resolves.toMatchObject({ outcome: 'applied' });
    await receiver.whenIdle();
    expect(peers).toEqual(['peerA', 'peerA']);
    expect(receiver.stats()).toMatchObject({ applied: 1, inFlight: 0, queued: 0 });
    await receiver.close();
  });

  it('settles queued, deferred, and active cancellation through one lifecycle owner', async () => {
    const activeEntered = deferred<void>();
    const attemptedContextGraphs: string[] = [];
    const active = announcement({
      contextGraphId: '0x1111111111111111111111111111111111111111/active',
      catalogHeadObjectDigest: `0x${'a1'.repeat(32)}`,
    });
    const queued = announcement({
      contextGraphId: '0x1111111111111111111111111111111111111111/queued',
      catalogHeadObjectDigest: `0x${'b2'.repeat(32)}`,
    });
    const deferredHead = announcement({
      contextGraphId: '0x1111111111111111111111111111111111111111/deferred',
      catalogHeadObjectDigest: `0x${'c3'.repeat(32)}`,
    });
    const onCompletion = vi.fn();
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(
      async (_peerId, head, signal) => {
        attemptedContextGraphs.push(head.contextGraphId);
        if (head.contextGraphId === active.contextGraphId) {
          activeEntered.resolve();
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return 'applied';
        }
        if (head.contextGraphId === deferredHead.contextGraphId) {
          throw new Error('finalized chain lane busy');
        }
        throw new Error('queued task must never start');
      },
    ), {
      maxConcurrent: 1,
      admissionDeferralMs: 60_000,
      isDeferrableError: (error) =>
        error instanceof Error && error.message === 'finalized chain lane busy',
      onTerminalEvent: adaptReceiverTerminalEventV1(onCompletion),
    });

    const activeCompletion = receiver.scheduleManyAndWait([{
      announcement: active,
      remotePeerId: 'peer-active',
    }]);
    await activeEntered.promise;
    const queuedCompletion = receiver.scheduleManyAndWait([{
      announcement: queued,
      remotePeerId: 'peer-queued',
    }]);
    const deferredCompletion = receiver.scheduleManyAndWait([{
      announcement: deferredHead,
      remotePeerId: 'peer-deferred',
    }]);

    receiver.cancelContextGraph(queued.contextGraphId);
    await expect(queuedCompletion).resolves.toMatchObject({ outcome: 'closed' });
    receiver.cancelContextGraph(active.contextGraphId);
    await expect(activeCompletion).resolves.toMatchObject({ outcome: 'closed' });
    await vi.waitFor(() => {
      expect(receiver.stats()).toMatchObject({ deferred: 1, inFlight: 0, queued: 0 });
    });
    receiver.cancelContextGraph(deferredHead.contextGraphId);
    await expect(deferredCompletion).resolves.toMatchObject({ outcome: 'closed' });
    await receiver.whenIdle();

    expect(attemptedContextGraphs).toEqual([
      active.contextGraphId,
      deferredHead.contextGraphId,
    ]);
    expect(receiver.stats()).toMatchObject({ deferred: 0, inFlight: 0, queued: 0 });
    expect(onCompletion.mock.calls.map(([head, outcome]) => [
      head.contextGraphId,
      outcome,
    ]).sort()).toEqual([
      [active.contextGraphId, 'closed'],
      [deferredHead.contextGraphId, 'closed'],
      [queued.contextGraphId, 'closed'],
    ].sort());
    await receiver.close();
  });

  it('round-robins transient failures with a bounded per-provider budget', async () => {
    const peers: string[] = [];
    const firstAttempt = deferred<void>();
    const onError = vi.fn();
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (peerId) => {
      peers.push(peerId);
      firstAttempt.resolve();
      throw new Error(`${peerId} transient`);
    }), { maxAttempts: 2, retryBackoffMs: 0, onError });
    receiver.schedule(announcement(), 'peerA');
    await firstAttempt.promise;
    receiver.schedule(announcement(), 'peerB');
    await receiver.whenIdle();
    expect(peers).toEqual(['peerA', 'peerB', 'peerA', 'peerB']);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toMatchObject({
      attemptedProviderCount: 2,
      providerFailures: [
        { providerPeerId: 'peerA' },
        { providerPeerId: 'peerB' },
      ],
    });
    expect(receiver.stats()).toMatchObject({ applied: 0, failed: 1 });
  });

  it('preserves a non-Error reconciliation failure passed to onError', async () => {
    const failure = { code: 'rate-limited' };
    const onError = vi.fn();
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async () => {
        throw failure;
      }),
      { maxAttempts: 1, retryBackoffMs: 0, onError },
    );

    receiver.schedule(announcement(), 'peerA');
    await receiver.whenIdle();

    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]?.[1]).toBe(failure);
    expect(receiver.stats()).toMatchObject({ applied: 0, failed: 1 });
  });

  it('reconciles the same durable head again under a rotated accepted policy', async () => {
    const oldPolicy = `0x${'71'.repeat(32)}`;
    const newPolicy = `0x${'72'.repeat(32)}`;
    const firstResult = deferred<Rfc64PublicCatalogReconcileResultV1>();
    const seenPolicies: string[] = [];
    let calls = 0;
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (_peerId, head) => {
      seenPolicies.push(head.policyDigest);
      calls += 1;
      if (calls === 1) return firstResult.promise;
      return 'applied';
    }), { maxAttempts: 1, retryBackoffMs: 0 });

    receiver.schedule(announcement({ policyDigest: oldPolicy as never }), 'peerA');
    receiver.schedule(announcement({ policyDigest: newPolicy as never }), 'peerA');
    firstResult.resolve('not-found');
    await receiver.whenIdle();

    expect(seenPolicies).toEqual([oldPolicy, newPolicy]);
    expect(receiver.stats()).toMatchObject({
      applied: 1,
      notFound: 1,
      failed: 0,
      dedupedInFlight: 0,
    });
  });

  it('caps retained providers for one exact head', async () => {
    const gate = deferred<Rfc64PublicCatalogReconcileResultV1>();
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async () => gate.promise),
      { maxProvidersPerHead: 2 },
    );
    receiver.schedule(announcement(), 'peerA');
    receiver.schedule(announcement(), 'peerB');
    receiver.schedule(announcement(), 'peerC');
    expect(receiver.stats()).toMatchObject({ dedupedInFlight: 2, droppedProviders: 1 });
    gate.resolve('applied');
    await receiver.whenIdle();
  });

  it('skips an exact head only when durable applied state says complete', async () => {
    const reconcileHead = vi.fn(async () => 'applied' as const);
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(reconcileHead, async () => true),
    );
    receiver.schedule(announcement(), 'peerA');
    await receiver.whenIdle();
    expect(reconcileHead).not.toHaveBeenCalled();
    expect(receiver.stats()).toMatchObject({ dedupedAlreadyApplied: 1, applied: 0 });
  });

  it('does not treat a not-found response as applied', async () => {
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async () => 'not-found'),
    );
    receiver.schedule(announcement(), 'peerA');
    await receiver.whenIdle();
    expect(receiver.stats()).toMatchObject({ notFound: 1, applied: 0 });
  });

  it('drops distinct heads when the bounded queue is full', async () => {
    const gate = deferred<Rfc64PublicCatalogReconcileResultV1>();
    const onAttemptStart = vi.fn();
    const onCompletion = vi.fn();
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async () => gate.promise),
      {
        maxConcurrent: 1,
        maxQueue: 1,
        onAttemptStart,
        onTerminalEvent: adaptReceiverTerminalEventV1(onCompletion),
      },
    );
    const running = headWith(`0x${'a1'.repeat(32)}`);
    const queued = headWith(`0x${'a2'.repeat(32)}`);
    const dropped = headWith(`0x${'a3'.repeat(32)}`);
    receiver.schedule(running, 'peer');
    receiver.schedule(queued, 'peer');
    receiver.schedule(dropped, 'peer');
    expect(receiver.stats().droppedQueueFull).toBe(1);
    expect(onAttemptStart).toHaveBeenCalledTimes(2);
    expect(onCompletion).toHaveBeenCalledExactlyOnceWith(dropped, 'dropped');
    gate.resolve('not-found');
    await receiver.whenIdle();
    expect(onCompletion).toHaveBeenCalledTimes(3);
    expect(onCompletion.mock.calls.filter(([head]) => head === running)).toEqual([
      [running, 'not-found'],
    ]);
    expect(onCompletion.mock.calls.filter(([head]) => head === queued)).toEqual([
      [queued, 'not-found'],
    ]);
    expect(onCompletion.mock.calls.filter(([head]) => head === dropped)).toEqual([
      [dropped, 'dropped'],
    ]);
  });

  it('retries transient failures with bounded backoff', async () => {
    let attempts = 0;
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('transient network failure');
      return 'applied';
    }), { maxAttempts: 3, retryBackoffMs: 1 });
    receiver.schedule(announcement(), 'peerA');
    await receiver.whenIdle();
    expect(attempts).toBe(3);
    expect(receiver.stats()).toMatchObject({ applied: 1, failed: 0 });
  });

  it('reports failure after maxAttempts', async () => {
    const onError = vi.fn();
    const onCompletion = vi.fn();
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async () => { throw new Error('down'); }),
      {
        maxAttempts: 2,
        retryBackoffMs: 1,
        onError,
        onTerminalEvent: adaptReceiverTerminalEventV1(onCompletion),
      },
    );
    const head = announcement();
    receiver.schedule(head, 'peerA');
    await receiver.whenIdle();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onCompletion).toHaveBeenCalledExactlyOnceWith(head, 'failed');
    expect(receiver.stats()).toMatchObject({ failed: 1, applied: 0 });
  });

  it('keeps deprecated reconciliation lifecycle observers balanced', async () => {
    let nextToken = 40;
    const onReconciliationAttemptStart = vi.fn(() => ++nextToken);
    const onReconciliationAttemptSuccess = vi.fn();
    const onReconciliationAttemptEnd = vi.fn();
    const onError = vi.fn();
    const successfulHead = headWith(`0x${'d1'.repeat(32)}`);
    const failedHead = headWith(`0x${'d2'.repeat(32)}`);
    const failure = new Error('terminal provider failure');
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (_peerId, head) => {
      if (head.catalogHeadObjectDigest === successfulHead.catalogHeadObjectDigest) {
        return 'applied';
      }
      throw failure;
    }), {
      maxAttempts: 1,
      retryBackoffMs: 0,
      onError,
      onReconciliationAttemptStart,
      onReconciliationAttemptSuccess,
      onReconciliationAttemptEnd,
    });

    await expect(receiver.scheduleManyAndWait([{
      announcement: successfulHead,
      remotePeerId: 'peer-success',
    }])).resolves.toMatchObject({ outcome: 'applied' });
    await expect(receiver.scheduleManyAndWait([{
      announcement: failedHead,
      remotePeerId: 'peer-failure',
    }])).resolves.toMatchObject({ outcome: 'failed' });

    expect(onReconciliationAttemptStart.mock.calls).toEqual([
      [successfulHead],
      [failedHead],
    ]);
    expect(onReconciliationAttemptSuccess).toHaveBeenCalledOnce();
    expect(onReconciliationAttemptSuccess).toHaveBeenCalledWith(successfulHead, 41);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(failedHead, expect.any(Error), 42);
    expect(onReconciliationAttemptEnd.mock.calls).toEqual([
      [successfulHead, 41],
      [failedHead, 42],
    ]);
  });

  it('starts a new semantic attempt only after the prior same-head task is terminal', async () => {
    const onAttemptStart = vi.fn();
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async () => { throw new Error('terminal'); }),
      { maxAttempts: 1, retryBackoffMs: 0, onAttemptStart },
    );
    const head = announcement();
    receiver.schedule(head, 'peerA');
    receiver.schedule(head, 'peerB');
    await receiver.whenIdle();
    expect(onAttemptStart).toHaveBeenCalledTimes(1);

    receiver.schedule(head, 'peerA');
    await receiver.whenIdle();
    expect(onAttemptStart).toHaveBeenCalledTimes(2);
  });

  it('returns each queued rotated-policy attempt exact terminal outcome', async () => {
    const olderStarted = deferred<void>();
    const releaseOlder = deferred<void>();
    const older = announcement({ policyDigest: `0x${'71'.repeat(32)}` });
    const newer = announcement({ policyDigest: `0x${'72'.repeat(32)}` });
    const reconciledPolicies: string[] = [];
    const olderError = Object.assign(
      new Error('older policy failed'),
      { code: 'older-policy-failed' },
    );
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (_peerId, head) => {
      reconciledPolicies.push(head.policyDigest);
      if (head.policyDigest === older.policyDigest) {
        olderStarted.resolve(undefined);
        await releaseOlder.promise;
        throw olderError;
      }
      return 'applied';
    }), {
      maxAttempts: 1,
      retryBackoffMs: 0,
    });

    const olderCompletion = receiver.scheduleManyAndWait([{
      announcement: older,
      remotePeerId: 'peer-old',
    }]);
    await olderStarted.promise;
    const newerCompletion = receiver.scheduleManyAndWait([{
      announcement: newer,
      remotePeerId: 'peer-new',
    }]);
    releaseOlder.resolve(undefined);

    await expect(olderCompletion).resolves.toMatchObject({
      outcome: 'failed',
      error: olderError,
    });
    await expect(newerCompletion).resolves.toMatchObject({ outcome: 'applied', error: null });
    expect(reconciledPolicies).toEqual([older.policyDigest, newer.policyDigest]);
    expect(receiver.stats()).toMatchObject({ failed: 1, applied: 1 });
  });

  it('returns task-scoped not-found and failed outcomes without a shared registry', async () => {
    const notFoundHead = headWith(`0x${'a3'.repeat(32)}`);
    const failedHead = headWith(`0x${'a4'.repeat(32)}`);
    const terminalFailure = Object.assign(
      new Error('terminal failure'),
      { code: 'terminal-failure' },
    );
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (_peerId, head) => {
      if (head.catalogHeadObjectDigest === notFoundHead.catalogHeadObjectDigest) {
        return 'not-found';
      }
      throw terminalFailure;
    }), {
      maxAttempts: 1,
      retryBackoffMs: 0,
    });

    const [notFound, failed] = await Promise.all([
      receiver.scheduleManyAndWait([{
        announcement: notFoundHead,
        remotePeerId: 'peer-not-found',
      }]),
      receiver.scheduleManyAndWait([{
        announcement: failedHead,
        remotePeerId: 'peer-failed',
      }]),
    ]);

    expect(receiver.stats()).toMatchObject({ notFound: 1, failed: 1 });
    expect(notFound).toMatchObject({ outcome: 'not-found', error: null });
    expect(failed).toMatchObject({ outcome: 'failed', error: terminalFailure });
  });

  it('reports the not-found terminal through onNotFound with the provider tally', async () => {
    const onNotFound = vi.fn();
    const onError = vi.fn();
    const onCompletion = vi.fn();
    const receiver = new Rfc64PublicCatalogReceiverV1(
      reconciler(async () => 'not-found'),
      {
        maxAttempts: 1,
        retryBackoffMs: 0,
        onNotFound,
        onError,
        onTerminalEvent: adaptReceiverTerminalEventV1(onCompletion),
      },
    );
    const head = announcement();

    receiver.schedule(head, 'peerA');
    receiver.schedule(head, 'peerB');
    await receiver.whenIdle();

    // Every retained provider denied the head: no thrown error exists on this
    // path, so the dedicated observer is the only operator-visible signal.
    expect(onNotFound).toHaveBeenCalledExactlyOnceWith(head, 2, 2);
    expect(onError).not.toHaveBeenCalled();
    expect(onCompletion).toHaveBeenCalledExactlyOnceWith(head, 'not-found');
    expect(receiver.stats()).toMatchObject({ notFound: 1, applied: 0, failed: 0 });
  });

  it('serializes different heads in one catalog scope', async () => {
    const firstGate = deferred<Rfc64PublicCatalogReconcileResultV1>();
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      calls += 1;
      if (calls === 1) await firstGate.promise;
      active -= 1;
      return 'applied';
    }), { maxConcurrent: 4 });
    receiver.schedule(headWith(`0x${'a1'.repeat(32)}`), 'peerA');
    receiver.schedule(headWith(`0x${'a2'.repeat(32)}`), 'peerB');
    await Promise.resolve();
    expect(calls).toBe(1);
    firstGate.resolve('applied');
    await receiver.whenIdle();
    expect(calls).toBe(2);
    expect(maxActive).toBe(1);
  });

  it('allows independent catalog scopes to use the bounded pool concurrently', async () => {
    const gate = deferred<Rfc64PublicCatalogReconcileResultV1>();
    let active = 0;
    let maxActive = 0;
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await gate.promise;
      active -= 1;
      return 'applied';
    }), { maxConcurrent: 2 });
    receiver.schedule(announcement(), 'peerA');
    receiver.schedule(announcement({ authorAddress: '0x3333333333333333333333333333333333333333' as never }), 'peerB');
    await Promise.resolve();
    await Promise.resolve();
    expect(maxActive).toBe(2);
    gate.resolve('applied');
    await receiver.whenIdle();
  });

  it('close awaits in-flight reconciliation, passes an abort signal, and rejects new work', async () => {
    const reconcileGate = deferred<Rfc64PublicCatalogReconcileResultV1>();
    let observedSignal: AbortSignal | undefined;
    const onCompletion = vi.fn();
    const receiver = new Rfc64PublicCatalogReceiverV1(reconciler(async (_peer, _head, signal) => {
      observedSignal = signal;
      return reconcileGate.promise;
    }), { onTerminalEvent: adaptReceiverTerminalEventV1(onCompletion) });
    const activeHead = announcement();
    receiver.schedule(activeHead, 'peerA');
    await Promise.resolve();
    const closing = receiver.close();
    expect(observedSignal?.aborted).toBe(true);
    reconcileGate.resolve('applied');
    await closing;
    const postCloseAmbientHead = headWith(`0x${'cc'.repeat(32)}`);
    receiver.schedule(postCloseAmbientHead, 'peerA');
    expect(receiver.stats().scheduled).toBe(1);

    const postCloseAwaitedHead = headWith(`0x${'dd'.repeat(32)}`);
    const postClose = await Promise.race([
      receiver.scheduleManyAndWait([{
        announcement: postCloseAwaitedHead,
        remotePeerId: 'peerB',
      }]),
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('post-close awaited scheduling did not settle')),
          100,
        );
        timer.unref?.();
      }),
    ]);
    expect(postClose).toEqual({
      outcome: 'closed',
      appliedProviderPeerId: null,
      providerAttempts: 0,
      error: null,
    });
    expect(receiver.stats().scheduled).toBe(1);
    expect(onCompletion.mock.calls).toEqual([
      [activeHead, 'closed'],
      [postCloseAmbientHead, 'closed'],
      [postCloseAwaitedHead, 'closed'],
    ]);
  });
});

describe('normalized receiver satisfaction capabilities', () => {
  it.each(['current', 'legacy'] as const)('defaults durable satisfaction to the %s contract and retains its receiver', async kind => {
    const source = { marker: true, reconcileHead: vi.fn(),
      ...(kind === 'current' ? { async isHeadSatisfied() { return this.marker; } }
        : { async isHeadApplied() { return this.marker; } }) };
    const normalized = normalizeRfc64PublicCatalogReceiverReconcilerV1(source as Rfc64PublicCatalogReceiverReconcilerV1);
    expect(normalized.isHeadDurablySatisfied).toBe(normalized.isHeadSatisfied);
    expect(await normalized.isHeadDurablySatisfied(announcement())).toBe(true);
    source.marker = false;
    expect(await normalized.isHeadSatisfied(announcement())).toBe(false);
  });
  it('preserves distinct durable and known checks with their receiver', async () => {
    const source = { durable: true, reconcileHead: vi.fn(), isHeadSatisfied: async () => false,
      async isHeadDurablySatisfied() { return this.durable; },
      isHeadKnownSatisfied() { return this.durable; } };
    const normalized = normalizeRfc64PublicCatalogReceiverReconcilerV1(source);
    expect(await normalized.isHeadSatisfied(announcement())).toBe(false);
    expect(await normalized.isHeadDurablySatisfied(announcement())).toBe(true);
    expect(normalized.isHeadKnownSatisfied?.(announcement())).toBe(true);
    source.durable = false;
    expect(await normalized.isHeadDurablySatisfied(announcement())).toBe(false);
  });
});
