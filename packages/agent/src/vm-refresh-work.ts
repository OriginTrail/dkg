// SPDX-License-Identifier: Apache-2.0

import { withPhysicalWork } from '@origintrail-official/dkg-core';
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
      // A failed sibling can end the bounded wait before shutdown. Link
      // the operation directly to its lifetime until the last dependency retires.
      const failed = new AbortController();
      const physicalSignal = AbortSignal.any([failed.signal, step, ...(signal ? [signal] : []),
        ...(this.lifetime ? [this.lifetime.signal] : [])]);
      const result = withPhysicalWork(owner.track, () => withOwnedRpcRequestContext({
        requestClass: 'background', signal: physicalSignal,
      }, async () => start(physicalSignal)));
      // A proof can fail before a parallel read returns. Cancel that sibling
      // promptly, while keeping its physical work charged through retirement.
      void result.catch(error => failed.abort(error));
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
