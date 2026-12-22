// SPDX-License-Identifier: Apache-2.0
type Listener = (...args: unknown[]) => void;
type Answer = { type: 'invoke-result'; invokeId: number; result?: any; error?: string };

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// Capture only the synchronous construction. Event delivery and replies stay
// on the instance, even when another runner starts before a reply arrives.
let capture: ((worker: FakeWorker) => void) | undefined;
export function withWorker<T>(create: () => T) {
  const previous = capture;
  let worker: FakeWorker | undefined;
  capture = instance => { worker = instance; };
  try {
    const runner = create();
    if (!worker) throw new Error('Runner did not construct a worker');
    return { runner, worker: worker as FakeWorker };
  } finally {
    capture = previous;
  }
}

export class FakeWorker {
  private readonly listeners = new Map<string, Listener[]>();
  private readonly pending = new Map<number, (reply: Answer) => void>();
  readonly posted: unknown[] = [];
  terminated = false;

  constructor(_path: string, readonly options?: { env?: NodeJS.ProcessEnv }) {
    capture?.(this);
  }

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
