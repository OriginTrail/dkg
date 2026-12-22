// SPDX-License-Identifier: Apache-2.0

import { trackPhysical } from './physical-work.js';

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
  return waitWithinAbort(() => trackPhysical(work(signal)), signal);
}

/** Stop waiting without taking ownership of work already tracked by the caller. */
export async function waitWithinAbort<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) return null;
  let onAbort!: () => void;
  const aborted = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work(), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
