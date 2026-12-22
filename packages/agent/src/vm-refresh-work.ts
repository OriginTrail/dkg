// SPDX-License-Identifier: Apache-2.0

import { PhysicalWork, withPhysicalWork } from '@origintrail-official/dkg-core';
import { withOwnedRpcRequestContext } from '@origintrail-official/dkg-chain';
import type { AgentWorkLifetime } from './agent-work-lifetime.js';
import type { VmRefreshAttempt } from './vm-refresh.js';
import { isBoundedOperationTimeoutError, runBoundedOperation } from './bounded-operation.js';

export class VmRefreshCapacityError extends Error {}

/** Deliver the first result promptly. Capacity belongs to physical retirement. */
export class VmRefreshWork {
  private readonly active = new Set<string>();

  constructor(private readonly limit: number, private readonly timeoutMs: number, private readonly lifetime?: AgentWorkLifetime) {}

  read<T>(asset: string, step: 'latest root' | 'version snapshot', signal: AbortSignal | undefined,
    read: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.run(`${step}:${asset}`, `VM refresh ${step}`, signal, read);
  }

  async attempt(asset: string, signal: AbortSignal | undefined,
    start: (signal: AbortSignal) => Promise<VmRefreshAttempt>): Promise<VmRefreshAttempt> {
    try {
      return await this.run(asset, `VM refresh of ${asset}`, signal, start);
    } catch (err) {
      const retryReason = err instanceof VmRefreshCapacityError ? 'capacity'
        : isBoundedOperationTimeoutError(err) ? 'timeout' : 'failed';
      const message = err instanceof Error ? err.message : String(err);
      return { outcome: 'retry', retryReason, detail: retryReason === 'failed' ? `failed: ${message}` : message };
    }
  }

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
      const { retirement } = owner.operation(result);
      this.lifetime?.track(retirement);
      void retirement.then(() => this.active.delete(asset));
      return result;
    }, { label, timeoutMs: this.timeoutMs, ...(signal ? { signal } : {}) });
  }
}
