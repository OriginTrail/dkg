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
  /**
   * The separate queues and slots that the limits above add up, for a
   * scheduler that reserves some for one kind of work (`sync-global`). State
   * is judged on each alone: room in a reserve is no room for other work.
   */
  pools?: readonly SchedulerPoolCapacity[];
}

export interface SchedulerPoolCapacity {
  pool: string;
  /** 0: the pool has no queue of its own. */
  queueLimit: number;
  inflightLimit: number;
  /** The part of this pool's queue that each lane owns, under `partitioned`. */
  laneQueueLimits?: Readonly<Record<string, number>>;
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
  /** The pool whose queue the work waits in; absent or empty means `general`. */
  pool?: string;
}

export interface SchedulerPressureTicket {
  readonly id: number;
}

export interface BackpressureOperationSummary {
  operation: string;
  count: number;
  oldestAgeMs: number;
}

/** One pool's work and limits. Its work counts where it waits, then where it runs. */
export interface BackpressurePoolSnapshot extends Omit<SchedulerPoolCapacity, 'laneQueueLimits'> {
  queued: number;
  inflight: number;
}

export type BackpressurePoolPressure = Pick<BackpressurePoolSnapshot, 'pool' | 'queued' | 'queueLimit'>;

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
   *
   * A scheduler with `pools` is the exception: this pair keeps counting all
   * its pools together, and `state` is judged on `poolPressure`.
   */
  pressureQueued?: number;
  /** On a scheduler with `pools`, while work of this lane waits: the queue its `state` was judged on. */
  poolPressure?: BackpressurePoolPressure;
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
  /** Each pool against its own limits, for a scheduler that declares pools. `totals` is their sum. */
  pools?: BackpressurePoolSnapshot[];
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

/**
 * Inclusive upper bounds (ms) of the queue-wait buckets; one more bucket counts anything longer.
 *
 * They grow by about 10 % per step: `round(1.1 ** k)` for k = 0, 1, 2 ... with duplicates dropped, up to 9412,
 * then 10000 (the default queue-wait timeout). From 7 ms up a step is at most 15 %, so a bucket upper bound
 * overstates the true value by that much at most, and "not worse than 25 %" can be judged on two of them;
 * below 7 ms the whole-millisecond steps are coarser, which is within clock noise there.
 *
 * Do not change the list once a release ships it: the testnet test and the mainnet monitoring compare figures
 * from different builds, which only works when both count in the same buckets.
 */
export const SCHEDULER_QUEUE_WAIT_BUCKET_UPPER_MS: readonly number[] = [
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 26, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 117, 129, 142, 156, 172, 189, 208, 229, 252, 277, 304, 335, 368,
  405, 446, 490, 539, 593, 653, 718, 790, 869, 956, 1051, 1156, 1272, 1399, 1539, 1693, 1862, 2048, 2253,
  2479, 2726, 2999, 3299, 3629, 3992, 4391, 4830, 5313, 5844, 6429, 7072, 7779, 8557, 9412, 10000,
];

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
  /** Counts in SCHEDULER_QUEUE_WAIT_BUCKET_UPPER_MS order, followed by one overflow bucket. */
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
