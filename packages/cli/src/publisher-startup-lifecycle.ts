import { runPublisherStartupWithRetry } from './daemon/publisher-startup-retry.js';
import type { PublisherStartupOutcome, PublisherState } from './publisher-runner.js';

type Phase = 'idle' | 'scheduled' | 'starting' | 'ready' | 'unavailable' | 'stopping' | 'stopped';

/** One deferred startup, its readiness publication, and its eventual drain. */
export function createPublisherStartupLifecycle(input: {
  initialState: PublisherState;
  start(signal: AbortSignal): Promise<PublisherStartupOutcome>;
  log(message: string): void;
}) {
  const controller = new AbortController();
  let state = input.initialState;
  let phase: Phase = 'idle';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let startup: Promise<void> | undefined;
  let drain: Promise<void> | undefined;

  const beginShutdown = (reason: unknown = new Error('Publisher is shutting down')) => {
    if (controller.signal.aborted) return;
    phase = 'stopping';
    clearTimeout(timer);
    controller.abort(reason);
  };
  return {
    get state(): PublisherState { return state; },
    get phase(): Phase { return phase; },
    schedule(): void {
      if (phase !== 'idle') return;
      phase = 'scheduled';
      timer = setTimeout(() => {
        if (controller.signal.aborted) return;
        phase = 'starting';
        startup = runPublisherStartupWithRetry({
          signal: controller.signal,
          start: () => input.start(controller.signal),
          log: message => input.log(message),
          setState: outcome => {
            state = outcome;
            phase = outcome.availability.available ? 'ready' : 'unavailable';
          },
        }).catch(error => {
          if (!controller.signal.aborted && phase === 'starting') {
            phase = 'unavailable';
            state = { runtime: null, error, availability: { available: false,
              reason: 'publisher_startup_failed', retryable: false, operatorActionRequired: true } };
          }
          input.log(`Publisher startup cleanup error: ${error instanceof Error ? error.message : String(error)}`);
        });
      }, 0);
      timer.unref?.();
    },
    beginShutdown,
    stop(): Promise<void> {
      beginShutdown();
      return drain ??= (async () => {
        await startup;
        // A late startup already awaited its cleanup, including reporting a
        // cleanup failure. A published runtime is stopped here, after the
        // daemon has drained its HTTP producers.
        await state.runtime?.stop();
        phase = 'stopped';
      })();
    },
  };
}
