// SPDX-License-Identifier: Apache-2.0

import { withRetainedQueryReads } from '@origintrail-official/dkg-storage';
import { runBoundedOperation } from '../../bounded-operation.js';
import { approvalCandidate, readCandidate, APPROVED_METADATA_PENDING_JOIN_STATE, joinReads, type JoinQueries, type JoinReads } from './approved-member-metadata-pending.js';

class JoinReadSlots {
  constructor(private readonly limit: number) {}

  private active = 0;
  private readonly waiting = new Set<() => void>();

  async process<T>(items: readonly T[], signal: AbortSignal, read: (item: T) => Promise<void>) {
    let next = 0;
    const consume = async () => {
      while (next < items.length && !signal.aborted) {
        const item = items[next++]!;
        try { await this.run(signal, () => read(item)); }
        catch { return; } // No space to queue, or listing cancelled.
      }
    };
    await Promise.all(Array.from({ length: Math.min(items.length, this.limit) }, consume));
  }

  private async run<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.active < this.limit) this.active++;
    else {
      if (this.waiting.size >= this.limit) throw new Error('Join-state read queue full');
      await new Promise<void>((resolve, reject) => {
        const resume = () => {
          signal.removeEventListener('abort', cancel);
          resolve();
        };
        const cancel = () => {
          this.waiting.delete(resume);
          reject(signal.reason);
        };
        this.waiting.add(resume);
        signal.addEventListener('abort', cancel, { once: true });
      });
    }
    try {
      signal.throwIfAborted();
      return await work();
    } finally {
      const next = this.waiting.values().next().value;
      if (next) {
        this.waiting.delete(next);
        next();
      } else this.active--;
    }
  }
}

type ListingRow = { readonly id: string; readonly callerInvolved?: boolean };
type Enriched<Row> = Row & { joinState?: typeof APPROVED_METADATA_PENDING_JOIN_STATE };

export class ListingJoinState {
  private readonly slots: JoinReadSlots;
  private readonly progress = new Map<string, { next: string }>();

  constructor(private readonly owner: JoinReads, private readonly limit: number) {
    this.slots = new JoinReadSlots(limit);
  }

  async enrich<Row extends ListingRow>(
    rows: readonly Row[], caller: string, ms: number, scope = '',
  ) {
    const { owner } = this;
    const annotated: Enriched<Row>[] = rows.slice();
    const candidates = rows.flatMap((row, index) => {
      const approved = row.callerInvolved === false && approvalCandidate(owner, row.id, caller);
      return approved ? [{ row, index, approved, pending: undefined as boolean | undefined }] : [];
    });
    if (!candidates.length) return { annotated, complete: true };

    // Rotate admission after an incomplete listing. Keep the output in input order.
    const key = caller.toLowerCase() + scope;
    const next = this.progress.get(key)?.next;
    const start = Math.max(0, candidates.findIndex(({ row }) => row.id === next));
    const work = candidates.slice(start).concat(candidates.slice(0, start));
    // Install the owner once. A late admission from an older listing cannot reclaim this cursor.
    this.progress.delete(key);
    if (this.progress.size >= 64) this.progress.delete(this.progress.keys().next().value!);
    const cursor = { next: work[0]!.row.id };
    this.progress.set(key, cursor);
    // The first wave gets the full budget. Advancing by later, partial
    // waves can start the same unlucky row near the deadline forever.
    let admitted = 0;
    try {
      await runBoundedOperation(signal => this.slots.process(work, signal, async item => {
        if (admitted < this.limit) cursor.next = work[++admitted % work.length]!.row.id;
        try {
          const pending = await withRetainedQueryReads(owner.store,
            () => readCandidate(owner, item.row.id, item.approved, signal), { signal });
          if (!signal.aborted) item.pending = !!pending;
        } catch { /* Preserve other completed rows. */ }
      }), { timeoutMs: ms, label: 'Context graph join state' });
    } catch { /* Timed-out reads retain their physical slots until retired. */ }

    for (const item of candidates) {
      if (approvalCandidate(owner, item.row.id, caller) !== item.approved) item.pending = undefined;
      if (item.pending) annotated[item.index] = { ...item.row, joinState: APPROVED_METADATA_PENDING_JOIN_STATE };
    }
    const complete = candidates.every(item => item.pending !== undefined);
    if (complete && this.progress.get(key) === cursor) this.progress.delete(key);
    return { annotated, complete };
  }
}

export function listingJoinStates(limit: number) {
  const listings = new WeakMap<JoinQueries, ListingJoinState>();
  return (owner: JoinQueries): ListingJoinState => {
    let listing = listings.get(owner);
    if (!listing) listings.set(owner, listing = new ListingJoinState(joinReads(owner), limit));
    return listing;
  };
}
