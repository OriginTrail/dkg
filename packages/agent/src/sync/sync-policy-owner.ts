// SPDX-License-Identifier: Apache-2.0
import { isDeepStrictEqual } from 'node:util';
import type { SchedulerPressureCapacity } from '@origintrail-official/dkg-core';
import type { SyncGlobalBackpressurePolicy } from './backpressure.js';
import { syncReserves, withSyncReserveCapacity } from './sync-reserve.js';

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
      this.publish(withSyncReserveCapacity(syncGlobalPressureCapacity(policy), policy));
      this.last = policy;
    }
    return policy;
  }

  check(policy: SyncGlobalBackpressurePolicy): void {
    if (this.policy && this.policy !== policy &&
        (!isDeepStrictEqual(this.policy, policy) ||
         !isDeepStrictEqual(syncReserves(this.policy), syncReserves(policy)))) {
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
