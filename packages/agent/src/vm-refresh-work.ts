// SPDX-License-Identifier: Apache-2.0

import { withOwnedRpcRequestContext } from '@origintrail-official/dkg-chain';
import type { AgentWorkLifetime } from './agent-work-lifetime.js';
import { runBoundedOperation } from './bounded-operation.js';
import { PhysicalWork } from './physical-work.js';

export class VmRefreshCapacityError extends Error {}

/** Deliver the first result promptly. Capacity belongs to physical retirement. */
export class VmRefreshWork {
  private readonly active = new Set<string>();

  constructor(private readonly limit: number, private readonly timeoutMs: number, private readonly lifetime?: AgentWorkLifetime) {}

  async run<T>(asset: string, label: string, signal: AbortSignal | undefined, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return runBoundedOperation(step => {
      if (this.active.size >= this.limit || this.active.has(asset)) throw new VmRefreshCapacityError(`${label} waiting for capacity`);
      this.active.add(asset);
      const owner = new PhysicalWork();
      const result = owner.run(() => withOwnedRpcRequestContext({
        requestClass: 'background', signal: step, trackPhysical: owner.track,
      }, async () => start(step)));
      const retire = async () => {
        await owner.drain();
        this.active.delete(asset);
      };
      const retirement = result.then(retire, retire);
      this.lifetime?.track(retirement);
      return result;
    }, { label, timeoutMs: this.timeoutMs, ...(signal ? { signal } : {}) });
  }
}
