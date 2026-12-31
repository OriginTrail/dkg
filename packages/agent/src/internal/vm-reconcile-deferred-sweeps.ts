// SPDX-License-Identifier: Apache-2.0
import type { ContextGraphReconcileResult } from '../vm-reconcile-service.js';

export type SweepSlice = {
  processed: number;
  /** Positions left out because their assets rest: there is nothing to do for them yet. */
  resting?: number;
  localAdmissionDeferred?: boolean;
  shouldContinueImmediately: boolean;
  staleTarget: boolean;
};

interface Stall {
  signature: string;
  repeats: number;
  retryAt: number;
}

/**
 * Per-runtime, bounded memory of stationary, fully scanned gaps. The ordinal
 * engine already spaces individual peer attempts, but revisiting every graph
 * still spends the store lane on the checks preceding those attempts.
 * Only automatic timer selection consults this history. No timer is armed.
 */
export class DeferredVmSweeps {
  private readonly stalls = new Map<string, Stall>();
  constructor(private readonly now = () => performance.now()) {}

  observe(pass: ContextGraphReconcileResult, slice: SweepSlice, refused: boolean): void {
    const key = pass.contextGraphId;
    const previous = this.stalls.get(key);
    this.clear(key);
    if (pass.source !== 'periodic' || pass.status !== 'pending' || !pass.attempted ||
        pass.watermarkAfter !== pass.watermarkBefore || pass.reconciledOrdinals !== 0 ||
        pass.unresolvedOrdinals === 0 || slice.processed + (slice.resting ?? 0) < pass.headOrdinal - pass.watermarkBefore ||
        slice.localAdmissionDeferred || slice.shouldContinueImmediately || slice.staleTarget || refused) return;
    // A changed binding, head or watermark gets the ordinary cadence again.
    const signature = [pass.onChainId, pass.headOrdinal, pass.watermarkBefore].join('/');
    const repeats = previous?.signature === signature ? Math.min(previous.repeats + 1, 3) : 0;
    // First miss costs no delay. Repeated misses wait 2, 4 and at most 5
    // minutes, keeping a safety net even when a node misses a chain event. One
    // that its chain index missed too shows with the hourly live asset count.
    const delay = [0, 120_000, 240_000, 300_000][repeats]!;
    if (this.stalls.size >= 1_024) this.clear(this.stalls.keys().next().value!);
    this.stalls.set(key, { signature, repeats, retryAt: this.now() + delay });
  }

  clear(key: string): void { this.stalls.delete(key); }

  due(keys: readonly string[]): readonly string[] {
    if (!this.stalls.size) return keys;
    const now = this.now();
    return keys.filter(key => (this.stalls.get(key)?.retryAt ?? 0) <= now);
  }
}
