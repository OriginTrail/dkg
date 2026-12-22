// SPDX-License-Identifier: Apache-2.0

import { withWorkerReadDrain } from '@origintrail-official/dkg-storage';
import { mapWithConcurrency } from '../../map-with-concurrency.js';
import { runBoundedOperation } from '../../bounded-operation.js';
import { approvalCandidate, readCandidate, APPROVED_METADATA_PENDING_JOIN_STATE, type JoinReads } from './approved-member-metadata-pending.js';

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
  private next = 0;

  constructor(private readonly owner: JoinReads, private readonly limit: number) {
    this.slots = new JoinReadSlots(limit);
  }

  async enrich<Row extends ListingRow>(
    approvals: ReadonlyMap<string, string>, rows: readonly Row[], caller: string, ms: number,
  ) {
    const annotated: Enriched<Row>[] = rows.slice();
    const candidates = rows.flatMap((row, index) => {
      const approved = row.callerInvolved === false && approvalCandidate(approvals, row.id, caller);
      return approved ? [{ row, index, approved }] : [];
    });
    if (!candidates.length) return { annotated, complete: true };

    // Rotate admission after an incomplete listing. Keep the output in input order.
    const start = this.next % candidates.length;
    const work = candidates.slice(start).concat(candidates.slice(0, start));
    const done = new Map<number, boolean>();
    let admitted = 0;
    try {
      await runBoundedOperation(signal => mapWithConcurrency(work, this.limit, async ({ row, index, approved }) => {
        if (signal.aborted) return;
        try {
          const pending = await this.slots.run(signal, async () => {
            if (approvalCandidate(approvals, row.id, caller) !== approved) throw new Error('Approval changed before join read');
            admitted++;
            return readCandidate(this.owner, row.id, approved, signal);
          });
          if (!signal.aborted) done.set(index, !!pending);
        } catch { /* Preserve other completed rows. */ }
      }), { timeoutMs: ms, label: 'Context graph join state' });
    } catch { /* Timed-out reads retain their physical slots until retired. */ }

    let complete = true;
    for (const { row, index, approved } of candidates) {
      if (!done.has(index) || approvalCandidate(approvals, row.id, caller) !== approved) complete = false;
      else if (done.get(index)) annotated[index] = { ...row, joinState: APPROVED_METADATA_PENDING_JOIN_STATE };
    }
    if (!complete && admitted) this.next = (start + admitted) % candidates.length;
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
