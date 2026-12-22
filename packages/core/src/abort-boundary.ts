// SPDX-License-Identifier: Apache-2.0

/**
 * THE one lazy abort boundary for read-only resolution work (PR #2373 r6 3882186074 — promoted
 * from a publisher-internal helper to the dependency-neutral shared home so transport and
 * orchestration layers compose the SAME cancellation primitive instead of maintaining listener
 * races of their own). It owns both the pre-start check and the listener lifecycle: an
 * already-aborted signal means the work is never launched, abort resolves `null` (a deadline
 * can never authorize anything), an absent signal runs the work unbounded, and the abort
 * listener is removed when the work wins so callers looping many candidates under one shared
 * controller do not accumulate listeners.
 */
export async function resolveWithinAbort<T>(
  work: (signal?: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T | null> {
  if (!signal) return await work(undefined);
  return waitWithinAbort(() => work(signal), signal);
}

/** Stop waiting without taking ownership of work already tracked by the caller. */
export function waitWithinAbort<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T | null> {
  return waitForOperation(work, signal, () => null);
}

/** Start lazily. The caller decides whether cancellation resolves or throws. */
export function waitForOperation<T, Cancelled>(
  start: () => Promise<T>, signal: AbortSignal, cancelled: () => Cancelled,
): Promise<T | Cancelled> {
  return new Promise<T | Cancelled>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      try { resolve(cancelled()); } catch (error) { reject(error); }
    };
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    const detach = () => signal.removeEventListener('abort', abort);
    try {
      void start().then(
        value => { detach(); resolve(value); },
        error => { detach(); reject(error); },
      );
    } catch (error) { detach(); reject(error); }
  });
}
