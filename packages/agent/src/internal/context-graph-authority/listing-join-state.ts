// SPDX-License-Identifier: Apache-2.0

import { mapWithConcurrencyAbortAndDrain } from '../../map-with-concurrency.js';
import { runBoundedOperation } from '../../bounded-operation.js';
import { approvalCandidate, readCandidate, APPROVED_METADATA_PENDING_JOIN_STATE, joinReads, type JoinQueries, type JoinReads } from './approved-member-metadata-pending.js';

class JoinReadSlots {
  constructor(private readonly limit: number) {}

  private active = 0;
  private readonly waiting = new Set<() => void>();

  async run<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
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

  constructor(private readonly queries: JoinQueries, private readonly limit: number) {
    this.slots = new JoinReadSlots(limit);
  }

  async enrich<Row extends ListingRow>(
    rows: readonly Row[], caller: string, ms: number, getApprovedAgent: JoinReads['getApprovedAgent'], scope = '',
  ) {
    const owner = joinReads(this.queries, getApprovedAgent);
    const annotated: Enriched<Row>[] = rows.slice();
    const candidates = rows.flatMap((row, index) => {
      const approved = row.callerInvolved === false && approvalCandidate(owner, row.id, caller);
      return approved ? [{ row, index, approved, admitted: false, pending: undefined as boolean | undefined }] : [];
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
    try {
      await runBoundedOperation(signal => mapWithConcurrencyAbortAndDrain(work, this.limit, async (item, i) => {
        if (signal.aborted) return;
        try {
          const pending = await this.slots.run(signal, () => {
            item.admitted = true;
            cursor.next = work[(i + 1) % work.length]!.row.id;
            return readCandidate(owner, item.row.id, item.approved, signal, true);
          });
          if (!signal.aborted) item.pending = !!pending;
        } catch { /* Preserve other completed rows. */ }
      }, signal), { timeoutMs: ms, label: 'Context graph join state' });
    } catch { /* Timed-out reads retain their physical slots until retired. */ }

    for (const item of candidates) {
      if (approvalCandidate(owner, item.row.id, caller) !== item.approved) item.pending = undefined;
      if (item.pending) annotated[item.index] = { ...item.row, joinState: APPROVED_METADATA_PENDING_JOIN_STATE };
    }
    // Prioritize work never started, then rotate among unfinished reads. A
    // permanently slow first graph must not take the first turn on every pass.
    const nextAttempt = work.find(item => !item.admitted)
      ?? work.find((item, i) => i > 0 && item.pending === undefined)
      ?? work.find(item => item.pending === undefined);
    const complete = !nextAttempt;
    if (nextAttempt) cursor.next = nextAttempt.row.id;
    else if (this.progress.get(key) === cursor) this.progress.delete(key);
    return { annotated, complete };
  }
}

export function listingJoinStates(limit: number) {
  const listings = new WeakMap<JoinQueries, ListingJoinState>();
  return (owner: JoinQueries): ListingJoinState => {
    let listing = listings.get(owner);
    if (!listing) listings.set(owner, listing = new ListingJoinState(owner, limit));
    return listing;
  };
}
