// SPDX-License-Identifier: Apache-2.0
type Listener = (...args: unknown[]) => void;
type Answer = { type: 'invoke-result'; invokeId: number; result?: any; error?: string };

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

import { vi } from 'vitest';

export function withWorker<T>(create: () => T) {
  const before = WorkerMock.mock.results.length;
  const runner = create();
  const constructed = WorkerMock.mock.results.slice(before);
  if (constructed.length !== 1) throw new Error(`Expected one catch-up worker, got ${constructed.length}`);
  const result = constructed[0]!;
  if (result.type !== 'return') throw new Error('Worker construction did not finish');
  return { runner, worker: result.value };
}

export class FakeWorker {
  private readonly listeners = new Map<string, Listener[]>();
  private readonly pending = new Map<number, (reply: Answer) => void>();
  readonly posted: unknown[] = [];
  terminated = false;
  termination?: Promise<void>;

  constructor(_path: string, readonly options?: { env?: NodeJS.ProcessEnv }) {}

  on(event: string, listener: Listener) {
    const existing = this.listeners.get(event) ?? [];
    existing.push(listener);
    this.listeners.set(event, existing);
  }

  emitEvent(event: string, ...args: unknown[]) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }

  postMessage(message: unknown) {
    this.posted.push(message);
    const reply = message as Answer;
    if (reply.type === 'invoke-result') {
      this.pending.get(reply.invokeId)?.(reply);
      this.pending.delete(reply.invokeId);
    }
  }

  async terminate() {
    this.terminated = true;
    if (this.termination) await this.termination;
    this.emitEvent('exit', 1);
    return 1;
  }

  invoke(invokeId: number, method: string, args: unknown[]): Promise<Answer> {
    if (this.pending.has(invokeId)) throw new Error('Duplicate invocation ' + invokeId);
    return new Promise(resolve => {
      this.pending.set(invokeId, resolve);
      this.emitEvent('message', { type: 'invoke', invokeId, method, args });
    });
  }
}

export const WorkerMock = vi.fn(function Worker(...args: ConstructorParameters<typeof FakeWorker>) {
  return new FakeWorker(...args);
});
