// SPDX-License-Identifier: Apache-2.0
import { PhysicalWork } from './physical-work.js';
import { startRequestAbortLifecycle } from './request-abort-lifecycle.js';
import { waitWithinAbort } from './abort-boundary.js';

/** One directory query at a time per peer. Its lifetime is independent of the dial lock. */
export class PooledPeerDiscovery {
  private readonly pending = new Map<string, Promise<void>>();

  async open<T>(peer: string, signal: AbortSignal, budgetMs: number, owner: PhysicalWork,
    prime: (peer: string, options: { signal?: AbortSignal }) => Promise<void>, dial: () => Promise<T>): Promise<T> {
    const existing = this.pending.get(peer);
    if (existing) {
      owner.track(existing);
      return dial();
    }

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
      try { return await dial(); }
      catch (error) {
        signal.throwIfAborted();
        if (ready !== null || !await waitWithinAbort(() => lookup.result, signal)) throw error;
        signal.throwIfAborted();
        return await dial();
      }
    } finally { done.abort(); }
  }
}
