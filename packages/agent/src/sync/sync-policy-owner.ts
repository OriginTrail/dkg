// SPDX-License-Identifier: Apache-2.0
import { isDeepStrictEqual } from 'node:util';
import type { SchedulerPressureCapacity } from '@origintrail-official/dkg-core';
import { controlPlaneReserve } from './control-plane-reserve.js';
import { sharedMemoryReserve } from './shared-memory-reserve.js';
import { type SyncReserve, withSyncReserveCapacity } from './sync-reserve.js';

type SyncAdmissionPartitions = Readonly<{
  fast: Readonly<{ maxInflight: number; queueLimit: number; queueTimeoutMs: number }>;
  slow: Readonly<{
    maxInflight: number;
    foregroundReserved: number;
    foregroundQueueLimit: number;
    backgroundMaxInflight: number;
    backgroundQueueLimit: number;
  }>;
}>;

export type SyncPolicyLimits = Readonly<
  | {
    mode: 'shared';
    limit: number;
    queueLimit: number;
    partitions?: never;
  }
  | {
    mode: 'partitioned';
    limit: number;
    queueLimit: number;
    partitions: SyncAdmissionPartitions;
  }
  | { mode: 'shared' | 'partitioned'; limit: undefined; queueLimit: undefined; partitions?: never }
>;

/** Everything the process-wide owner compares, holds and reports. */
type SyncCapacity = Readonly<{
  limits: SyncPolicyLimits;
  reserves: readonly SyncReserve[];
}>;

function validCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

/** Copy only numeric fields, including nested partitions. Ignore caller-local metadata. */
function snapshotLimits(input: SyncPolicyLimits): SyncPolicyLimits {
  const { mode, limit, queueLimit, partitions } = input;
  if (mode !== 'shared' && mode !== 'partitioned') throw new TypeError('Invalid sync policy mode');
  if (limit === undefined && queueLimit === undefined && partitions === undefined) {
    return Object.freeze({ mode, limit, queueLimit });
  }
  if (!validCount(limit) || !limit || !validCount(queueLimit) || (mode === 'shared' && partitions !== undefined)) {
    throw new TypeError('Invalid sync policy limits');
  }
  if (mode === 'shared') return Object.freeze({ mode, limit, queueLimit });
  if (!partitions?.fast || !partitions.slow) throw new TypeError('Invalid sync policy partitions');
  const fast = Object.freeze({
    maxInflight: partitions.fast.maxInflight,
    queueLimit: partitions.fast.queueLimit,
    queueTimeoutMs: partitions.fast.queueTimeoutMs,
  });
  const slow = Object.freeze({
    maxInflight: partitions.slow.maxInflight,
    foregroundReserved: partitions.slow.foregroundReserved,
    foregroundQueueLimit: partitions.slow.foregroundQueueLimit,
    backgroundMaxInflight: partitions.slow.backgroundMaxInflight,
    backgroundQueueLimit: partitions.slow.backgroundQueueLimit,
  });
  if (!Object.values(fast).every(validCount) || !Object.values(slow).every(validCount)) {
    throw new TypeError('Invalid sync policy partitions');
  }
  validatePartitionLimits(limit, fast, slow);
  return Object.freeze({ mode, limit, queueLimit, partitions: Object.freeze({ fast, slow }) });
}

function validatePartitionLimits(
  limit: number,
  fast: SyncAdmissionPartitions['fast'],
  slow: SyncAdmissionPartitions['slow'],
): void {
  if (fast.maxInflight + slow.maxInflight > limit) {
    throw new TypeError(
      'Invalid syncAdmission: fast.maxInflight + slow.maxInflight must not exceed globalMaxInflight',
    );
  }
  if (slow.foregroundReserved > slow.maxInflight) {
    throw new TypeError(
      'Invalid syncAdmission.slow.foregroundReserved: must not exceed slow.maxInflight',
    );
  }
  if (slow.backgroundMaxInflight > slow.maxInflight - slow.foregroundReserved) {
    throw new TypeError(
      'Invalid syncAdmission.slow.backgroundMaxInflight: must leave foregroundReserved slow slots',
    );
  }
  if (slow.foregroundQueueLimit > 0 && slow.maxInflight === 0) {
    throw new TypeError(
      'Invalid syncAdmission.slow.foregroundQueueLimit: retained foreground work requires slow.maxInflight > 0',
    );
  }
  if (slow.backgroundQueueLimit > 0 && slow.backgroundMaxInflight === 0) {
    throw new TypeError(
      'Invalid syncAdmission.slow.backgroundQueueLimit: retained background work requires backgroundMaxInflight > 0',
    );
  }
}

export class SyncGlobalBackpressurePolicy {
  readonly #capacity: SyncCapacity;
  readonly #selected: ReadonlySet<string>;

  // Preserve the existing numeric surface for callers that read or spread it.
  // Scheduling and serialization use the explicit capacity snapshot below.
  readonly mode: SyncPolicyLimits['mode'];
  readonly limit: number | undefined;
  readonly queueLimit: number | undefined;
  readonly partitions?: SyncAdmissionPartitions;

  static create(input: SyncPolicyLimits, selected: ReadonlySet<string> = new Set()): SyncGlobalBackpressurePolicy {
    return new SyncGlobalBackpressurePolicy(input, selected);
  }

  private constructor(input: SyncPolicyLimits, selected: ReadonlySet<string>) {
    const limits = snapshotLimits(input);
    // Reserve factories create fresh frozen records, including the queue.
    // Neither the transport nor the caller supplies those records.
    const reserves: SyncReserve[] = [];
    if (limits.limit !== undefined) {
      reserves.push(sharedMemoryReserve());
      if (limits.mode === 'shared') reserves.push(controlPlaneReserve());
    }
    this.#capacity = Object.freeze({ limits, reserves: Object.freeze(reserves.filter(r => r.maxInflight > 0)) });
    this.#selected = new Set(selected);
    this.mode = limits.mode;
    this.limit = limits.limit;
    this.queueLimit = limits.queueLimit;
    if (limits.partitions) this.partitions = limits.partitions;
    Object.freeze(this);
  }

  get capacity(): SyncCapacity { return this.#capacity; }
  toJSON(): SyncPolicyLimits { return this.#capacity.limits; }
  selects(id: string): boolean { return this.#selected.has(id); }
  backgroundLimit(limit: number): number {
    return this.#selected.size && limit > 1 ? limit - 1 : limit;
  }
}

function syncGlobalPressureCapacity(
  policy: SyncPolicyLimits,
): SchedulerPressureCapacity {
  if (policy.limit === undefined) {
    if (policy.mode === 'shared') {
      return { capacityModel: 'shared', queueLimit: 0, inflightLimit: 0 };
    }
    return {
      capacityModel: 'partitioned',
      queueLimit: 0,
      inflightLimit: 0,
      lanes: {
        fast: { queueLimit: 0, inflightLimit: 0 },
        slow: { queueLimit: 0, inflightLimit: 0 },
      },
    };
  }
  if (policy.mode === 'shared') {
    return {
      capacityModel: 'shared',
      queueLimit: policy.queueLimit,
      inflightLimit: policy.limit,
    };
  }
  return {
    capacityModel: 'partitioned',
    queueLimit: policy.queueLimit,
    inflightLimit: policy.limit,
    lanes: {
      fast: {
        queueLimit: policy.partitions.fast.queueLimit,
        inflightLimit: policy.partitions.fast.maxInflight,
      },
      slow: {
        queueLimit: policy.partitions.slow.foregroundQueueLimit
          + policy.partitions.slow.backgroundQueueLimit,
        inflightLimit: policy.partitions.slow.maxInflight,
      },
    },
  };
}

/**
 * One queue per process. Running agents agree on its numeric limits, including
 * reserves. Each queued or active call keeps those limits until its own release,
 * even across the last agent stopping. Graph selections stay per admission.
 */
export class SyncPolicyOwner {
  private readonly agents = new WeakMap<object, () => void>();
  private holds = 0;
  private capacity?: SyncCapacity;
  private last?: SyncPolicyLimits;
  get previewed(): SyncPolicyLimits | undefined { return this.last; }

  constructor(private readonly publish: (capacity: SchedulerPressureCapacity) => void) {}

  get current(): SyncCapacity | undefined { return this.capacity; }

  // Before first use, configuration previews are useful to the startup diagnostics.
  preview(policy: SyncGlobalBackpressurePolicy): SyncGlobalBackpressurePolicy {
    if (!this.capacity) {
      const { limits, reserves } = policy.capacity;
      this.publish(withSyncReserveCapacity(syncGlobalPressureCapacity(limits), reserves));
      this.last = limits;
    }
    return policy;
  }

  check(policy: SyncGlobalBackpressurePolicy): void {
    if (!(policy instanceof SyncGlobalBackpressurePolicy)) {
      throw new TypeError('Import transported sync limits with importSyncPolicyLimits before admission');
    }
    if (this.capacity && !isDeepStrictEqual(this.capacity, policy.capacity)) {
      throw new TypeError('Incompatible process-wide sync admission policy. Use identical limits or stop and drain the other agents first.');
    }
  }

  retain(policy: SyncGlobalBackpressurePolicy): () => void {
    this.check(policy);
    if (!this.capacity) this.capacity = this.preview(policy).capacity;
    this.holds++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (--this.holds === 0) this.capacity = undefined;
    };
  }

  bind(agent: object, policy: SyncGlobalBackpressurePolicy): void {
    if (this.agents.has(agent)) throw new Error('Sync scheduler already bound to this agent');
    this.agents.set(agent, this.retain(policy));
  }

  unbind(agent: object): void {
    this.agents.get(agent)?.();
    this.agents.delete(agent);
  }
}
