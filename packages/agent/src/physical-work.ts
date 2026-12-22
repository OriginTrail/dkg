// SPDX-License-Identifier: Apache-2.0
import { activeRpcRequestContext } from '@origintrail-official/dkg-chain';

/** A waiter can be cancelled before a send, dependent lookup or RPC retires. */
export class PhysicalWork {
  private readonly pending = new Set<Promise<unknown>>();
  readonly track = (operation: Promise<unknown>): void => {
    this.pending.add(operation);
    const done = () => this.pending.delete(operation);
    void operation.then(done, done);
  };
  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled(this.pending);
  }
}

export function trackPhysical<T>(operation: Promise<T>): Promise<T> {
  activeRpcRequestContext().trackPhysical?.(operation);
  return operation;
}
