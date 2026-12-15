import { selectPriorityAdmissionTurn } from '../src/sync/priority-admission-fairness.js';
import { describe, expect, it } from 'vitest';
import { getMetrics } from '@origintrail-official/dkg-core';
import { PriorityAdmissionQueue } from '../src/sync/priority-admission-queue.js';
import { queueOptions, priorityAdmissionHarness } from './_helpers/priority-admission.js';

describe('priority admission fairness', () => {
  it('uses raw numeric priority and pays one aged-service debt after an overtake', async () => {
    const { state, queue } = priorityAdmissionHarness();
    const { starts } = state;

    const low = queue.acquire(queueOptions('low-1000', 1_000, {
      priorityClass: 'elevated',
    }));
    const high = queue.acquire(queueOptions('high-2000', 2_000, {
      priorityClass: 'deprioritized',
    }));
    state.now = 20;
    state.enabled = true;
    queue.pump();

    const releaseHigh = await high.release;
    expect(starts).toEqual(['high-2000']);
    releaseHigh();
    const releaseLow = await low.release;
    expect(starts).toEqual(['high-2000', 'low-1000']);
    releaseLow();
  });

  it('does not let a newly arriving higher maximum rearm an existing debt', async () => {
    const { state, queue } = priorityAdmissionHarness();
    const { starts } = state;

    const low = queue.acquire(queueOptions('aged-1000', 1_000));
    const firstHigh = queue.acquire(queueOptions('high-2000', 2_000));
    state.now = 20;
    state.enabled = true;
    queue.pump();
    const releaseFirstHigh = await firstHigh.release;
    const laterMaximum = queue.acquire(queueOptions('later-3000', 3_000));

    releaseFirstHigh();
    const releaseLow = await low.release;
    expect(starts).toEqual(['high-2000', 'aged-1000']);
    releaseLow();
    const releaseLaterMaximum = await laterMaximum.release;
    expect(starts).toEqual(['high-2000', 'aged-1000', 'later-3000']);
    releaseLaterMaximum();
  });

  it('keeps debt while its aged recipient is temporarily not runnable', async () => {
    let now = 0;
    let running = 0;
    let enabled = false;
    let lowBlocked = true;
    const starts: string[] = [];
    const queue = new PriorityAdmissionQueue<string>({
      now: () => now,
      canRun: (entry) => (
        enabled
        && running < 1
        && (entry.payload !== 'aged-low' || !lowBlocked)
      ),
      claim: (entry) => {
        running += 1;
        starts.push(entry.payload);
        return () => { running -= 1; };
      },
    });

    const low = queue.acquire(queueOptions('aged-low', 1_000));
    const firstHigh = queue.acquire(queueOptions('high-1', 2_000));
    now = 20;
    enabled = true;
    queue.pump();
    const releaseFirstHigh = await firstHigh.release;
    const secondHigh = queue.acquire(queueOptions('high-2', 2_000));

    releaseFirstHigh();
    const releaseSecondHigh = await secondHigh.release;
    expect(starts).toEqual(['high-1', 'high-2']);
    releaseSecondHigh();
    lowBlocked = false;
    queue.pump();
    const releaseLow = await low.release;
    expect(starts).toEqual(['high-1', 'high-2', 'aged-low']);
    releaseLow();
  });

  it('fills two free slots with one high overtake and the owed aged turn', async () => {
    let now = 0;
    let running = 0;
    let enabled = false;
    const starts: string[] = [];
    const queue = new PriorityAdmissionQueue<string>({
      now: () => now,
      canRun: () => enabled && running < 2,
      claim: (entry) => {
        running += 1;
        starts.push(entry.payload);
        return () => { running -= 1; };
      },
    });

    const low1 = queue.acquire(queueOptions('low-1', 1_000));
    const low2 = queue.acquire(queueOptions('low-2', 1_000));
    const high = queue.acquire(queueOptions('high', 2_000));
    now = 20;
    enabled = true;
    queue.pump();

    const releaseHigh = await high.release;
    const releaseLow1 = await low1.release;
    expect(running).toBe(2);
    expect(starts).toEqual(['high', 'low-1']);
    releaseHigh();
    const releaseLow2 = await low2.release;
    expect(starts).toEqual(['high', 'low-1', 'low-2']);
    releaseLow1();
    releaseLow2();
  });

  it('protects one oldest aged lower-priority entry from a displacement flood', async () => {
    let now = 0;
    let running = 0;
    const starts: string[] = [];
    const queue = new PriorityAdmissionQueue<string>({
      now: () => now,
      canRun: () => running < 1,
      claim: (entry) => {
        running += 1;
        starts.push(entry.payload);
        return () => { running -= 1; };
      },
    });
    const atCapacity = { queueLimit: 4 };

    const blocker = queue.acquire(queueOptions('blocker', 0, atCapacity));
    const releaseBlocker = await blocker.release;
    const oldest = queue.acquire(queueOptions('oldest-aged', 0, atCapacity));
    const replaceable = queue.acquire(queueOptions('replaceable-aged', 0, atCapacity));
    const medium = queue.acquire(queueOptions('medium', 5, atCapacity));
    const upper = queue.acquire(queueOptions('upper', 6, atCapacity));
    const displaced = replaceable.release.catch((error: unknown) => error);
    now = 20;
    const high = queue.acquire(queueOptions('high', 10, atCapacity));

    expect(await displaced).toMatchObject({ message: 'displaced' });
    expect(queue.entries().map((entry) => entry.payload)).toContain('oldest-aged');
    expect(queue.entries().map((entry) => entry.payload)).not.toContain('replaceable-aged');

    releaseBlocker();
    const releaseHigh = await high.release;
    releaseHigh();
    const releaseOldest = await oldest.release;
    releaseOldest();
    const releaseUpper = await upper.release;
    releaseUpper();
    const releaseMedium = await medium.release;
    releaseMedium();
    expect(starts).toEqual(['blocker', 'high', 'oldest-aged', 'upper', 'medium']);
  });

  it('protects the sole aged entry when the queue limit is one', async () => {
    let now = 0;
    let running = 0;
    const starts: string[] = [];
    const queue = new PriorityAdmissionQueue<string>({
      now: () => now,
      canRun: () => running < 1,
      claim: (entry) => {
        running += 1;
        starts.push(entry.payload);
        return () => { running -= 1; };
      },
    });
    const oneSlot = { queueLimit: 1 };

    const blocker = queue.acquire(queueOptions('blocker', 0, oneSlot));
    const releaseBlocker = await blocker.release;
    const aged = queue.acquire(queueOptions('aged', 0, oneSlot));
    now = 20;

    expect(() => queue.acquire(queueOptions('high', 10, oneSlot))).toThrow('global_queue_full');
    expect(queue.entries().map((entry) => entry.payload)).toEqual(['aged']);

    releaseBlocker();
    const releaseAged = await aged.release;
    releaseAged();
    expect(starts).toEqual(['blocker', 'aged']);
  });

  it('clears debt when its last aged recipient is cancelled', async () => {
    let now = 0;
    let running = 0;
    let enabled = false;
    const starts: string[] = [];
    const controller = new AbortController();
    const queue = new PriorityAdmissionQueue<string>({
      now: () => now,
      canRun: () => enabled && running < 1,
      claim: (entry) => {
        running += 1;
        starts.push(entry.payload);
        return () => { running -= 1; };
      },
    });

    const cancelled = queue.acquire(queueOptions('cancelled-low', 1_000, {
      signal: controller.signal,
    }));
    const firstHigh = queue.acquire(queueOptions('first-high', 2_000));
    now = 20;
    enabled = true;
    queue.pump();
    const releaseFirstHigh = await firstHigh.release;
    controller.abort(new Error('cancelled'));
    await expect(cancelled.release).rejects.toThrow('cancelled');

    const nextLow = queue.acquire(queueOptions('next-low', 1_000));
    const nextHigh = queue.acquire(queueOptions('next-high', 2_000));
    now = 40;
    releaseFirstHigh();
    const releaseNextHigh = await nextHigh.release;
    expect(starts).toEqual(['first-high', 'next-high']);
    releaseNextHigh();
    const releaseNextLow = await nextLow.release;
    releaseNextLow();
  });

  it('clears debt when its last aged recipient times out', async () => {
    let now = 0;
    let running = 0;
    let enabled = false;
    const starts: string[] = [];
    const queue = new PriorityAdmissionQueue<string>({
      now: () => now,
      canRun: () => enabled && running < 1,
      claim: (entry) => {
        running += 1;
        starts.push(entry.payload);
        return () => { running -= 1; };
      },
    });

    const timedOut = queue.acquire(queueOptions('timed-out-low', 1_000, {
      timeoutMs: 5,
      createTimeoutError: () => new Error('timed out'),
    }));
    const timeoutResult = timedOut.release.catch((error: unknown) => error);
    const firstHigh = queue.acquire(queueOptions('first-high', 2_000));
    now = 20;
    enabled = true;
    queue.pump();
    const releaseFirstHigh = await firstHigh.release;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await timeoutResult).toMatchObject({ message: 'timed out' });

    const nextLow = queue.acquire(queueOptions('next-low', 1_000));
    const nextHigh = queue.acquire(queueOptions('next-high', 2_000));
    now = 40;
    releaseFirstHigh();
    const releaseNextHigh = await nextHigh.release;
    expect(starts).toEqual(['first-high', 'next-high']);
    releaseNextHigh();
    const releaseNextLow = await nextLow.release;
    releaseNextLow();
  });

  it('records a queued timeout as a rejected scheduler decision', async () => {
    let running = 0;
    const decisionCounter = getMetrics().syncSchedulerDecisionsTotal as unknown as {
      add(value: number, attributes: Record<string, unknown>): void;
    };
    const originalAdd = decisionCounter.add;
    const decisions: Array<Record<string, unknown>> = [];
    decisionCounter.add = (_value, attributes) => { decisions.push(attributes); };
    try {
      const queue = new PriorityAdmissionQueue<string>({
        canRun: () => running < 1,
        claim: () => {
          running += 1;
          return () => { running -= 1; };
        },
      });
      const active = queue.acquire(queueOptions('active', 0));
      const releaseActive = await active.release;
      const timedOut = queue.acquire(queueOptions('timed-out', 0, {
        timeoutMs: 5,
        createTimeoutError: () => new Error('timed out'),
      }));

      await expect(timedOut.release).rejects.toThrow('timed out');
      expect(decisions).toContainEqual({
        lane: 'durable', priority_class: 'default', outcome: 'rejected',
      });
      releaseActive();
    } finally {
      decisionCounter.add = originalAdd;
    }
  });

  it('preserves debt across a running-to-queued responder handoff', async () => {
    let now = 0;
    let running = 0;
    const starts: string[] = [];
    const queue = new PriorityAdmissionQueue<string>({
      now: () => now,
      canRun: () => running < 1,
      claim: (entry) => {
        running += 1;
        starts.push(entry.payload);
        return () => { running -= 1; };
      },
    });

    const first = queue.acquire(queueOptions('first-stage', 0, {
      ownerKey: 'peer-a',
      queueLimit: 4,
      ownerQueueLimit: 4,
      reserveForHandoff: true,
    }));
    const releaseFirst = await first.release;
    const low = queue.acquire(queueOptions('aged-low', 1_000, {
      ownerKey: 'peer-b',
      queueLimit: 4,
      ownerQueueLimit: 4,
    }));
    now = 20;
    const high = queue.acquire(queueOptions('high-2000', 2_000, {
      ownerKey: 'peer-c',
      queueLimit: 4,
      ownerQueueLimit: 4,
    }));
    const handoff = first.handoff!({
      payload: 'handoff-3000',
      lane: 'responder',
      priority: 3_000,
      priorityClass: 'deprioritized',
      agingThresholdMs: 10,
      createBusyError: (reason) => new Error(reason),
      createDisplacedError: () => new Error('displaced'),
    });

    releaseFirst();
    const releaseHandoff = await handoff.release;
    releaseHandoff();
    const releaseLow = await low.release;
    expect(starts).toEqual(['first-stage', 'handoff-3000', 'aged-low']);
    releaseLow();
    const releaseHigh = await high.release;
    releaseHigh();
  });

  it('creates fairness debt only after claim succeeds', async () => {
    let now = 0;
    let running = 0;
    let enabled = false;
    const starts: string[] = [];
    const queue = new PriorityAdmissionQueue<string>({
      now: () => now,
      canRun: () => enabled && running < 1,
      claim: (entry) => {
        if (entry.payload === 'failing-3000') throw new Error('start failed');
        running += 1;
        starts.push(entry.payload);
        return () => { running -= 1; };
      },
    });

    const low = queue.acquire(queueOptions('aged-1000', 1_000));
    const medium = queue.acquire(queueOptions('medium-2000', 2_000));
    const failing = queue.acquire(queueOptions('failing-3000', 3_000));
    const failed = failing.release.catch((error: unknown) => error);
    now = 20;
    enabled = true;
    queue.pump();

    expect(await failed).toMatchObject({ message: 'start failed' });
    const releaseMedium = await medium.release;
    expect(starts).toEqual(['medium-2000']);
    releaseMedium();
    const releaseLow = await low.release;
    releaseLow();
  });

  it('uses genuinely free capacity when older work is blocked by its own lower limit', async () => {
    type MixedPolicyPayload = { name: string; inflightLimit: number };
    let now = 0;
    let running = 0;
    const starts: string[] = [];
    const queue = new PriorityAdmissionQueue<MixedPolicyPayload>({
      now: () => now,
      canRun: (entry) => running < entry.payload.inflightLimit,
      claim: (entry) => {
        running += 1;
        starts.push(entry.payload.name);
        return () => { running -= 1; };
      },
    });
    const options = (name: string, inflightLimit: number, priority: number) => ({
      payload: { name, inflightLimit },
      ownerKey: name,
      lane: 'durable' as const,
      priority,
      priorityClass: priority > 0 ? 'elevated' as const : 'default' as const,
      queueLimit: 1,
      agingThresholdMs: 10,
      createBusyError: (reason: string) => new Error(reason),
      createDisplacedError: () => new Error('displaced'),
    });

    const blocker = queue.acquire(options('limit-one-blocker', 1, 0));
    const releaseBlocker = await blocker.release;
    const aged = queue.acquire(options('aged-limit-one', 1, 0));
    now = 20;

    const higherCapacity = queue.acquire(options('limit-two-foreground', 2, 1));
    expect(higherCapacity.status).toBe('running');
    const releaseHigherCapacity = await higherCapacity.release;
    expect(starts).toEqual(['limit-one-blocker', 'limit-two-foreground']);
    expect(aged.status).toBe('queued');

    releaseHigherCapacity();
    releaseBlocker();
    const releaseAged = await aged.release;
    expect(starts).toEqual([
      'limit-one-blocker',
      'limit-two-foreground',
      'aged-limit-one',
    ]);
    releaseAged();
  });
});

describe('pure priority admission transitions', () => {
  const candidate = (index: number, priority: number, enqueuedAt = 0, runnable = true) =>
    ({ index, sequence: index, priority, enqueuedAt, agingThresholdMs: 10, runnable });

  it('uses raw priority and original FIFO sequence before a debt exists', () => {
    expect(selectPriorityAdmissionTurn([candidate(2, 5), candidate(0, -1), candidate(1, 5)], false, 9))
      .toEqual({ debt: false, selected: { index: 1, aged: false, afterStart: false } });
  });

  it('allows one higher-priority overtake and then pays the oldest runnable aged waiter', () => {
    const entries = [candidate(0, 1), candidate(1, 2), candidate(2, 3, 20)];
    const first = selectPriorityAdmissionTurn(entries, false, 20);
    expect(first).toEqual({ debt: false, selected: { index: 2, aged: false, afterStart: true } });
    const next = selectPriorityAdmissionTurn([...entries.slice(0, 2), candidate(3, 999, 20)], first.selected!.afterStart, 20);
    expect(next).toEqual({ debt: true, selected: { index: 0, aged: true, afterStart: false } });
  });

  it('keeps debt for a blocked aged waiter while using free capacity', () => {
    const entries = [candidate(0, 1, 0, false), candidate(1, 2, 20)];
    expect(selectPriorityAdmissionTurn(entries, false, 20).selected?.afterStart).toBe(true);
    expect(selectPriorityAdmissionTurn(entries, true, 20))
      .toEqual({ debt: true, selected: { index: 1, aged: false, afterStart: true } });
  });

  it('drops debt when cancellation, expiry or displacement removes the last aged waiter', () => {
    expect(selectPriorityAdmissionTurn([candidate(1, 2, 20)], true, 20))
      .toEqual({ debt: false, selected: { index: 1, aged: false, afterStart: false } });
    expect(selectPriorityAdmissionTurn([], true, 20)).toEqual({ debt: false });
  });

  it('does not forget an aged debt when no candidate can currently run', () => {
    expect(selectPriorityAdmissionTurn([candidate(0, 1, 0, false)], true, 20)).toEqual({ debt: true });
  });

  it('ages at the threshold and leaves its input untouched', () => {
    const entries = Object.freeze([Object.freeze(candidate(0, 1)), Object.freeze(candidate(1, 2, 10))]);
    expect(selectPriorityAdmissionTurn(entries, false, 9).selected?.afterStart).toBe(false);
    expect(selectPriorityAdmissionTurn(entries, false, 10).selected?.afterStart).toBe(true);
    expect(entries.map(entry => entry.index)).toEqual([0, 1]);
  });
});
