// SPDX-License-Identifier: Apache-2.0
import { isDeepStrictEqual } from 'node:util';
import type { SchedulerPressureCapacity } from '@origintrail-official/dkg-core';
import { type SyncReserve, withSyncReserveCapacity } from './sync-reserve.js';

export type SyncAdmissionPartitions = Readonly<{
  fast: Readonly<{ maxInflight: number; queueLimit: number; queueTimeoutMs: number }>;
  slow: Readonly<{
    maxInflight: number;
    foregroundReserved: number;
    foregroundQueueLimit: number;
    backgroundMaxInflight: number;
    backgroundQueueLimit: number;
  }>;
}>;

export type SyncPolicyLimits = (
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
);

/** Everything the process-wide owner compares, holds and reports. */
type SyncCapacity = Readonly<{
  limits: Readonly<SyncPolicyLimits>;
  reserves: readonly SyncReserve[];
}>;

export class SyncGlobalBackpressurePolicy {
  readonly #capacity: SyncCapacity;
  readonly #selected: ReadonlySet<string>;

  // Preserve the existing numeric surface for callers that read or spread it.
  // Scheduling and serialization use the explicit capacity snapshot below.
  readonly mode: SyncPolicyLimits['mode'];
  readonly limit: number | undefined;
  readonly queueLimit: number | undefined;
  readonly partitions?: SyncAdmissionPartitions;

  constructor(limits: SyncPolicyLimits, reserves: SyncReserve[], selected: ReadonlySet<string>) {
    this.#capacity = Object.freeze({
      limits: Object.freeze(limits),
      reserves: Object.freeze(reserves.filter(r => r.maxInflight > 0)),
    });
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
