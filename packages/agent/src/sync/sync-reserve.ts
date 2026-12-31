import { GENERAL_PRESSURE_POOL, type SchedulerPoolCapacity, type SchedulerPressureCapacity } from '@origintrail-official/dkg-core';

/**
 * Sync capacity held back for one kind of work that must not wait for a
 * large transfer of another graph: shared-memory pulls (#3251) and curator
 * metadata refreshes (#3280). That work takes a general slot when one is free
 * and otherwise one of its reserved slots, which no other work can take, so
 * the limits of all other work are unchanged and a reserved admission does
 * not count against them.
 */
export interface SyncReserve {
  /** Name of the reserve in log lines, and the queue pool of its own queue. */
  readonly pool: string;
  readonly maxInflight: number;
  /**
   * A bounded queue of the reserve's own. Work that finds no slot waits there
   * instead of being refused, and is refused after the timeout. Without one,
   * the work waits where it would wait without a reserve: in the general
   * queue, or nowhere on a node without one.
   */
  readonly queue?: Readonly<{ limit: number; timeoutMs: number }>;
}

type CapacityLimits = { queueLimit?: number | null; inflightLimit?: number | null };

/** The reserve of `pool` that a policy holds, unless it is off. */
export function syncReserveOf(reserves: readonly SyncReserve[], pool: string): SyncReserve | undefined {
  return reserves.find((reserve) => reserve.pool === pool);
}

/**
 * Count the reserved slots and their queues in the capacity a scheduler
 * publishes, so its totals read against everything it admits, and name each
 * pool beside them: a full general queue refuses work whatever room a reserve
 * has, so pressure is judged on each pool alone (#3280). Under partitions only
 * shared-memory pulls hold a reserve, and they are slow-lane work.
 */
export function withSyncReserveCapacity(
  capacity: SchedulerPressureCapacity,
  reserves: readonly SyncReserve[],
): SchedulerPressureCapacity {
  if (!capacity.inflightLimit) return capacity;
  const lanes = Object.entries(capacity.lanes ?? {});
  const pools: SchedulerPoolCapacity[] = [
    {
      pool: GENERAL_PRESSURE_POOL,
      queueLimit: capacity.queueLimit ?? 0,
      inflightLimit: capacity.inflightLimit,
      laneQueueLimits: Object.fromEntries(lanes.map(([lane, limits]) => [lane, limits.queueLimit ?? 0])),
    },
    ...reserves.map(({ pool, queue, maxInflight }) => ({ pool, queueLimit: queue?.limit ?? 0, inflightLimit: maxInflight })),
  ];
  return reserves.reduce<SchedulerPressureCapacity>((grown, reserve) => {
    const grow = (limits: CapacityLimits) => ({
      ...limits,
      queueLimit: (limits.queueLimit ?? 0) + (reserve.queue?.limit ?? 0),
      inflightLimit: (limits.inflightLimit ?? 0) + reserve.maxInflight,
    });
    if (grown.capacityModel === 'shared' || grown.lanes?.slow === undefined) {
      return { ...grown, ...grow(grown) } as SchedulerPressureCapacity;
    }
    return { ...grown, ...grow(grown), lanes: { ...grown.lanes, slow: grow(grown.lanes.slow) } };
  }, { ...capacity, pools });
}

/** Running count of the reserved slots of the one sync-global scheduler, per reserve. */
export class ReservedSyncSlots {
  readonly #inflight = new Map<string, number>();

  canTake(reserve: SyncReserve | undefined): boolean {
    return reserve !== undefined && this.inflight(reserve) < reserve.maxInflight;
  }

  take(reserve: SyncReserve): void {
    this.#inflight.set(reserve.pool, this.inflight(reserve) + 1);
  }

  give(reserve: SyncReserve): void {
    this.#inflight.set(reserve.pool, Math.max(0, this.inflight(reserve) - 1));
  }

  /** `, reserved shared-memory inflight=1/1, queued=0/16` for admission log lines. */
  describe(reserve: SyncReserve, queued: number): string {
    const running = `, reserved ${reserve.pool} inflight=${this.inflight(reserve)}/${reserve.maxInflight}`;
    return reserve.queue ? `${running}, queued=${queued}/${reserve.queue.limit}` : running;
  }

  private inflight(reserve: SyncReserve): number {
    return this.#inflight.get(reserve.pool) ?? 0;
  }
}
