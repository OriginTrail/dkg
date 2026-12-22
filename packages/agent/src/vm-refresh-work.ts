// SPDX-License-Identifier: Apache-2.0

import { PhysicalWork } from '@origintrail-official/dkg-core';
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
    const parents = [signal, this.lifetime?.signal].filter((s): s is AbortSignal => s !== undefined);
    return runBoundedOperation(step => {
      if (this.active.size >= this.limit || this.active.has(asset)) throw new VmRefreshCapacityError(`${label} waiting for capacity`);
      this.active.add(asset);
      const { result, retirement } = PhysicalWork.start(() => withOwnedRpcRequestContext({
        requestClass: 'background', signal: step,
      }, async () => start(step)));
      this.lifetime?.track(retirement);
      void retirement.then(() => this.active.delete(asset));
      return result;
    }, { label, timeoutMs: this.timeoutMs, signal: AbortSignal.any(parents), cancelSiblingsOnFailure: true });
  }
}
