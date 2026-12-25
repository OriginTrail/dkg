// SPDX-License-Identifier: Apache-2.0
import { PhysicalWork, trackPhysical } from './physical-work.js';
import { startRequestAbortLifecycle } from './request-abort-lifecycle.js';
import { waitWithinAbort } from './abort-boundary.js';
import { composeAbortSignalsScoped } from './scoped-abort-signals.js';

/** One directory query at a time per peer. Its lifetime is independent of the dial lock. */
export class PooledPeerDiscovery {
  private readonly pending = new Map<string, Promise<void>>();

  /** `dial` stops at its signal, and closes a stream that still opens after that. */
  async open<T>(peer: string, signal: AbortSignal, budgetMs: number, owner: PhysicalWork,
    prime: (peer: string, options: { signal?: AbortSignal }) => Promise<void>,
    dial: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const existing = this.pending.get(peer);
    if (existing) {
      owner.track(existing);
      return dial(signal);
    }

    const deadline = Date.now() + budgetMs;
    const done = new AbortController();
    const lookupSignal = AbortSignal.any([signal, done.signal]);
    const lookup = PhysicalWork.start(async () => {
      try { await prime(peer, { signal: lookupSignal }); return true; }
      catch { return false; }
    });
    this.pending.set(peer, lookup.retirement);
    owner.track(lookup.retirement);
    void lookup.retirement.then(() => this.pending.delete(peer));

    // Yield to cached routes halfway through. A cold peer can still use a
    // directory response that arrives before the original opening deadline.
    const window = startRequestAbortLifecycle(Math.floor(budgetMs / 2), [signal]);
    try {
      const ready = await waitWithinAbort(() => lookup.result, window.signal).finally(() => window.dispose());
      signal.throwIfAborted();
      return await (ready === null ? dialCachedRoutes(lookup.result, signal, deadline, dial) : dial(signal));
    } finally { done.abort(); }
  }
}

/**
 * Dial the routes already known while the lookup goes on. If they fail, the
 * answer of the lookup gets a dial of its own. If they hang, that dial starts
 * once half of the time left when the answer came has passed, so that a slow
 * route can still open and a found one is not left without time.
 */
async function dialCachedRoutes<T>(
  lookup: Promise<boolean>, signal: AbortSignal, deadline: number, dial: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const giveUp = new AbortController();
  const attempt = composeAbortSignalsScoped(signal, giveUp.signal);
  const attemptSignal = attempt.signal!;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  void lookup.then(found => {
    if (!found || settled) return;
    timer = setTimeout(() => giveUp.abort(new Error('the routes known before the lookup did not answer')),
      Math.max(0, Math.floor((deadline - Date.now()) / 2)));
  });
  try {
    const opened = await waitWithinAbort(() => trackPhysical(dial(attemptSignal)), attemptSignal);
    if (opened !== null) return opened;
  } catch (error) {
    signal.throwIfAborted();
    if (!giveUp.signal.aborted && !await waitWithinAbort(() => lookup, signal)) throw error;
  } finally {
    settled = true;
    clearTimeout(timer);
    attempt.dispose();
  }
  signal.throwIfAborted();
  return await dial(signal);
}
