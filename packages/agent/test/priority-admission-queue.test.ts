import { describe, expect, it } from 'vitest';
import { PriorityAdmissionQueue, type PriorityAdmissionAcquireOptions } from '../src/sync/priority-admission-queue.js';
import { queueOptions } from './_helpers/priority-admission.js';

describe('priority admission queue', () => {
  it('preserves the original FIFO sequence across a running-to-queued handoff', async () => {
    let running = 0;
    const starts: string[] = [];
    const queue = new PriorityAdmissionQueue<string>({
      canRun: () => running < 1,
      claim: (entry) => {
        running += 1;
        starts.push(entry.payload);
        return () => { running -= 1; };
      },
    });
    const options = (payload: string, reserveForHandoff = false) => ({
      payload,
      ownerKey: payload,
      lane: 'responder' as const,
      priority: 1,
      priorityClass: 'elevated' as const,
      queueLimit: 2,
      agingThresholdMs: 30_000,
      reserveForHandoff,
      createBusyError: () => new Error('full'),
      createDisplacedError: () => new Error('displaced'),
    });

    const first = queue.acquire(options('first', true));
    const releaseFirst = await first.release;
    const later = queue.acquire(options('later'));
    const handoff = first.handoff!({
      payload: 'handoff',
      lane: 'responder',
      priority: 1,
      priorityClass: 'elevated',
      agingThresholdMs: 30_000,
      createBusyError: () => new Error('full'),
      createDisplacedError: () => new Error('displaced'),
    });

    releaseFirst();
    const releaseHandoff = await handoff.release;
    expect(starts).toEqual(['first', 'handoff']);
    releaseHandoff();
    const releaseLater = await later.release;
    expect(starts).toEqual(['first', 'handoff', 'later']);
    releaseLater();
  });

  it('keeps handoff reservations within global and per-owner caps without stranding another owner', async () => {
    let running = 0;
    const starts: string[] = [];
    const queue = new PriorityAdmissionQueue<string>({
      canRun: () => running < 1,
      claim: (entry) => {
        running += 1;
        starts.push(entry.payload);
        return () => { running -= 1; };
      },
    });
    const options = (payload: string, ownerKey: string, priority = 0, reserveForHandoff = false) => ({
      payload,
      ownerKey,
      lane: 'responder' as const,
      priority,
      priorityClass: (priority > 0 ? 'elevated' : 'default') as 'elevated' | 'default',
      queueLimit: 5,
      ownerQueueLimit: 4,
      agingThresholdMs: 30_000,
      reserveForHandoff,
      createBusyError: (reason: string) => new Error(reason),
      createDisplacedError: () => new Error('displaced'),
    });

    const first = queue.acquire(options('a-running', 'peer-a', 0, true));
    const releaseFirst = await first.release;
    const a2 = queue.acquire(options('a-2', 'peer-a'));
    const a3 = queue.acquire(options('a-3', 'peer-a'));
    const a4 = queue.acquire(options('a-4', 'peer-a'));
    expect(() => queue.acquire(options('a-5', 'peer-a'))).toThrow('owner_queue_full');
    const b = queue.acquire(options('b-elevated', 'peer-b', 10));
    const handoff = first.handoff!({
      payload: 'a-handoff',
      lane: 'responder',
      priority: 0,
      priorityClass: 'default',
      agingThresholdMs: 30_000,
      createBusyError: (reason) => new Error(reason),
      createDisplacedError: () => new Error('displaced'),
    });
    expect(queue.length).toBe(5);

    releaseFirst();
    const releaseB = await b.release;
    expect(starts).toEqual(['a-running', 'b-elevated']);
    releaseB();
    const releaseHandoff = await handoff.release;
    expect(starts).toEqual(['a-running', 'b-elevated', 'a-handoff']);
    releaseHandoff();
    for (const queued of [a2, a3, a4]) {
      const release = await queued.release;
      release();
    }
  });

  it('cleans a displaced entry once so its timeout cannot corrupt later admissions', async () => {
    let running = 0;
    const starts: string[] = [];
    const queue = new PriorityAdmissionQueue<string>({
      canRun: () => running < 1,
      claim: (entry) => {
        running += 1;
        starts.push(entry.payload);
        return () => { running -= 1; };
      },
    });
    const acquire = (payload: string, priority: number) => queue.acquire({
      payload,
      ownerKey: payload,
      lane: 'responder',
      priority,
      priorityClass: priority > 0 ? 'elevated' : 'deprioritized',
      queueLimit: 1,
      timeoutMs: payload === 'low' ? 10 : 100,
      agingThresholdMs: 30_000,
      createBusyError: () => new Error('full'),
      createDisplacedError: () => new Error('displaced'),
      createTimeoutError: () => new Error('timed out'),
    });

    const first = acquire('first', 0);
    const releaseFirst = await first.release;
    const low = acquire('low', -1);
    const high = acquire('high', 1);
    await expect(low.release).rejects.toThrow('displaced');
    await new Promise((resolve) => setTimeout(resolve, 20));

    releaseFirst();
    const releaseHigh = await high.release;
    releaseHigh();
    expect(starts).toEqual(['first', 'high']);
    expect(queue.length).toBe(0);
  });

  it('rolls back direct-start capacity when claim throws after claiming it', async () => {
    let running = 0;
    const starts: string[] = [];
    const queue = new PriorityAdmissionQueue<string>({
      canRun: () => running < 1,
      claim: (entry) => {
        running += 1;
        if (entry.payload === 'failing') { running -= 1; throw new Error('start failed after claim'); }
        starts.push(entry.payload);
        return () => { running -= 1; };
      },
    });

    expect(() => queue.acquire(queueOptions('failing', 0))).toThrow(
      'start failed after claim',
    );
    expect(running).toBe(0);

    const subsequent = queue.acquire(queueOptions('subsequent', 0));
    const releaseSubsequent = await subsequent.release;
    expect(subsequent.status).toBe('running');
    expect(starts).toEqual(['subsequent']);
    expect(running).toBe(1);
    releaseSubsequent();
    expect(running).toBe(0);
  });

  it('rolls back queued-start capacity and starts the next waiter in the same pump', async () => {
    let running = 0;
    const starts: string[] = [];
    const queue = new PriorityAdmissionQueue<string>({
      canRun: () => running < 1,
      claim: (entry) => {
        running += 1;
        if (entry.payload === 'failing') { running -= 1; throw new Error('queued start failed after claim'); }
        starts.push(entry.payload);
        return () => { running -= 1; };
      },
    });

    const blocker = queue.acquire(queueOptions('blocker', 0));
    const releaseBlocker = await blocker.release;
    const failing = queue.acquire(queueOptions('failing', 10));
    const failingResult = failing.release.catch((error: unknown) => error);
    const subsequent = queue.acquire(queueOptions('subsequent', 0));

    releaseBlocker();

    expect(await failingResult).toMatchObject({ message: 'queued start failed after claim' });
    const releaseSubsequent = await subsequent.release;
    expect(starts).toEqual(['blocker', 'subsequent']);
    expect(running).toBe(1);
    expect(queue.length).toBe(0);
    releaseSubsequent();
    expect(running).toBe(0);
  });

  it('reads whether an admission would be refused, and leaves the queue as it was', async () => {
    let running = 0;
    const queue = new PriorityAdmissionQueue<string>({
      canRun: () => running < 1,
      claim: () => {
        running += 1;
        return () => { running -= 1; };
      },
    });
    // Free capacity: it would start, whatever the queue bound.
    expect(queue.wouldRefuse(queueOptions('probe', 0, { queueLimit: 0 }))).toBe(false);
    const first = queue.acquire(queueOptions('first', 0, { queueLimit: 1 }));
    const releaseFirst = await first.release;
    // Busy with queue room: it would wait, which is not a refusal.
    expect(queue.wouldRefuse(queueOptions('probe', 0, { queueLimit: 1 }))).toBe(false);
    // Busy with no queue at all.
    expect(queue.wouldRefuse(queueOptions('probe', 0, { queueLimit: 0 }))).toBe(true);

    const queued = queue.acquire(queueOptions('queued', 0, { queueLimit: 1 }));
    const queuedOutcome = queued.release.then(() => 'started', (error: Error) => error.message);
    // Busy and the queue is full of equal-priority work: the read and the admission agree.
    expect(queue.wouldRefuse(queueOptions('probe', 0, { queueLimit: 1 }))).toBe(true);
    expect(() => queue.acquire(queueOptions('refused', 0, { queueLimit: 1 }))).toThrow('global_queue_full');
    // An owner's own bound refuses while the shared queue still has room.
    expect(queue.wouldRefuse(queueOptions('probe', 0, {
      ownerKey: 'queued', queueLimit: 8, ownerQueueLimit: 1,
    }))).toBe(true);
    expect(queue.wouldRefuse(queueOptions('probe', 0, {
      ownerKey: 'another-owner', queueLimit: 8, ownerQueueLimit: 1,
    }))).toBe(false);
    // The reads claimed nothing and queued nothing.
    expect(queue.length).toBe(1);
    expect(running).toBe(1);

    // A higher priority is not refused: it displaces the queued entry, as the read said.
    expect(queue.wouldRefuse(queueOptions('probe', 5, { queueLimit: 1 }))).toBe(false);
    const high = queue.acquire(queueOptions('high', 5, { queueLimit: 1 }));
    expect(high.status).toBe('queued');
    await expect(queuedOutcome).resolves.toBe('displaced');

    releaseFirst();
    const releaseHigh = await high.release;
    releaseHigh();
    expect(queue.wouldRefuse(queueOptions('probe', 0, { queueLimit: 0 }))).toBe(false);
  });

  it('projects priority admission through the generic pressure snapshot', async () => {
    let running = 0;
    let now = 1_000;
    const queue = new PriorityAdmissionQueue<string>({
      now: () => now,
      canRun: () => running < 1,
      claim: () => {
        running += 1;
        return () => { running -= 1; };
      },
      observability: {
        scheduler: 'test-sync',
        operation: (entry) => entry.payload,
        inflightLimit: () => 1,
        thresholds: { degradedQueueAgeMs: 5_000 },
      },
    });
    const options = (payload: string) => ({
      payload,
      lane: 'durable' as const,
      priority: 0,
      priorityClass: 'default' as const,
      queueLimit: 2,
      agingThresholdMs: 30_000,
      createBusyError: () => new Error('full'),
      createDisplacedError: () => new Error('displaced'),
    });

    const first = queue.acquire(options('first'));
    const releaseFirst = await first.release;
    const second = queue.acquire(options('second'));
    now += 6_000;

    expect(queue.getBackpressureSnapshot()).toMatchObject({
      scheduler: 'test-sync',
      state: 'degraded',
      totals: {
        queued: 1,
        queueLimit: 2,
        inflight: 1,
        inflightLimit: 1,
      },
      lanes: [{
        lane: 'durable',
        queuedOperations: [{
          operation: 'second',
          count: 1,
          oldestAgeMs: 6_000,
        }],
      }],
    });
    expect(queue.oldestAgeMs()).toBe(6_000);

    releaseFirst();
    const releaseSecond = await second.release;
    releaseSecond();
    expect(queue.getBackpressureSnapshot()).toMatchObject({
      state: 'healthy',
      totals: { queued: 0, inflight: 0 },
    });
  });

  it('reports every lane holding work as saturated the moment the shared queue fills', async () => {
    // The clock is frozen for the whole test and the queue is filled to exactly
    // its limit, never past it — so every age is 0 and nothing is ever
    // rejected. Queue depth is the only signal left that can move a lane off
    // `healthy`; without the freeze this would pass on `degradedQueueAgeMs` and
    // prove nothing about the depth branch.
    let running = 0;
    const now = 1_000;
    const queue = new PriorityAdmissionQueue<string>({
      now: () => now,
      canRun: () => running < 1,
      claim: () => {
        running += 1;
        return () => { running -= 1; };
      },
      observability: {
        scheduler: 'test-shared-pool',
        operation: (entry) => entry.payload,
        inflightLimit: () => 1,
      },
    });
    const options = (
      payload: string,
      lane: PriorityAdmissionAcquireOptions<string>['lane'],
    ): PriorityAdmissionAcquireOptions<string> => ({
      payload,
      lane,
      priority: 0,
      priorityClass: 'default',
      queueLimit: 2,
      agingThresholdMs: 30_000,
      createBusyError: () => new Error('full'),
      createDisplacedError: () => new Error('displaced'),
    });

    // One admitted, then both queue slots taken by DIFFERENT lanes. The spread
    // is the point: neither lane holds more than half the queue, so a lane
    // judged on its own depth reads 1/2 and stays `healthy` while the pool it
    // draws on is full and the next admission in either lane is rejected.
    const admitted = queue.acquire(options('running', 'swm_recovery'));
    const release = await admitted.release;
    const queuedDurable = queue.acquire(options('durable-wait', 'durable'));
    const queuedChangelog = queue.acquire(options('changelog-wait', 'changelog'));

    try {
      const snapshot = queue.getBackpressureSnapshot();
      expect(snapshot).toMatchObject({
        state: 'saturated',
        totals: { queued: 2, queueLimit: 2, inflight: 1, inflightLimit: 1 },
        lanes: [
          // `queued` attributes the work; `pressureQueued` is the depth the
          // state was judged against, so `pressureQueued / queueLimit` reads as
          // utilization without a consumer having to know the model.
          { lane: 'changelog', state: 'saturated', capacityModel: 'shared', queued: 1, pressureQueued: 2, queueLimit: 2 },
          { lane: 'durable', state: 'saturated', capacityModel: 'shared', queued: 1, pressureQueued: 2, queueLimit: 2 },
          // Admitted work, nothing waiting: a full queue is not evidence that
          // this lane is being held back, and it publishes no pressure depth
          // either — a `healthy` lane must not read as 100% utilized.
          {
            lane: 'swm_recovery',
            state: 'healthy',
            capacityModel: 'shared',
            queued: 0,
            pressureQueued: 0,
            inflight: 1,
          },
        ],
      });
      for (const lane of snapshot.lanes) {
        expect(lane).toMatchObject({
          oldestQueuedAgeMs: 0,
          oldestActiveAgeMs: 0,
          rejectedTotal: 0,
          lastRejectedAgeMs: null,
        });
      }
    } finally {
      // Serially: only one may run at a time, so waiting on both releases at
      // once would deadlock — the second cannot start until the first has been
      // released, and the first is not released until the wait returns.
      release();
      (await queuedDurable.release)();
      (await queuedChangelog.release)();
    }
  });

  it('declares the shared pool from registration, before any admission', async () => {
    // Every other snapshot in this file is taken post-acquire, so the model
    // declared in the constructor was pinned by nothing: deleting it left the
    // whole suite green while a freshly booted daemon advertised `partitioned`
    // on the field documented as authoritative — permanently so with
    // DKG_SYNC_GLOBAL_MAX_INFLIGHT=0, where no acquire ever runs.
    const queue = new PriorityAdmissionQueue<string>({
      canRun: () => true,
      claim: () => () => {},
      observability: {
        scheduler: 'test-pre-acquire',
        operation: (entry) => entry.payload,
      },
    });

    expect(queue.getBackpressureSnapshot()).toMatchObject({
      capacityModel: 'shared',
      // …and no ceiling is fabricated ahead of the first acquire, which is what
      // actually carries the limits.
      totals: { queueLimit: null, inflightLimit: null },
    });
  });

  it('keeps an explicitly disabled partitioned scheduler healthy while idle', () => {
    const queue = new PriorityAdmissionQueue<string>({
      canRun: () => false,
      claim: () => () => {},
      observability: {
        scheduler: 'test-disabled-partitioned',
        operation: (entry) => entry.payload,
        capacity: {
          capacityModel: 'partitioned',
          queueLimit: 0,
          inflightLimit: 0,
          lanes: {
            fast: { queueLimit: 0, inflightLimit: 0 },
            slow: { queueLimit: 0, inflightLimit: 0 },
          },
        },
      },
    });

    expect(queue.getBackpressureSnapshot()).toMatchObject({
      state: 'healthy',
      capacityModel: 'partitioned',
      totals: { queueLimit: 0, inflightLimit: 0, queued: 0, inflight: 0 },
    });
  });
});
