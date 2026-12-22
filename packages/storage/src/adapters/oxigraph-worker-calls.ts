// SPDX-License-Identifier: Apache-2.0
import { activePhysicalOwner } from '@origintrail-official/dkg-core';
import { storeWorkerExecutionFailure } from '../store-recovery-generation.js';

interface Waiter {
  method: string;
  generation: number;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface Call { waiter?: Waiter; retire?: () => void }

/** A read may lose its waiter before the worker has finished the message.
 * Retain only the retirement callback until the reply or worker exit. */
export class OxigraphWorkerCalls {
  private readonly calls = new Map<number, Call>();
  get size(): number { return this.calls.size; }

  register(id: number, waiter: Waiter): void {
    const call: Call = { waiter };
    this.calls.set(id, call);
    const own = activePhysicalOwner();
    if (own) own(new Promise<void>(resolve => { call.retire = resolve; }));
  }

  abandon(id: number): Waiter | undefined {
    const call = this.calls.get(id);
    if (!call) return;
    const { waiter } = call;
    call.waiter = undefined;
    if (!call.retire) this.calls.delete(id);
    return waiter;
  }

  complete(id: number): Waiter | undefined {
    const call = this.calls.get(id);
    this.calls.delete(id);
    call?.retire?.();
    return call?.waiter;
  }

  fail(error: Error, exited: boolean): void {
    for (const id of this.calls.keys()) {
      const waiter = exited ? this.complete(id) : this.abandon(id);
      if (waiter) waiter.reject(storeWorkerExecutionFailure(error, waiter.method, waiter.generation));
    }
  }
}
