export type BackpressureState = 'healthy' | 'degraded' | 'saturated' | 'stalled';
export type SchedulerPressureOutcome = 'completed' | 'failed' | 'cancelled' | 'released';

/**
 * How a scheduler's capacity is divided between its lanes.
 *
 * `partitioned` (the default): every lane owns a private allocation, declared
 * in `lanes`, and fills independently of its neighbours —
 * `StorePriorityScheduler`. Nothing validates the scheduler-level `queueLimit`
 * against the lane allocations: a scheduler may publish their sum (the store
 * scheduler does), or cap its total below what its lanes could hold between
 * them, and `sumLaneLimits` falls back to the sum when no scheduler ceiling is
 * published at all. So read a lane's own limit for lane pressure and the
 * scheduler's for the rollup, and derive neither from the other.
 *
 * `shared`: every lane draws on ONE pool bounded by the scheduler-level
 * `queueLimit`/`inflightLimit`. There is no private allocation to declare, so a
 * lane's ceiling *is* the pool's ceiling, lane ceilings must never be summed,
 * and the depth a lane's queued work is waiting behind is the pool's, not that
 * lane's own share of it — `PriorityAdmissionQueue`.
 */
export type SchedulerLaneCapacityModel = 'partitioned' | 'shared';

interface SchedulerPressureCapacityLimits {
  queueLimit?: number | null;
  inflightLimit?: number | null;
}

/**
 * The two models are mutually exclusive at the type level rather than by
 * convention: a shared pool has no private allocations, so it cannot carry
 * `lanes`. Omitting `capacityModel` keeps the pre-existing `partitioned` shape,
 * so every current caller is unaffected.
 */
export type SchedulerPressureCapacity =
  | (SchedulerPressureCapacityLimits & {
    capacityModel?: 'partitioned';
    /**
     * Private per-lane allocations. Independent of the scheduler-level limits
     * above — see {@link SchedulerLaneCapacityModel}; they are not summed and
     * not validated against them.
     */
    lanes?: Record<string, {
      queueLimit?: number | null;
      inflightLimit?: number | null;
    }>;
  })
  | (SchedulerPressureCapacityLimits & {
    capacityModel: 'shared';
    /** A shared pool has no private allocation to declare. */
    lanes?: never;
  });

export interface SchedulerPressureThresholds {
  /** Queue age that turns otherwise-low utilization into degraded pressure. */
  degradedQueueAgeMs?: number;
  /** Active-work age that indicates an admitted operation may be stuck. */
  stalledActiveAgeMs?: number;
  /** Fraction of a bounded queue that marks a lane as degraded. */
  degradedQueueUtilization?: number;
  /** Keep a recent admission rejection visible as saturation for this long. */
  rejectionStateWindowMs?: number;
}

export interface SchedulerPressureWork {
  lane: string;
  operation: string;
}

export interface SchedulerPressureTicket {
  readonly id: number;
}

export interface BackpressureOperationSummary {
  operation: string;
  count: number;
  oldestAgeMs: number;
}

export interface BackpressureLaneSnapshot {
  lane: string;
  state: BackpressureState;
  /**
   * How to read `queueLimit` on this row. Under `shared` it is the
   * scheduler-wide pool this lane draws on rather than a private allocation —
   * the same number on every lane, never to be summed.
   *
   * Optional so an existing hand-built `BackpressureSource` still satisfies
   * this type; absent means `partitioned`. `SchedulerPressureTracker` always
   * emits it.
   */
  capacityModel?: SchedulerLaneCapacityModel;
  /** This lane's own backlog. The attribution signal: whose work is waiting. */
  queued: number;
  /**
   * The depth `state` was actually classified against, and the numerator that
   * goes with `queueLimit` — equal to `queued` for a private allocation, and
   * the pool's whole depth for a shared one. Read this, not `queued`, to
   * compute utilization, so a consumer never has to special-case the model.
   *
   * Optional for the same backward-compatibility reason as `capacityModel`;
   * absent means `queued`.
   */
  pressureQueued?: number;
  queueLimit: number | null;
  /** This lane's own admitted work. The attribution signal, like `queued`. */
  inflight: number;
  /**
   * The admitted count that goes with `inflightLimit`: this lane's own under a
   * private allocation, and on a shared row **the pool's occupancy, always** —
   * unlike `pressureQueued`, which falls back to the lane's own backlog where
   * no depth was classified (an idle lane, or a pool with no ceiling). The
   * asymmetry is deliberate: `pressureQueued` must equal the classifier's
   * numerator or a row contradicts its own state, while no branch reads
   * `inflight` or `inflightLimit` — this pair is reported, never judged — so on
   * a shared row the ratio is a pool ratio by construction. Gating it on queued
   * work would make the series step 0 -> N on an unrelated enqueue with no
   * change in real concurrency. Absent means `inflight`.
   */
  pressureInflight?: number;
  inflightLimit: number | null;
  /** All contributing pressure signals on shared-pool rows; age remains visible at saturation. */
  stateReasons?: Array<'depth' | 'age' | 'rejection' | 'active_age'>;
  oldestQueuedAgeMs: number;
  oldestActiveAgeMs: number;
  queuedOperations: BackpressureOperationSummary[];
  activeOperations: BackpressureOperationSummary[];
  events: Record<string, number>;
  rejectedTotal: number;
  rejectedByReason: Record<string, number>;
  /** Age of the latest rejection; safe for monotonic or epoch-based clocks. */
  lastRejectedAgeMs: number | null;
}

export interface BackpressureSnapshot {
  scheduler: string;
  state: BackpressureState;
  /**
   * How this scheduler divides capacity between its lanes. It is a **scheduler**
   * invariant — every lane of one scheduler shares it — so read it here; the
   * copy on each lane row is derived, and exists so a single row still explains
   * its own `queueLimit` when it travels alone (a log line, one metric series).
   *
   * Optional so a hand-built `BackpressureSource` still satisfies this type;
   * absent means `partitioned`.
   */
  capacityModel?: SchedulerLaneCapacityModel;
  totals: {
    queued: number;
    queueLimit: number | null;
    inflight: number;
    inflightLimit: number | null;
    oldestQueuedAgeMs: number;
    oldestActiveAgeMs: number;
    rejectedTotal: number;
  };
  lanes: BackpressureLaneSnapshot[];
}

export interface BackpressureSource {
  readonly backpressureId: string;
  getBackpressureSnapshot(): BackpressureSnapshot;
}

export interface BackpressureRegistrySnapshot {
  capturedAt: string;
  state: BackpressureState;
  schedulers: BackpressureSnapshot[];
  failures: Array<{ scheduler: string; error: string }>;
}

/** Optional interval accumulator driven only by tracker lifecycle transitions. */
export interface SchedulerIntervalStats {
  recordQueueWait(lane: string, waitMs: number): void;
  recordRejection(lane: string, operation: string, reason: string, waitMs?: number): void;
  takeIntervalQueueWaits(): SchedulerLaneWait[];
  rejectionTotals(): SchedulerRejectionTotal[];
}

export interface SchedulerLaneWait {
  lane: string;
  maxQueueWaitMs: number;
  /** Waits that ended in the interval (the sum of queueWaitBuckets). */
  queueWaitCount: number;
  /** Fixed queue-wait buckets in the accumulator's published order, then overflow. */
  queueWaitBuckets: number[];
}

export interface SchedulerRejectionTotal {
  lane: string;
  family: string;
  reason: string;
  count: number;
}

export interface SchedulerIntervalStatsSource {
  readonly backpressureId: string;
  readonly stats: SchedulerIntervalStats;
}

export interface SchedulerIntervalStatsReport {
  scheduler: string;
  queueWaits: SchedulerLaneWait[];
  rejections: SchedulerRejectionTotal[];
}
