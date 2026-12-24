import type {
  BackpressurePoolPressure, BackpressurePoolSnapshot, SchedulerPoolCapacity,
} from './backpressure-contracts.js';

/** The pool of work that names none. */
export const GENERAL_PRESSURE_POOL = 'general';

type PooledWork = Readonly<{ lane: string; pool: string }>;

const countIn = (work: readonly PooledWork[], pool: string): number =>
  work.filter((entry) => entry.pool === pool).length;

/** Each pool's own work beside its own limits. */
export function poolSnapshots(
  pools: readonly SchedulerPoolCapacity[],
  queued: readonly PooledWork[],
  active: readonly PooledWork[],
): BackpressurePoolSnapshot[] {
  return pools.map(({ pool, queueLimit, inflightLimit }) => ({
    pool, queued: countIn(queued, pool), queueLimit, inflight: countIn(active, pool), inflightLimit,
  }));
}

/**
 * The fullest queue that work of `lane` waits in, or null when none of it waits
 * behind a limit. A lane with its own part of a queue is judged on that part
 * until the whole queue is full: then nothing more of the lane fits either.
 */
export function lanePoolPressure(
  pools: readonly SchedulerPoolCapacity[],
  lane: string,
  queued: readonly PooledWork[],
): BackpressurePoolPressure | null {
  const ofLane = queued.filter((entry) => entry.lane === lane);
  const waitedIn = pools.filter(({ pool }) => countIn(ofLane, pool) > 0).map((capacity) => {
    const { pool, laneQueueLimits } = capacity;
    const ownLimit = laneQueueLimits?.[lane];
    return ownLimit === undefined || countIn(queued, pool) >= capacity.queueLimit
      ? { pool, queued: countIn(queued, pool), queueLimit: capacity.queueLimit }
      : { pool, queued: countIn(ofLane, pool), queueLimit: ownLimit };
  }).filter(({ queueLimit }) => queueLimit > 0);
  return waitedIn.sort((a, b) => b.queued / b.queueLimit - a.queued / a.queueLimit)[0] ?? null;
}
