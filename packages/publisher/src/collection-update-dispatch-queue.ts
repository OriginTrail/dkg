import { isBackgroundStoreBusyFailure } from './chain-event-lane-scan-failures.js';
import type { NormalizedCollectionUpdateEvent } from './chain-event-boundary.js';
import type { OperationContext } from '@origintrail-official/dkg-core';

/** In-memory nudges are covered by the durable cursor until their callback settles. */
export class CollectionUpdateDispatchQueue {
  private readonly pending = new Map<string, { event: NormalizedCollectionUpdateEvent; context: OperationContext }>();
  private retryAt = 0;
  private failures = 0;
  private busyDeliveries = 0;
  storeBusyDispatches(): number { return this.busyDeliveries; }
  constructor(private readonly capacity = 2_048, private readonly retryMs = 60_000) {}

  record(key: string, event: NormalizedCollectionUpdateEvent, context: OperationContext): void {
    if (!Number.isSafeInteger(event.blockNumber) || event.blockNumber < 0) {
      throw new Error('Collection update requires a safe block number');
    }
    // Legacy unpositioned identities are unique only within their block.
    const pendingKey = `${event.blockNumber}:${key}`;
    if (this.pending.has(pendingKey)) return;
    if (this.pending.size >= this.capacity) throw new Error('Collection update dispatch queue is full');
    const data = { ...event.data };
    if (data.merkleRoot instanceof Uint8Array) data.merkleRoot = new Uint8Array(data.merkleRoot);
    this.pending.set(pendingKey, { event: { ...event, data }, context });
  }

  persistCeiling(): number | undefined {
    let ceiling: number | undefined;
    for (const { event } of this.pending.values()) {
      const before = Math.max(0, event.blockNumber - 1);
      ceiling = ceiling === undefined ? before : Math.min(ceiling, before);
    }
    return ceiling;
  }

  /** Called only after scans and cursor writes have released their horizon leases. */
  async drain(now: number, deliver: (event: NormalizedCollectionUpdateEvent, context: OperationContext) => Promise<void>,
    failed: (error: unknown, context: OperationContext, consecutive: number, storeBusy: boolean) => void, signal?: AbortSignal): Promise<void> {
    if (now < this.retryAt) return;
    for (const [key, entry] of this.pending) {
      signal?.throwIfAborted();
      try {
        await deliver(entry.event, entry.context);
        signal?.throwIfAborted();
      } catch (error) {
        if (signal?.aborted) signal.throwIfAborted();
        this.failures++;
        this.retryAt = now + Math.min(this.retryMs * 2 ** Math.min(this.failures - 1, 10), 300_000);
        const busy = isBackgroundStoreBusyFailure(error);
        if (busy) this.busyDeliveries++;
        failed(error, entry.context, this.failures, busy);
        return;
      }
      this.pending.delete(key);
      this.failures = 0;
    }
    this.retryAt = 0;
  }
}
