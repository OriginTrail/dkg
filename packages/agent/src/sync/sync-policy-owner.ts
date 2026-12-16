// SPDX-License-Identifier: Apache-2.0
import { isDeepStrictEqual } from 'node:util';
import type { SchedulerPressureCapacity } from '@origintrail-official/dkg-core';
import type { SyncGlobalBackpressurePolicy } from './backpressure.js';
import { type SyncReserve, withSyncReserveCapacity } from './sync-reserve.js';

/**
 * Only limits travel as data. Local configuration captures the reserves once
 * and the caller's graph selection stays private to its admissions. A spread
 * or JSON copy has neither the methods nor the private state of this class.
 */
export class SyncAdmissionContext {
  readonly #selected: ReadonlySet<string>;
  readonly #reserves: readonly SyncReserve[];

  constructor(selected: ReadonlySet<string>, reserves: SyncReserve[]) {
    this.#selected = new Set(selected);
    this.#reserves = Object.freeze(reserves.filter(r => r.maxInflight > 0));
  }

  get reserves(): readonly SyncReserve[] { return this.#reserves; }
  selects(id: string): boolean { return this.#selected.has(id); }
  backgroundLimit(limit: number): number {
    return this.#selected.size && limit > 1 ? limit - 1 : limit;
  }
}

function syncGlobalPressureCapacity(
  policy: SyncGlobalBackpressurePolicy,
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
  private policy?: SyncGlobalBackpressurePolicy;
  private last?: SyncGlobalBackpressurePolicy;
  get previewed(): SyncGlobalBackpressurePolicy | undefined { return this.last; }

  constructor(private readonly publish: (capacity: SchedulerPressureCapacity) => void) {}

  get current(): SyncGlobalBackpressurePolicy | undefined { return this.policy; }

  // Before first use, configuration previews are useful to the startup diagnostics.
  preview(policy: SyncGlobalBackpressurePolicy): SyncGlobalBackpressurePolicy {
    if (!this.policy) {
      this.publish(withSyncReserveCapacity(syncGlobalPressureCapacity(policy), policy.reserves));
      this.last = policy;
    }
    return policy;
  }

  check(policy: SyncGlobalBackpressurePolicy): void {
    if (!(policy instanceof SyncAdmissionContext)) {
      throw new TypeError('Import transported sync limits with importSyncPolicyLimits before admission');
    }
    if (this.policy && this.policy !== policy &&
        (!isDeepStrictEqual(this.policy, policy) ||
         !isDeepStrictEqual(this.policy.reserves, policy.reserves))) {
      throw new TypeError('Incompatible process-wide sync admission policy. Use identical limits or stop and drain the other agents first.');
    }
  }

  retain(policy: SyncGlobalBackpressurePolicy): () => void {
    this.check(policy);
    if (!this.policy) this.policy = this.preview(policy);
    this.holds++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (--this.holds === 0) this.policy = undefined;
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
