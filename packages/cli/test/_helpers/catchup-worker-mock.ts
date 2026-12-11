type Listener = (...args: unknown[]) => void;

/** Fresh control state per isolated suite; no worker or listener state is shared. */
export function createCatchupWorkerMock() {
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
    }

    async terminate() {
      state.terminated = true;
      // Node emits 'exit' for a terminated worker, with code 1. It does NOT
      // emit 'error' — which is exactly why the 'exit' handler is needed.
      for (const listener of state.listeners.get('exit') ?? []) listener(1);
      return 1;
    }
  }
  return { state, FakeWorker };
}
