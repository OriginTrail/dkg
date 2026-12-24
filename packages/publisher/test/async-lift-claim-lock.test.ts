import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it, vi } from 'vitest';
import {
  OxigraphStore, activeDefaultStoreWorkPriority, controlStoreOptions, withDefaultStoreWorkPriority,
} from '@origintrail-official/dkg-storage';
import { withClaimDomainLock, type ClaimLockKind, type ClaimLockQueue } from '../src/async-lift-claim-lock.js';
import type { ClaimLockObservation } from '../src/async-lift-claim-lock.js';
import { ClaimTrace, withObservedClaimLock } from '../src/async-lift-claim-trace.js';
import { TripleStoreAsyncLiftPublisher } from '../src/index.js';
import { kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function harness() {
  const queues = new Map<string, ClaimLockQueue>();
  const order: string[] = [];
  let active = 0;
  const run = (kind: ClaimLockKind, name: string, work: () => Promise<void> = async () => undefined) =>
    withClaimDomainLock(queues, 'graph', kind, async () => {
      expect(active).toBe(0);
      active += 1;
      order.push(name);
      try { await work(); } finally { active -= 1; }
    });
  async function hold() {
    const entered = deferred();
    const release = deferred();
    const done = run('admission', 'holder', async () => { entered.resolve(); await release.promise; });
    await entered.promise;
    return { release: release.resolve, done };
  }
  return { queues, order, run, hold };
}

describe('claim-domain admission bypass', () => {
  it('passes an admission convoy once per admission, including claims arriving while the bypass runs', async () => {
    const h = harness();
    const holder = await h.hold();
    const a1 = h.run('admission', 'a1');
    const a2 = h.run('admission', 'a2');
    const a3 = h.run('admission', 'a3');
    const entered = deferred();
    const release = deferred();
    const c1 = h.run('claim', 'c1', async () => { entered.resolve(); await release.promise; });
    holder.release();
    await entered.promise;
    expect(h.order).toEqual(['holder', 'c1']);
    const c2 = h.run('claim', 'c2');
    const c3 = h.run('claim', 'c3');
    release.resolve();
    await Promise.all([holder.done, a1, a2, a3, c1, c2, c3]);
    expect(h.order).toEqual(['holder', 'c1', 'a1', 'c2', 'a2', 'c3', 'a3']);
    expect(h.queues.size).toBe(0);
  });

  it.each(['claim', 'admission'] as const)('preserves same-kind %s FIFO', async (kind) => {
    const h = harness();
    const holder = await h.hold();
    const pending = Array.from({ length: 8 }, (_, i) => h.run(kind, String(i)));
    holder.release();
    await Promise.all([holder.done, ...pending]);
    expect(h.order).toEqual(['holder', ...Array.from({ length: 8 }, (_, i) => String(i))]);
    expect(h.queues.size).toBe(0);
  });

  it.each(['transition', 'recovery', 'sweep', 'admin'] as const)('never crosses a %s barrier in the waiting prefix', async (barrier) => {
    const h = harness();
    const holder = await h.hold();
    const pending = [
      h.run('admission', 'a1'), h.run('admission', 'a2'), h.run('claim', 'c1'),
      h.run(barrier, 'barrier'), h.run('claim', 'c2'),
    ];
    holder.release();
    await Promise.all([holder.done, ...pending]);
    expect(h.order).toEqual(['holder', 'c1', 'a1', 'a2', 'barrier', 'c2']);
    expect(h.queues.size).toBe(0);
  });

  it('runs a head barrier before all later claims', async () => {
    const h = harness();
    const holder = await h.hold();
    const pending = [h.run('admin', 'barrier'), h.run('admission', 'a1'), h.run('claim', 'c1')];
    holder.release();
    await Promise.all([holder.done, ...pending]);
    expect(h.order).toEqual(['holder', 'barrier', 'c1', 'a1']);
  });

  it.each(['idle', 'throw', 'reject'] as const)('consumes the admission credit when an expedited claim ends with %s', async (outcome) => {
    const h = harness();
    const holder = await h.hold();
    const a1 = h.run('admission', 'a1');
    const error = new Error('claim failure');
    const claim = withClaimDomainLock(h.queues, 'graph', 'claim', () => {
      h.order.push('c1');
      if (outcome === 'throw') throw error;
      return outcome === 'reject' ? Promise.reject(error) : Promise.resolve(null);
    }).then((value) => ({ value }), (cause: unknown) => ({ cause }));
    const c2 = h.run('claim', 'c2');
    holder.release();
    const result = await claim;
    await Promise.all([holder.done, a1, c2]);
    expect(h.order).toEqual(['holder', 'c1', 'a1', 'c2']);
    expect(result).toEqual(outcome === 'idle' ? { value: null } : { cause: error });
    expect(h.queues.size).toBe(0);
  });

  it('does not poison successors when an admission rejects', async () => {
    const h = harness();
    const holder = await h.hold();
    const error = new Error('admission failure');
    const admission = h.run('admission', 'a1', async () => { throw error; })
      .then(() => undefined, (cause: unknown) => cause);
    const c1 = h.run('claim', 'c1');
    const c2 = h.run('claim', 'c2');
    holder.release();
    expect(await admission).toBe(error);
    await Promise.all([holder.done, c1, c2]);
    expect(h.order).toEqual(['holder', 'c1', 'a1', 'c2']);
    expect(h.queues.size).toBe(0);
  });

  it('lets disjoint graph domains progress while one domain is held', async () => {
    const h = harness();
    const holder = await h.hold();
    await expect(withClaimDomainLock(h.queues, 'other-graph', 'claim', async () => 42)).resolves.toBe(42);
    expect(h.queues.size).toBe(1);
    holder.release();
    await holder.done;
    expect(h.queues.size).toBe(0);
  });

  // OT-RFC-73 S1: the lock hands ownership on from whoever releases it (here a caller in the 'ack' lane), yet each
  // callback keeps its OWN caller's async context and ambient lane, and a caller with none sees none. The lock
  // installs no lane of its own. That is why the publisher's control calls made inside it carry their queue tag
  // as explicit options (see the bulk retry test below) instead of relying on an ambient lane.
  it('keeps each callback in its original caller async context and ambient lane, and installs none of its own', async () => {
    const h = harness();
    const context = new AsyncLocalStorage<string>();
    const holder = await h.hold();
    const seen: unknown[] = [];
    const normal = context.run('normal-caller', () => withDefaultStoreWorkPriority('normal', () =>
      h.run('admission', 'normal', async () => { seen.push([context.getStore(), activeDefaultStoreWorkPriority()]); })));
    const background = context.run('background-caller', () => withDefaultStoreWorkPriority('background', () =>
      h.run('claim', 'background', async () => { seen.push([context.getStore(), activeDefaultStoreWorkPriority()]); })));
    const bare = h.run('admin', 'bare', async () => { seen.push([context.getStore(), activeDefaultStoreWorkPriority()]); });
    withDefaultStoreWorkPriority('ack', holder.release);
    await Promise.all([holder.done, normal, background, bare]);
    expect(seen).toEqual([
      ['background-caller', 'background'], ['normal-caller', 'normal'], [undefined, undefined],
    ]);
  });
});

describe('claim-domain observer boundaries', () => {
  it('reserves the first owner synchronously before a reentrant queued observer', async () => {
    const queues = new Map<string, ClaimLockQueue>();
    const order: string[] = [];
    let reentrant!: Promise<void>;
    const first = withClaimDomainLock(queues, 'graph', 'admission', async () => { order.push('first'); }, {
      queued: () => {
        expect(queues.size).toBe(1);
        reentrant = withClaimDomainLock(queues, 'graph', 'claim', async () => { order.push('reentrant'); });
      },
    });
    await Promise.all([first, reentrant]);
    expect(order).toEqual(['first', 'reentrant']);
    expect(queues.size).toBe(0);
  });

  it('reserves a successor before acquired/released observers can enqueue later callers', async () => {
    const queues = new Map<string, ClaimLockQueue>();
    const order: string[] = [];
    const gate = deferred();
    const entered = deferred();
    const pending: Promise<void>[] = [];
    const first = withClaimDomainLock(queues, 'graph', 'claim', async () => {
      order.push('first'); entered.resolve(); await gate.promise;
    }, {
      acquired: () => { pending.push(withClaimDomainLock(queues, 'graph', 'admission', async () => { order.push('reserved'); })); },
      released: () => { pending.push(withClaimDomainLock(queues, 'graph', 'claim', async () => { order.push('late'); })); },
    });
    await entered.promise;
    gate.resolve();
    await first;
    await Promise.all(pending);
    expect(order).toEqual(['first', 'reserved', 'late']);
    expect(queues.size).toBe(0);
  });

  it('does not evict a replacement queue created by the final released observer', async () => {
    const queues = new Map<string, ClaimLockQueue>();
    const entered = deferred();
    const release = deferred();
    let replacement!: Promise<void>;
    await withClaimDomainLock(queues, 'graph', 'admission', async () => undefined, {
      released: () => {
        expect(queues.size).toBe(0);
        replacement = withClaimDomainLock(queues, 'graph', 'claim', async () => {
          entered.resolve(); await release.promise;
        });
      },
    });
    await entered.promise;
    expect(queues.size).toBe(1);
    release.resolve();
    await replacement;
    expect(queues.size).toBe(0);
  });

  it.each(['queued', 'acquired', 'released'] as const)('isolates throwing %s hooks and getters', async (phase) => {
    for (const getter of [false, true]) {
      const queues = new Map<string, ClaimLockQueue>();
      const observation: ClaimLockObservation = {};
      const fail = () => { throw new Error('observer failure'); };
      if (getter) Object.defineProperty(observation, phase, { get: fail });
      else observation[phase] = fail;
      const first = withClaimDomainLock(queues, 'graph', 'admission', async () => 42, observation);
      const next = withClaimDomainLock(queues, 'graph', 'claim', async () => 43);
      await expect(Promise.all([first, next])).resolves.toEqual([42, 43]);
      expect(queues.size).toBe(0);
    }
  });

  it('traces full registration-to-acquisition time and releases before successor acquisition', async () => {
    const queues = new Map<string, ClaimLockQueue>();
    const events: Array<Record<string, unknown>> = [];
    let now = 0;
    const trace = new ClaimTrace({ enabled: () => true, clock: () => now, wallClock: () => 100,
      write: (line) => { events.push(JSON.parse(line.slice('async_publish_claim_trace '.length))); } });
    const entered = deferred();
    const release = deferred();
    const holder = withObservedClaimLock(queues, 'graph', async () => {
      entered.resolve(); await release.promise;
    }, 'admission', undefined, trace);
    await entered.promise;
    now = 5;
    const admission = withObservedClaimLock(queues, 'graph', async () => { now = 40; }, 'admission', undefined, trace);
    now = 10;
    const claim = withObservedClaimLock(queues, 'graph', async () => { now = 30; }, 'claim', undefined, trace);
    now = 20;
    release.resolve();
    await Promise.all([holder, admission, claim]);
    const released = events.filter((event) => event.event === 'claim_lock_released');
    expect(released).toEqual([
      expect.objectContaining({ kind: 'admission', waitMs: 0, holdMs: 20 }),
      expect.objectContaining({ kind: 'claim', waitMs: 10, holdMs: 10 }),
      expect.objectContaining({ kind: 'admission', waitMs: 25, holdMs: 10 }),
    ]);
    expect(events.filter((event) => event.event !== 'claim_lock_wait').map((event) => event.event)).toEqual([
      'claim_lock_acquired', 'claim_lock_released', 'claim_lock_acquired',
      'claim_lock_released', 'claim_lock_acquired', 'claim_lock_released',
    ]);
  });
});

describe('publisher admission convoy', () => {
  // OT-RFC-73 S1 (plan 5.1): bulk retry() lists the failed jobs INSIDE the claim lock, and the lock's successor runs
  // in its own caller's context. The list is a control call all the same: it carries the control options
  // explicitly, so it resolves to the publisher's control path whatever ambient lane that caller is in.
  it('lists the failed jobs of a bulk retry on the control path from inside the claim lock', async () => {
    const store = new OxigraphStore();
    let id = 0;
    const publisher = new TripleStoreAsyncLiftPublisher(store, {
      now: () => 1_000, idGenerator: () => `retry-${++id}`, claimTokenGenerator: () => 'retry-token', autoRetryEnabled: false,
    });
    const entered = deferred();
    const release = deferred();
    const seen: Array<{ source?: string; options: unknown; ambient: unknown }> = [];
    const originalQuery = store.query.bind(store);
    store.query = async (...args) => {
      const source = args[1]?.source;
      if (source === 'publisher.asyncLift.retryList') {
        seen.push({ source, options: args[1], ambient: activeDefaultStoreWorkPriority() });
      }
      const result = await originalQuery(...args);
      if (source === 'publisher.asyncLift.findActiveVmPublish') { entered.resolve(); await release.promise; }
      return result;
    };
    const admission = publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
    await entered.promise;
    // The retry queues behind the admission, which holds the claim lock, from a caller in the background lane.
    const retried = withDefaultStoreWorkPriority('background', () => publisher.retry());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen).toEqual([]);
    release.resolve();
    await Promise.all([admission, retried]);
    expect(seen).toEqual([{
      source: 'publisher.asyncLift.retryList',
      options: controlStoreOptions('publisher', 'publisher.asyncLift.retryList'),
      ambient: 'background',
    }]);
  });

  it('claims the first durably accepted job across publisher instances before eleven queued admissions', async () => {
    const store = new OxigraphStore();
    let id = 0;
    const makePublisher = () => new TripleStoreAsyncLiftPublisher(store, {
      now: () => 1_000, idGenerator: () => `convoy-${++id}`,
      claimTokenGenerator: () => 'convoy-token', autoRetryEnabled: false,
    });
    const admissionPublisher = makePublisher();
    const claimingPublisher = makePublisher();
    const entered = deferred();
    const release = deferred();
    let admissionReads = 0;
    let admissionReadsAtClaim: number | undefined;
    const originalQuery = store.query.bind(store);
    store.query = async (...args) => {
      const result = await originalQuery(...args);
      if (args[1]?.source === 'publisher.asyncLift.findActiveVmPublish') {
        admissionReads += 1;
        if (admissionReads === 1) { entered.resolve(); await release.promise; }
      }
      return result;
    };
    const originalReplace = store.replaceSubject.bind(store);
    store.replaceSubject = async (...args) => {
      if (args[3]?.source === 'publisher.asyncLift.walletLock.write') admissionReadsAtClaim = admissionReads;
      return originalReplace(...args);
    };
    const enqueue = (index: number) => admissionPublisher.enqueueKnowledgeAssetVmPublish(
      kaVmPublishRequest({ name: `convoy-${index}`, shareOperationId: `convoy-${index}` }),
    );
    const first = enqueue(0);
    await entered.promise;
    const queued = Array.from({ length: 11 }, (_, index) => enqueue(index + 1));
    const claim = claimingPublisher.claimNext('wallet-convoy');
    release.resolve();
    const [firstJob, claimed] = await Promise.all([first, claim]);
    await Promise.all(queued);
    expect(claimed?.jobId).toBe(firstJob);
    expect(claimed?.status).toBe('claimed');
    expect(admissionReadsAtClaim).toBe(1);
    expect(admissionReads).toBe(12);
    expect((await admissionPublisher.getStats()).accepted).toBe(11);
  });
});

describe('bounded admission wait', () => {
  it('emits one terminal withdrawal at the exact queue deadline', async () => {
    const queues = new Map<string, ClaimLockQueue>();
    const events: Array<Record<string, unknown>> = [];
    const trace = new ClaimTrace({ enabled: () => true, clock: () => Date.now(), wallClock: () => 100,
      write: (line) => { events.push(JSON.parse(line.slice('async_publish_claim_trace '.length))); } });
    const release = deferred();
    const owner = withClaimDomainLock(queues, 'graph', 'admin', () => release.promise);
    const refusal = new Error('withdrawn');
    vi.useFakeTimers();
    try {
      const call = withObservedClaimLock(queues, 'graph', async () => {}, 'admission', undefined, trace,
        { timeoutMs: 40, refusal });
      const rejected = expect(call).rejects.toBe(refusal);
      await vi.advanceTimersByTimeAsync(39);
      expect(events.map(e => e.event)).toEqual(['claim_lock_wait']);
      await vi.advanceTimersByTimeAsync(1);
      await rejected;
    } finally {
      vi.useRealTimers();
      release.resolve();
      await owner;
    }
    expect(events.map(e => e.event)).toEqual(['claim_lock_wait', 'claim_lock_withdrawn']);
    expect(events[1]?.operationId).toBe(events[0]?.operationId);
  });

  it('rejects an invalid wait before queueing without blocking the next admission', async () => {
    const queues = new Map<string, ClaimLockQueue>();
    const release = deferred();
    const owner = withClaimDomainLock(queues, 'graph', 'claim', () => release.promise);
    const invalid = vi.fn(async () => {});
    const valid = vi.fn(async () => {});
    try {
      await expect(withClaimDomainLock(queues, 'graph', 'admission', invalid, undefined,
        { timeoutMs: 2_147_483_648, refusal: new Error('withdrawn') })).rejects.toThrow('admission lock wait');
      const follower = withClaimDomainLock(queues, 'graph', 'admission', valid);
      expect(valid).not.toHaveBeenCalled();
      release.resolve();
      await follower;
      expect(valid).toHaveBeenCalledOnce();
      expect(invalid).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await owner;
    }
    expect(queues.size).toBe(0);
  });

  it('rearms an early timer until the monotonic deadline while the owner still holds the lock', async () => {
    const queues = new Map<string, ClaimLockQueue>();
    const release = deferred();
    const owner = withClaimDomainLock(queues, 'graph', 'claim', () => release.promise);
    const work = vi.fn(async () => {});
    const refusal = new Error('withdrawn');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const settled = vi.fn();
      const call = withClaimDomainLock(queues, 'graph', 'admission', work, undefined, { timeoutMs: 40, refusal });
      void call.then(settled, settled);
      clock.mockReturnValue(39.5);
      await vi.advanceTimersByTimeAsync(40);
      expect(settled).not.toHaveBeenCalled();
      clock.mockReturnValue(40.5);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledExactlyOnceWith(refusal);
      await expect(call).rejects.toBe(refusal);
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
      release.resolve();
      await owner;
    }
    expect(work).not.toHaveBeenCalled();
    expect(queues.size).toBe(0);
  });

  it('skips overdue waiters at handoff before delayed timers can run', async () => {
    const queues = new Map<string, ClaimLockQueue>();
    const release = deferred();
    const owner = withClaimDomainLock(queues, 'graph', 'admin', () => release.promise);
    const refusal = new Error('withdrawn');
    const work = vi.fn(async () => {});
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
    try {
      const enqueue = (timeoutMs: number) =>
        withClaimDomainLock(queues, 'graph', 'admission', work, undefined, { timeoutMs, refusal });
      const expired = [enqueue(10), enqueue(35)].map(p => expect(p).rejects.toBe(refusal));
      const live = enqueue(40);
      clock.mockReturnValue(135);
      release.resolve();
      await Promise.all([owner, live, ...expired]);
      expect(work).toHaveBeenCalledTimes(1);
      expect(queues.size).toBe(0);
    } finally {
      clock.mockRestore();
      release.resolve();
      await owner;
    }
  });

  it.each([false, true])('rechecks expiry after scanning for a bypass (claims %s)', async (claims) => {
    const queues = new Map<string, ClaimLockQueue>();
    const release = deferred();
    const owner = withClaimDomainLock(queues, 'graph', 'admin', () => release.promise);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const order: string[] = [];
    const refusal = new Error('withdrawn');
    const run = (name: string, timeoutMs?: number) => withClaimDomainLock(
      queues, 'graph', timeoutMs ? 'admission' : 'claim', async () => { order.push(name); },
      undefined, timeoutMs ? { timeoutMs, refusal } : undefined,
    );
    try {
      const withdrawn = expect(run('expired', 40)).rejects.toBe(refusal);
      const live = run('live', 100);
      const followers = claims ? [run('first'), run('second')] : [];
      clock.mockReturnValueOnce(39.99).mockReturnValue(40.01);
      release.resolve();
      await Promise.all([owner, withdrawn, live, ...followers]);
      expect(order).toEqual(claims ? ['first', 'live', 'second'] : ['live']);
      expect(queues.size).toBe(0);
    } finally {
      clock.mockRestore();
      release.resolve();
      await owner;
    }
  });

  it('withdraws only the waiting admission and keeps the other waiters ordered', async () => {
    const queues = new Map<string, ClaimLockQueue>();
    const release = deferred();
    const run = (work: () => Promise<void>, ms?: number) =>
      withClaimDomainLock(queues, 'graph', 'admission', work, undefined,
        ms !== undefined ? { timeoutMs: ms, refusal } : undefined);
    const refusal = new Error('withdrawn');
    const order: string[] = [];
    const owner = run(() => release.promise);
    const first = run(async () => { order.push('first'); });
    const expired = run(async () => { order.push('expired'); }, 10);
    const last = run(async () => { order.push('last'); });
    await expect(expired).rejects.toBe(refusal);
    release.resolve();
    await Promise.all([owner, first, last]);
    expect(order).toEqual(['first', 'last']);
    expect(queues.size).toBe(0);
  });

  it.each([40, 2_147_483_647])('clears wait timer on grant at %s ms', async timeoutMs => {
    vi.useFakeTimers();
    const release = deferred(), started = deferred(), finish = deferred();
    try {
      const queues = new Map<string, ClaimLockQueue>();
      const owner = withClaimDomainLock(queues, 'graph', 'claim', () => release.promise);
      const count = vi.getTimerCount();
      const slow = withClaimDomainLock(queues, 'graph', 'admission', async () => {
        started.resolve();
        await finish.promise;
        return 'committed';
      }, undefined, { timeoutMs, refusal: new Error('withdrawn') });
      expect(vi.getTimerCount()).toBe(count + 1);
      release.resolve();
      await Promise.all([owner, started.promise]);
      expect(vi.getTimerCount()).toBe(count);
      await vi.advanceTimersByTimeAsync(timeoutMs + 1);
      finish.resolve();
      await expect(slow).resolves.toBe('committed');
      expect(queues.size).toBe(0);
    } finally {
      release.resolve();
      finish.resolve();
      vi.useRealTimers();
    }
  });

  it('withdraws an admission that expires while a claim that passed it holds the lock', async () => {
    const queues = new Map<string, ClaimLockQueue>();
    const release = deferred(), claimEntered = deferred(), claimRelease = deferred();
    const owner = withClaimDomainLock(queues, 'graph', 'admin', () => release.promise);
    const refusal = new Error('withdrawn');
    const order: string[] = [];
    const phases: string[] = [];
    const work = vi.fn(async () => { order.push('admission'); });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const settled = vi.fn();
      const admission = withClaimDomainLock(queues, 'graph', 'admission', work, {
        withdrawn: () => { phases.push('withdrawn'); },
        acquired: () => { phases.push('acquired'); },
      }, { timeoutMs: 40, refusal });
      void admission.then(settled, settled);
      const claim = withClaimDomainLock(queues, 'graph', 'claim', async () => {
        order.push('claim');
        claimEntered.resolve();
        await claimRelease.promise;
      });
      const next = withClaimDomainLock(queues, 'graph', 'admission', async () => { order.push('next'); });
      const timers = vi.getTimerCount();
      clock.mockReturnValue(39);
      release.resolve();
      await claimEntered.promise;
      expect(order).toEqual(['claim']);
      // The deadline passes while the claim holds the lock. The admission's timer never runs.
      clock.mockReturnValue(40);
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(timers);
      claimRelease.resolve();
      await Promise.all([owner, claim, next]);
      expect(settled).toHaveBeenCalledExactlyOnceWith(refusal);
      await expect(admission).rejects.toBe(refusal);
      expect(vi.getTimerCount()).toBe(timers - 1);
      expect(order).toEqual(['claim', 'next']);
      expect(phases).toEqual(['withdrawn']);
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
      release.resolve();
      claimRelease.resolve();
      await owner;
    }
    expect(work).not.toHaveBeenCalled();
    expect(queues.size).toBe(0);
  });
});
