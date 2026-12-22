// SPDX-License-Identifier: Apache-2.0
type Listener = (...args: unknown[]) => void;

export const workerControl = (() => {
  type Answer = { type: 'invoke-result'; invokeId: number; result?: any; error?: string };
  const pending = new Map<number, (reply: Answer) => void>();
  const state = {
    listeners: new Map<string, Listener[]>(),
    posted: [] as unknown[],
    terminated: false,
    options: undefined as { env?: NodeJS.ProcessEnv } | undefined,
  };
  class FakeWorker {
    constructor(_path: string, options?: { env?: NodeJS.ProcessEnv }) {
      state.options = options;
      state.listeners.clear();
      state.posted.length = 0;
      state.terminated = false;
    }

    on(event: string, listener: Listener) {
      const existing = state.listeners.get(event) ?? [];
      existing.push(listener);
      state.listeners.set(event, existing);
    }

    /** Test-only: deliver a message as if the worker had sent it. */
    static emitToRunner(message: unknown) {
      for (const listener of state.listeners.get('message') ?? []) listener(message);
    }

    /** Test-only: raise an arbitrary worker event (`error`, `exit`, …). */
    static emitEvent(event: string, ...args: unknown[]) {
      for (const listener of state.listeners.get(event) ?? []) listener(...args);
    }

    postMessage(message: unknown) {
      state.posted.push(message);
      const reply = message as Answer;
      if (reply.type === 'invoke-result') {
        pending.get(reply.invokeId)?.(reply);
        pending.delete(reply.invokeId);
      }
    }

    async terminate() {
      state.terminated = true;
      // Node emits 'exit' for a terminated worker, with code 1. It does NOT
      // emit 'error' — which is exactly why the 'exit' handler is needed.
      for (const listener of state.listeners.get('exit') ?? []) listener(1);
      return 1;
    }
  }
  function invoke(invokeId: number, method: string, args: unknown[]): Promise<Answer> {
    if (pending.has(invokeId)) throw new Error('Duplicate invocation ' + invokeId);
    return new Promise(resolve => {
      pending.set(invokeId, resolve);
      FakeWorker.emitToRunner({ type: 'invoke', invokeId, method, args });
    });
  }
  return { state, FakeWorker, invoke };
})();
