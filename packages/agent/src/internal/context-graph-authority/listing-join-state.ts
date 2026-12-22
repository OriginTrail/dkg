// SPDX-License-Identifier: Apache-2.0

import { StorePriorityScheduler, withRetainedQueryReads } from '@origintrail-official/dkg-storage';
import { runBoundedOperation } from '../../bounded-operation.js';
import { approvalCandidate, readCandidate, APPROVED_METADATA_PENDING_JOIN_STATE, joinReads, type JoinQueries, type JoinReads } from './approved-member-metadata-pending.js';

type ListingRow = { readonly id: string; readonly callerInvolved?: boolean };
type Enriched<Row> = Row & { joinState?: typeof APPROVED_METADATA_PENDING_JOIN_STATE };

export class ListingJoinState {
  private readonly slots: StorePriorityScheduler;
  private readonly progress = new Map<string, { next: string }>();

  constructor(private readonly limit: number) {
    this.slots = new StorePriorityScheduler({
      controlId: 'listing.join-reads', maxConcurrent: limit, queueLimits: limit,
      ackReservedSlots: 0, healthReservedSlots: 0, normalReservedSlots: 0, backgroundReservedSlots: 0,
    });
  }

  private async process<T>(items: readonly T[], signal: AbortSignal, read: (item: T, immediate: boolean) => Promise<void>) {
    let next = 0;
    // Only a slot available at the listing's start offers a full turn.
    // A queued admission that times out remains first for the next call.
    const available = this.limit - this.slots.snapshot.normalInflight;
    const consume = async () => {
      while (next < items.length && !signal.aborted) {
        const index = next++;
        try {
          await this.slots.run('normal', 'join-state', () => read(items[index]!, index < available), signal);
        } catch { return; } // Queue full or listing cancelled.
      }
    };
    await Promise.all(Array.from({ length: Math.min(items.length, this.limit) }, consume));
  }

  bind(owner: JoinReads) {
    return { enrich: <Row extends ListingRow>(rows: readonly Row[], caller: string, ms: number, scope?: string) =>
      this.enrich(owner, rows, caller, ms, scope) };
  }

  private async enrich<Row extends ListingRow>(
    owner: JoinReads, rows: readonly Row[], caller: string, ms: number, scope = '',
  ) {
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
      await runBoundedOperation(signal => this.process(work, signal, async (item, immediate) => {
        if (immediate) cursor.next = work[++admitted % work.length]!.row.id;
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
  return (owner: JoinQueries, getApprovedAgent: JoinReads['getApprovedAgent']) => {
    let listing = listings.get(owner);
    if (!listing) listings.set(owner, listing = new ListingJoinState(limit));
    const reads = joinReads(owner, getApprovedAgent);
    return listing.bind(reads);
  };
}
