// SPDX-License-Identifier: Apache-2.0

/**
 * The ONE background loop's scheduling.
 *
 * This file exists because the runner had no tests at all, and its defaults are
 * not neutral: `backfillEveryTicks` decides how often a commit lands between
 * two head passes, which is what turned a latent tail defect and a latent
 * two-pass-rule defect into permanent ones. The timer is injected, so nothing
 * here waits on real time.
 */

import { describe, expect, it, vi } from 'vitest';

import { ChainIndexRunner } from '../src/chain-index/chain-index-runner.js';
import { activeRpcRequestContext } from '../src/rpc-request-transport.js';
import type { ChainIndexTick, ChainIndexTickResult } from '../src/chain-index/chain-index-tick.js';

const ADVANCED: ChainIndexTickResult = Object.freeze({
  outcome: 'advanced',
  pendingWork: false,
  logRequests: 1,
  blockRequests: 2,
});

/** A pass that advanced the head AND stored something. */
const PRODUCTIVE: ChainIndexTickResult = Object.freeze({
  outcome: 'advanced',
  fetchedRows: 1,
  pendingWork: false,
  logRequests: 1,
  blockRequests: 2,
});

/** An empty bounded page that left more of its lane to walk. */
const PENDING: ChainIndexTickResult = Object.freeze({
  outcome: 'advanced',
  fetchedRows: 0,
  pendingWork: true,
  logRequests: 1,
  blockRequests: 2,
});

interface RigOptions {
  readonly backfillEveryTicks?: number;
  readonly onError?: (error: unknown) => void;
  /** Throw from every `runOnce`, to drive the backoff. */
  readonly failing?: boolean;
  /** Zero-based `runOnce` calls that throw after consuming their duration. */
  readonly failAtPasses?: readonly number[];
  /** The readers' freshness contract; omitted keeps the flat period. */
  readonly idleHeadAgeBudgetMs?: number;
  /** Consumed in order by successive `runOnce` calls; then {@link ADVANCED}. */
  readonly results?: readonly ChainIndexTickResult[];
  /** What `backfillOnce` returns; defaults to {@link ADVANCED}. */
  readonly backfillResult?: ChainIndexTickResult;
  /** Monotonic milliseconds consumed by successive `runOnce` calls. */
  readonly runOnceDurationsMs?: readonly number[];
  /** Monotonic milliseconds consumed by every `backfillOnce` call. */
  readonly backfillDurationMs?: number;
  /** Overrides the 1,000 ms default period. */
  readonly intervalMs?: number;
  /** Lets the runner tell a pass that was cut short from one at the head. */
  readonly reorgHoldbackBlocks?: number;
}

interface Rig {
  readonly runner: ChainIndexRunner;
  /** `tick` / `backfill`, in the order the runner asked for them. */
  readonly calls: string[];
  /** The RPC class each of those calls ran in. */
  readonly requestClasses: string[];
  /** Every delay the runner scheduled, in order. */
  readonly delays: number[];
  /** Run the timer the runner is waiting on and let the pass settle. */
  fire(): Promise<void>;
}

function rig(options: RigOptions = {}): Rig {
  const calls: string[] = [];
  const requestClasses: string[] = [];
  const delays: number[] = [];
  let pending: (() => void) | undefined;
  let pendingDelayMs = 0;
  let nowMs = 0;

  let passes = 0;
  const tick = {
    runOnce: async () => {
      calls.push('tick');
      requestClasses.push(activeRpcRequestContext().requestClass);
      const pass = passes;
      passes += 1;
      nowMs += options.runOnceDurationsMs?.[pass] ?? 0;
      if (options.failing === true || options.failAtPasses?.includes(pass) === true) {
        throw new Error('endpoint down');
      }
      const scripted = options.results?.[pass];
      return scripted ?? ADVANCED;
    },
    backfillOnce: async () => {
      calls.push('backfill');
      requestClasses.push(activeRpcRequestContext().requestClass);
      nowMs += options.backfillDurationMs ?? 0;
      return options.backfillResult ?? ADVANCED;
    },
  } as unknown as ChainIndexTick;

  const runner = new ChainIndexRunner(tick, {
    intervalMs: options.intervalMs ?? 1_000,
    ...(options.backfillEveryTicks === undefined
      ? {}
      : { backfillEveryTicks: options.backfillEveryTicks }),
    ...(options.idleHeadAgeBudgetMs === undefined
      ? {}
      : { idleHeadAgeBudgetMs: options.idleHeadAgeBudgetMs }),
    ...(options.reorgHoldbackBlocks === undefined
      ? {}
      : { reorgHoldbackBlocks: options.reorgHoldbackBlocks }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
    now: () => nowMs,
    setTimer: (fn, ms) => {
      delays.push(ms);
      pending = fn;
      pendingDelayMs = ms;
      return 0 as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => { pending = undefined; },
  });

  return {
    runner,
    calls,
    requestClasses,
    delays,
    fire: async () => {
      const fn = pending;
      pending = undefined;
      nowMs += pendingDelayMs;
      pendingDelayMs = 0;
      fn?.();
      // Drain the pass and its `finally` reschedule. Four is comfortably more
      // than the chain of awaits one pass goes through.
      for (let drain = 0; drain < 6; drain += 1) await Promise.resolve();
    },
  };
}

describe('ChainIndexRunner', () => {
  it('runs the first pass immediately and then every interval', async () => {
    const harness = rig();
    harness.runner.start();
    expect(harness.delays[0]).toBe(0);

    await harness.fire();

    expect(harness.calls).toEqual(['tick']);
    expect(harness.delays[1]).toBe(1_000);
    await harness.runner.stop();
  });

  it('does not page history after every single tick', async () => {
    // A page per tick made the steady-state cost two `eth_getLogs` per pass for
    // the whole life of the backfill, and put a commit between every pair of
    // head passes — which is where the S4 two-pass rule goes to die.
    const harness = rig();
    harness.runner.start();

    for (let pass = 0; pass < 5; pass += 1) await harness.fire();

    expect(harness.calls.filter((call) => call === 'tick')).toHaveLength(5);
    expect(harness.calls.filter((call) => call === 'backfill')).toHaveLength(0);
    await harness.runner.stop();
  });

  it('pages history once the configured number of ticks has passed', async () => {
    const harness = rig({ backfillEveryTicks: 3 });
    harness.runner.start();

    for (let pass = 0; pass < 3; pass += 1) await harness.fire();

    expect(harness.calls).toEqual(['tick', 'tick', 'tick', 'backfill']);
    await harness.runner.stop();
  });

  it('ignores a nonsensical backfill interval rather than paging every pass', async () => {
    const harness = rig({ backfillEveryTicks: 0 });
    harness.runner.start();

    for (let pass = 0; pass < 3; pass += 1) await harness.fire();

    expect(harness.calls.filter((call) => call === 'backfill')).toHaveLength(0);
    await harness.runner.stop();
  });

  it('backs off exponentially while passes keep failing', async () => {
    // A cold edge that cannot reach an endpoint must not re-request every T
    // forever.
    const onError = vi.fn();
    const harness = rig({ failing: true, onError });
    harness.runner.start();

    await harness.fire();
    await harness.fire();
    await harness.fire();

    expect(onError).toHaveBeenCalledTimes(3);
    expect(harness.delays).toEqual([0, 1_000, 2_000, 4_000]);
    await harness.runner.stop();
  });

  it('never pages history on a pass that failed', async () => {
    const harness = rig({ failing: true, onError: () => undefined, backfillEveryTicks: 1 });
    harness.runner.start();

    for (let pass = 0; pass < 3; pass += 1) await harness.fire();

    expect(harness.calls.filter((call) => call === 'backfill')).toHaveLength(0);
    await harness.runner.stop();
  });

  describe('idle backoff', () => {
    it('keeps the flat period when no freshness budget is stated', async () => {
      // A caller that cannot say what its readers accept must not be opted
      // into a staler head on its behalf.
      const harness = rig();
      harness.runner.start();

      for (let pass = 0; pass < 5; pass += 1) await harness.fire();

      expect(harness.delays).toEqual([0, 1_000, 1_000, 1_000, 1_000, 1_000]);
      await harness.runner.stop();
    });

    it('widens the period only after consecutive quiet passes', async () => {
      // 9,000 ms of budget, one third reserved, 1,000 ms period => 6x.
      const harness = rig({ idleHeadAgeBudgetMs: 9_000 });
      harness.runner.start();

      for (let pass = 0; pass < 4; pass += 1) await harness.fire();

      // One empty pass between two blocks is normal; three is a quiet scope.
      expect(harness.delays).toEqual([0, 1_000, 1_000, 6_000, 6_000]);
      await harness.runner.stop();
    });

    it('returns to the full period on the first pass that stores a row', async () => {
      const harness = rig({
        idleHeadAgeBudgetMs: 9_000,
        results: [ADVANCED, ADVANCED, ADVANCED, PRODUCTIVE],
      });
      harness.runner.start();

      for (let pass = 0; pass < 4; pass += 1) await harness.fire();

      // Widened on the third quiet pass, then straight back to T — not one
      // widened period later.
      expect(harness.delays).toEqual([0, 1_000, 1_000, 6_000, 1_000]);
      await harness.runner.stop();
    });

    it('never widens the period past the readers\' freshness budget', async () => {
      // THE invariant. A head older than the budget is REFUSED, and the reader
      // falls back to the live chain read this loop exists to replace — so
      // over-widening raises physical demand instead of lowering it.
      for (const [intervalMs, budgetMs] of [
        [1_000, 9_000], [1_000, 18_000], [6_000, 18_000], [2_500, 15_000],
      ] as const) {
        const harness = rig({ intervalMs, idleHeadAgeBudgetMs: budgetMs });
        harness.runner.start();
        for (let pass = 0; pass < 6; pass += 1) await harness.fire();

        // Pin the headroom itself, not merely `delay <= budget`: spending the
        // whole budget leaves nothing for either adjacent pass and makes the
        // readers reject before the replacement head commits.
        const spendableMs = Math.floor((2 * budgetMs) / 3);
        expect(Math.max(...harness.delays)).toBeLessThanOrEqual(spendableMs);
        await harness.runner.stop();
      }
    });

    it('reserves a recent duration high-water, then recovers after three fast passes', async () => {
      // Default production shape: T=6s, budget=18s. Three 1s passes establish
      // a 1s high-water mark. The next pass then grows to 7s: high-water + T.
      // The widened delay must keep the still-visible prior head at exactly
      // 1+10+7=18s, rather than the old 1+11+7=19s stale-head window. The 7s
      // pass remains reserved until three subsequent 1s successes displace it,
      // after which a stable fast scope can widen again.
      const harness = rig({
        intervalMs: 6_000,
        idleHeadAgeBudgetMs: 18_000,
        runOnceDurationsMs: [1_000, 1_000, 1_000, 7_000, 1_000, 1_000, 1_000],
      });
      harness.runner.start();

      for (let pass = 0; pass < 7; pass += 1) await harness.fire();

      expect(harness.delays).toEqual([
        0, 6_000, 6_000, 10_000, 6_000, 6_000, 6_000, 10_000,
      ]);
      expect(1_000 + harness.delays[3]! + 7_000).toBe(18_000);
      await harness.runner.stop();
    });

    it('adds no idle delay when a successful pass already spent its allowance', async () => {
      // A 13s pass plus its recent-duration reserve leaves less than the ordinary
      // T=6s schedule. Idle backoff must never make this case worse.
      const harness = rig({
        intervalMs: 6_000,
        idleHeadAgeBudgetMs: 18_000,
        runOnceDurationsMs: [13_000, 13_000, 13_000],
      });
      harness.runner.start();

      for (let pass = 0; pass < 3; pass += 1) await harness.fire();

      expect(harness.delays).toEqual([0, 6_000, 6_000, 6_000]);
      await harness.runner.stop();
    });

    it('does not widen at all when one period already spends the budget', async () => {
      // 6,000 ms of budget leaves less than one 5,000 ms period after holding
      // the next-pass reserve: the only honest multiplier is 1.
      const harness = rig({ intervalMs: 5_000, idleHeadAgeBudgetMs: 6_000 });
      harness.runner.start();

      for (let pass = 0; pass < 4; pass += 1) await harness.fire();

      expect(harness.delays).toEqual([0, 5_000, 5_000, 5_000, 5_000]);
      await harness.runner.stop();
    });

    it('treats a contended or troubled scope as busy, never as quiet', async () => {
      // `cas-lost` and `endpoint-lagging` describe a scope that has not
      // converged. Slowing down while it is trying to converge is the one
      // thing the backoff must not do.
      for (const outcome of ['cas-lost', 'endpoint-lagging', 'fork-suspected', 'tombstoned'] as const) {
        const stalled: ChainIndexTickResult = {
          outcome, pendingWork: false, logRequests: 1, blockRequests: 1,
        };
        const harness = rig({
          idleHeadAgeBudgetMs: 9_000,
          results: [stalled, stalled, stalled, stalled, stalled],
        });
        harness.runner.start();

        for (let pass = 0; pass < 5; pass += 1) await harness.fire();

        expect(harness.delays).toEqual([0, 1_000, 1_000, 1_000, 1_000, 1_000]);
        await harness.runner.stop();
      }
    });

    it('counts an unmoved head as quiet as well as an empty advance', async () => {
      const unmoved: ChainIndexTickResult = {
        outcome: 'idle', pendingWork: false, logRequests: 1, blockRequests: 1,
      };
      const harness = rig({
        idleHeadAgeBudgetMs: 9_000,
        results: [unmoved, unmoved, unmoved],
      });
      harness.runner.start();

      for (let pass = 0; pass < 3; pass += 1) await harness.fire();

      expect(harness.delays).toEqual([0, 1_000, 1_000, 6_000]);
      await harness.runner.stop();
    });

    it('holds the full period while a backfill is still producing history', async () => {
      // Head passes can look quiet for a scope that has not caught up at all.
      const harness = rig({
        idleHeadAgeBudgetMs: 9_000,
        backfillEveryTicks: 1,
        backfillResult: PRODUCTIVE,
      });
      harness.runner.start();

      for (let pass = 0; pass < 4; pass += 1) await harness.fire();

      expect(harness.delays).toEqual([0, 1_000, 1_000, 1_000, 1_000]);
      await harness.runner.stop();
    });

    it('holds the full period for empty bounded work that has not converged', async () => {
      // An empty forward or backfill page still moved a coverage cursor. It is
      // progress, not evidence that the scope has nothing left to learn.
      const harness = rig({
        idleHeadAgeBudgetMs: 9_000,
        backfillEveryTicks: 1,
        backfillResult: PENDING,
      });
      harness.runner.start();

      for (let pass = 0; pass < 4; pass += 1) await harness.fire();

      expect(harness.delays).toEqual([0, 1_000, 1_000, 1_000, 1_000]);
      await harness.runner.stop();
    });

    it('resets quiet history when an empty forward page has more work', async () => {
      const harness = rig({
        idleHeadAgeBudgetMs: 9_000,
        results: [ADVANCED, ADVANCED, PENDING, ADVANCED, ADVANCED, ADVANCED],
      });
      harness.runner.start();

      for (let pass = 0; pass < 6; pass += 1) await harness.fire();

      expect(harness.delays).toEqual([0, 1_000, 1_000, 1_000, 1_000, 1_000, 6_000]);
      await harness.runner.stop();
    });

    it('lets a failing scope keep the wider backoff of the two', async () => {
      // A pass that threw learned nothing, which is not a chain with nothing
      // to learn: failure owns the period, and the two must not compound.
      const harness = rig({
        failing: true,
        onError: () => undefined,
        idleHeadAgeBudgetMs: 9_000,
      });
      harness.runner.start();

      for (let pass = 0; pass < 4; pass += 1) await harness.fire();

      expect(harness.delays).toEqual([0, 1_000, 2_000, 4_000, 8_000]);
      await harness.runner.stop();
    });

    it('resets quiet history when a pass throws', async () => {
      const onError = vi.fn();
      const harness = rig({
        idleHeadAgeBudgetMs: 9_000,
        failAtPasses: [3],
        onError,
      });
      harness.runner.start();

      // The third quiet pass widens. The fourth pass throws; its failure delay
      // owns that period and the next successful quiet pass starts from zero.
      for (let pass = 0; pass < 5; pass += 1) await harness.fire();

      expect(harness.delays).toEqual([0, 1_000, 1_000, 6_000, 1_000, 1_000]);
      expect(onError).toHaveBeenCalledTimes(1);
      await harness.runner.stop();
    });

    it('recovers idle backoff after a long failing pass', async () => {
      const onError = vi.fn();
      const harness = rig({
        intervalMs: 6_000,
        idleHeadAgeBudgetMs: 18_000,
        failAtPasses: [0],
        runOnceDurationsMs: [30_000, 1_000, 1_000, 1_000],
        onError,
      });
      harness.runner.start();

      for (let pass = 0; pass < 4; pass += 1) await harness.fire();

      // The 30s failure owns one ordinary failure period. After three fresh,
      // fast successes the scope is quiet again and may widen normally.
      expect(harness.delays).toEqual([0, 6_000, 6_000, 6_000, 10_000]);
      expect(onError).toHaveBeenCalledTimes(1);
      await harness.runner.stop();
    });

    it('starts a new duration evidence window after stop and restart', async () => {
      const harness = rig({
        intervalMs: 6_000,
        idleHeadAgeBudgetMs: 18_000,
        runOnceDurationsMs: [7_000, 1_000, 1_000, 1_000],
      });
      harness.runner.start();
      await harness.fire();
      await harness.runner.stop();

      harness.runner.start();
      for (let pass = 0; pass < 3; pass += 1) await harness.fire();

      expect(harness.delays).toEqual([0, 6_000, 0, 6_000, 6_000, 10_000]);
      await harness.runner.stop();
    });
  });

  describe('a node that is behind the chain', () => {
    const HOLDBACK = 50;
    /** A pass that settled the chain up to `settled` below a head at `head`. */
    const pass = (settled: number, head = 50_000, outcome: ChainIndexTickResult['outcome'] = 'advanced') => ({
      ...PENDING,
      outcome,
      settledBlockNumber: settled,
      head: { number: head, hash: '0x', timestampSeconds: 0 },
    }) as ChainIndexTickResult;
    const AT_HEAD = pass(50_000 - HOLDBACK);

    async function run(passes: number, options: RigOptions): Promise<Rig> {
      const harness = rig({ reorgHoldbackBlocks: HOLDBACK, ...options });
      harness.runner.start();
      for (let fired = 0; fired < passes; fired += 1) await harness.fire();
      await harness.runner.stop();
      return harness;
    }

    it('reads on at once while every pass comes closer, then keeps its period again', async () => {
      const { delays, requestClasses } = await run(6, {
        results: [pass(9_000), pass(18_000), pass(27_000), pass(36_000), AT_HEAD, AT_HEAD],
      });

      // The second pass is the first that can tell it came closer.
      expect(delays).toEqual([0, 1_000, 0, 0, 0, 1_000, 1_000]);
      // What comes on top of the regular passes never holds up a publish.
      expect(requestClasses).toEqual([
        'foreground', 'foreground', 'background', 'background', 'background', 'foreground',
      ]);
    });

    it('keeps one pass per period at the head, however fast the chain grows', async () => {
      const results = Array.from({ length: 20 }, (_, i) => pass(1_000 * i, 1_000 * i + HOLDBACK));
      const { delays, requestClasses } = await run(20, { results });

      expect(delays).toEqual([0, ...Array.from({ length: 20 }, () => 1_000)]);
      expect(new Set(requestClasses)).toEqual(new Set(['foreground']));
    });

    it('waits out the period after a pass that came no closer', async () => {
      const { delays } = await run(5, {
        results: [
          pass(9_000), pass(18_000),
          pass(18_000), // could not name the block to settle at
          pass(18_000, 50_000, 'endpoint-lagging'),
          pass(27_000),
        ],
      });

      expect(delays).toEqual([0, 1_000, 0, 1_000, 1_000, 0]);
    });

    it('backs off after failed passes as ever, instead of reading on', async () => {
      const { delays } = await run(6, {
        results: [pass(9_000), pass(18_000), pass(0), pass(0), pass(27_000), pass(36_000)],
        failAtPasses: [2, 3],
      });

      expect(delays).toEqual([0, 1_000, 0, 1_000, 2_000, 0, 0]);
    });

    it('follows a pass that took a whole period with a regular one', async () => {
      const { delays, requestClasses } = await run(5, {
        results: [pass(9_000), pass(18_000), pass(27_000), pass(36_000), AT_HEAD],
        runOnceDurationsMs: [0, 0, 1_000, 0, 0],
      });

      expect(delays).toEqual([0, 1_000, 0, 0, 0, 1_000]);
      expect(requestClasses).toEqual([
        'foreground', 'foreground', 'background', 'foreground', 'background',
      ]);
    });

    it('keeps one regular pass per period while it catches up, and the history with it', async () => {
      const { calls, requestClasses } = await run(9, {
        results: Array.from({ length: 9 }, (_, done) => pass(4_000 * done)),
        // Two and a half passes fit into a period.
        runOnceDurationsMs: Array.from({ length: 9 }, () => 400),
        backfillEveryTicks: 3,
      });

      expect(calls.map((call, i) => `${call} ${requestClasses[i]}`)).toEqual([
        'tick foreground',
        'tick foreground', 'tick background', 'tick background',
        'tick foreground', 'backfill foreground', 'tick background', 'tick background',
        'tick foreground', 'tick background',
      ]);
    });

    it('does not bring the history backfill forward', async () => {
      const { calls, requestClasses } = await run(6, {
        results: [pass(9_000), pass(18_000), pass(27_000), pass(36_000), AT_HEAD, AT_HEAD],
        backfillEveryTicks: 3,
      });

      // The third regular pass is the sixth one here.
      expect(calls).toEqual(['tick', 'tick', 'tick', 'tick', 'tick', 'tick', 'backfill']);
      expect(requestClasses.at(-1)).toBe('foreground');
    });

    it('starts afresh after a stop in the middle', async () => {
      const harness = rig({
        reorgHoldbackBlocks: HOLDBACK,
        results: [pass(9_000), pass(18_000), pass(27_000), pass(36_000)],
      });
      harness.runner.start();
      for (let fired = 0; fired < 3; fired += 1) await harness.fire();
      await harness.runner.stop();
      expect(harness.delays).toEqual([0, 1_000, 0, 0]);
      await harness.fire();
      expect(harness.calls).toHaveLength(3);

      harness.runner.start();
      await harness.fire();
      expect(harness.requestClasses.at(-1)).toBe('foreground');
      expect(harness.delays.slice(4)).toEqual([0, 1_000]);
      await harness.runner.stop();
    });
  });

  it('stops scheduling once stopped', async () => {
    const harness = rig();
    harness.runner.start();
    await harness.fire();
    await harness.runner.stop();
    const scheduled = harness.delays.length;

    await harness.fire();

    expect(harness.delays).toHaveLength(scheduled);
  });
});
