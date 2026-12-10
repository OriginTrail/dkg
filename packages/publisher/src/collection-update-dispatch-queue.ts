import { isBackgroundStoreBusyFailure } from './chain-event-lane-scan-failures.js';
import type { NormalizedCollectionUpdateEvent } from './chain-event-boundary.js';
import type { OperationContext } from '@origintrail-official/dkg-core';

/** In-memory nudges are covered by the durable cursor until their callback settles. */
export class CollectionUpdateDispatchQueue {
  private readonly pending = new Map<string, { event: NormalizedCollectionUpdateEvent; context: OperationContext }>();
  private inFlightDrain: Promise<void> | undefined;
  private retryAt = 0;
  private failures = 0;
  private busyDeliveries = 0;
  storeBusyDispatches(): number { return this.busyDeliveries; }
  constructor(private readonly capacity = 2_048, private readonly retryMs = 60_000) {}

  record(key: string, event: NormalizedCollectionUpdateEvent, context: OperationContext): boolean {
    if (!Number.isSafeInteger(event.blockNumber) || event.blockNumber < 0) {
      throw new Error('Collection update requires a safe block number');
    }
    // Legacy unpositioned identities are unique only within their block.
    const pendingKey = `${event.blockNumber}:${key}`;
    if (this.pending.has(pendingKey)) return true;
    if (this.pending.size >= this.capacity) return false;
    const data = { ...event.data };
    if (data.merkleRoot instanceof Uint8Array) data.merkleRoot = new Uint8Array(data.merkleRoot);
    this.pending.set(pendingKey, { event: { ...event, data }, context });
    return true;
  }

  persistCeiling(): number | undefined {
    let ceiling: number | undefined;
    for (const { event } of this.pending.values()) {
      const before = Math.max(0, event.blockNumber - 1);
      ceiling = ceiling === undefined ? before : Math.min(ceiling, before);
    }
    return ceiling;
  }

  /** Keep every retained callback inside a subsequent canonical scan. */
  replayFromBlock(): number | undefined {
    const ceiling = this.persistCeiling();
    return ceiling === undefined ? undefined : ceiling + 1;
  }

  /** Absence is evidence only when the entire range and its lease were validated. */
  beginReplayScan(fromBlock: number, toBlock: number) {
    const unseen = new Map([...this.pending].filter(([, { event }]) =>
      event.blockNumber >= fromBlock && event.blockNumber <= toBlock));
    return {
      observe: (block: number, identity: string): void => { unseen.delete(`${block}:${identity}`); },
      complete: (): void => {
        for (const [key, entry] of unseen) {
          if (this.pending.get(key) !== entry) continue;
          this.pending.delete(key);
          this.retryAt = 0;
          this.failures = 0;
        }
      },
    };
  }

  async waitForIdle(): Promise<void> { await this.inFlightDrain; }

  /** Delivery is single-flight and independent of the poll interval. */
  drain(now: number, deliver: (event: NormalizedCollectionUpdateEvent, context: OperationContext) => Promise<void>,
    failed: (error: unknown, context: OperationContext, consecutive: number, storeBusy: boolean) => void,
    signal?: AbortSignal): Promise<void> {
    if (this.inFlightDrain) return this.inFlightDrain;
    const pending = this.deliverPending(now, deliver, failed, signal).finally(() => {
      if (this.inFlightDrain === pending) this.inFlightDrain = undefined;
    });
    this.inFlightDrain = pending;
    return pending;
  }

  /** Called only after scans and cursor writes have released their horizon leases. */
  private async deliverPending(now: number, deliver: (event: NormalizedCollectionUpdateEvent, context: OperationContext) => Promise<void>,
    failed: (error: unknown, context: OperationContext, consecutive: number, storeBusy: boolean) => void, signal?: AbortSignal): Promise<void> {
    if (now < this.retryAt) return;
    for (const [key, entry] of this.pending) {
      signal?.throwIfAborted();
      try {
        await deliver(entry.event, entry.context);
        signal?.throwIfAborted();
      } catch (error) {
        if (signal?.aborted) signal.throwIfAborted();
        // A complete canonical rescan may retire an orphan while its callback awaits.
        if (this.pending.get(key) !== entry) continue;
        this.failures++;
        this.retryAt = now + Math.min(this.retryMs * 2 ** Math.min(this.failures - 1, 10), 300_000);
        const busy = isBackgroundStoreBusyFailure(error);
        if (busy) this.busyDeliveries++;
        failed(error, entry.context, this.failures, busy);
        return;
      }
      if (this.pending.get(key) === entry) this.pending.delete(key);
      this.failures = 0;
    }
    this.retryAt = 0;
  }
}
