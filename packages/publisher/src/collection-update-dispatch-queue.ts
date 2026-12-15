import { isBackgroundStoreBusyFailure } from './chain-event-lane-scan-failures.js';
import type { OwnedCollectionUpdatePayload } from './chain-event-boundary.js';
import type { OperationContext } from '@origintrail-official/dkg-core';

/** In-memory nudges are covered by the durable cursor until their callback settles. */
export class CollectionUpdateDispatchQueue {
  private readonly pending = new Map<string, { event: OwnedCollectionUpdatePayload; context: OperationContext; failures: number; retryAt: number }>();
  private inFlightDrain: Promise<void> | undefined;
  private pausedOn?: string;
  private busyDeliveries = 0;
  storeBusyDispatches(): number { return this.busyDeliveries; }
  constructor(private readonly capacity = 2_048, private readonly retryMs = 60_000) {}

  record(event: OwnedCollectionUpdatePayload, context: OperationContext): boolean {
    // Legacy unpositioned identities are unique only within their block.
    const pendingKey = `${event.blockNumber}:${event.replayKey}`;
    if (this.pending.has(pendingKey)) return true;
    if (this.pending.size >= this.capacity) return false;
    this.pending.set(pendingKey, { event, context, failures: 0, retryAt: 0 });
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

  resetPastHead(head: number): void {
    for (const [key, { event }] of this.pending) {
      if (event.blockNumber > head) this.retire(key);
    }
  }

  private retire(key: string): void {
    this.pending.delete(key);
    if (this.pausedOn === key) this.pausedOn = undefined;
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
          this.retire(key);
        }
      },
    };
  }

  async waitForIdle(): Promise<void> { await this.inFlightDrain; }

  /** Delivery is single-flight and independent of the poll interval. */
  drain(now: number, deliver: (event: OwnedCollectionUpdatePayload, context: OperationContext) => Promise<void>,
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
  private async deliverPending(now: number, deliver: (event: OwnedCollectionUpdatePayload, context: OperationContext) => Promise<void>,
    failed: (error: unknown, context: OperationContext, consecutive: number, storeBusy: boolean) => void, signal?: AbortSignal): Promise<void> {
    if (this.pausedOn && now < (this.pending.get(this.pausedOn)?.retryAt ?? 0)) return;
    this.pausedOn = undefined;
    for (const [key, entry] of this.pending) {
      signal?.throwIfAborted();
      if (now < entry.retryAt) continue;
      try {
        await deliver(entry.event, entry.context);
        signal?.throwIfAborted();
      } catch (error) {
        if (signal?.aborted) signal.throwIfAborted();
        // A complete canonical rescan may retire an orphan while its callback awaits.
        if (this.pending.get(key) !== entry) continue;
        entry.failures++;
        entry.retryAt = now + Math.min(this.retryMs * 2 ** Math.min(entry.failures - 1, 10), 300_000);
        const busy = isBackgroundStoreBusyFailure(error);
        if (busy) this.busyDeliveries++;
        failed(error, entry.context, entry.failures, busy);
        // A first failure may mean the whole store is busy. Pause once, then
        // isolate persistent failures so unrelated updates can make progress.
        if (entry.failures === 1) { this.pausedOn = key; return; }
        continue;
      }
      if (this.pending.get(key) === entry) this.retire(key);
    }
  }
}
