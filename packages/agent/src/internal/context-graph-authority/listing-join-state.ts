// SPDX-License-Identifier: Apache-2.0

import { withWorkerReadDrain, type WorkerReadDrain } from '@origintrail-official/dkg-storage';
import { mapWithConcurrencyAbortAndDrain } from '../../map-with-concurrency.js';
import { runBoundedOperation } from '../../bounded-operation.js';
import { approvalCandidate, readCandidate, APPROVED_METADATA_PENDING_JOIN_STATE, type JoinReads } from './approved-member-metadata-pending.js';

class JoinReadSlots {
  constructor(private readonly limit: number) {}

  private active = 0;
  private readonly waiting = new Set<() => void>();

  async run<T>(signal: AbortSignal, work: (tracker: WorkerReadDrain) => Promise<T>): Promise<T> {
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
      return await withWorkerReadDrain(work);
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
  private readonly progress = new Map<string, { next: string; pass: symbol }>();

  constructor(private readonly owner: JoinReads, private readonly limit: number) {
    this.slots = new JoinReadSlots(limit);
  }

  async enrich<Row extends ListingRow>(
    rows: readonly Row[], caller: string, ms: number, scope = '',
  ) {
    const annotated: Enriched<Row>[] = rows.slice();
    const candidates = rows.flatMap((row, index) => {
      const approved = row.callerInvolved === false && approvalCandidate(this.owner, row.id, caller);
      return approved ? [{ row, index, approved }] : [];
    });
    if (!candidates.length) return { annotated, complete: true };

    // Rotate admission after an incomplete listing. Keep the output in input order.
    const key = caller.toLowerCase() + scope;
    const pass = Symbol();
    const next = this.progress.get(key)?.next;
    const start = Math.max(0, candidates.findIndex(({ row }) => row.id === next));
    const work = candidates.slice(start).concat(candidates.slice(0, start));
    const done = new Map<number, boolean>();
    const admitted = new Set<number>();
    try {
      await runBoundedOperation(signal => mapWithConcurrencyAbortAndDrain(work, this.limit, async ({ row, index, approved }, i) => {
        if (signal.aborted) return;
        try {
          const pending = await this.slots.run(signal, tracker => {
            admitted.add(index);
            // Limit retained caller/filter cursors. Later admissions supersede older passes.
            this.progress.delete(key);
            if (this.progress.size >= 64) this.progress.delete(this.progress.keys().next().value!);
            this.progress.set(key, { next: work[(i + 1) % work.length]!.row.id, pass });
            return readCandidate(this.owner, row.id, approved, signal, tracker);
          });
          if (!signal.aborted) done.set(index, !!pending);
        } catch { /* Preserve other completed rows. */ }
      }, signal), { timeoutMs: ms, label: 'Context graph join state' });
    } catch { /* Timed-out reads retain their physical slots until retired. */ }

    let complete = true;
    for (const { row, index, approved } of candidates) {
      if (!done.has(index) || approvalCandidate(this.owner, row.id, caller) !== approved) complete = false;
      else if (done.get(index)) annotated[index] = { ...row, joinState: APPROVED_METADATA_PENDING_JOIN_STATE };
    }
    if (this.progress.get(key)?.pass === pass) {
      if (complete) this.progress.delete(key);
      else {
        const unfinished = work.find(item => !admitted.has(item.index)) ?? work.find(item => !done.has(item.index));
        if (unfinished) this.progress.set(key, { next: unfinished.row.id, pass });
      }
    }
    return { annotated, complete };
  }
}

export function listingJoinStates(limit: number) {
  const listings = new WeakMap<JoinReads, ListingJoinState>();
  return (owner: JoinReads): ListingJoinState => {
    let listing = listings.get(owner);
    if (!listing) listings.set(owner, listing = new ListingJoinState(owner, limit));
    return listing;
  };
}
