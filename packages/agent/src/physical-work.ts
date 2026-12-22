// SPDX-License-Identifier: Apache-2.0
/** A waiter can be cancelled before a send, dependent lookup or RPC retires. */
export class PhysicalWork {
  private readonly pending = new Set<Promise<unknown>>();
  get runs(): ReadonlySet<Promise<unknown>> { return this.pending; }
  readonly track = <T>(operation: Promise<T>): Promise<T> => {
    this.pending.add(operation);
    const done = () => this.pending.delete(operation);
    void operation.then(done, done);
    return operation;
  };
  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled(this.pending);
  }
}
