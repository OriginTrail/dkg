// SPDX-License-Identifier: Apache-2.0

import { StorePriorityScheduler, withRetainedQueryReads } from '@origintrail-official/dkg-storage';
import { runBoundedOperation } from '../../bounded-operation.js';
import { approvalCandidate, readCandidate, APPROVED_METADATA_PENDING_JOIN_STATE, approvalReads, type JoinQueries, type JoinReads } from './approved-member-metadata-pending.js';

type ListingRow = { readonly id: string; readonly callerInvolved?: boolean };
type Enriched<Row> = Row & { joinState?: typeof APPROVED_METADATA_PENDING_JOIN_STATE };

type Cursor = { next: string; late?: string };
class ListingRotation {
  private readonly progress = new Map<string, Cursor>();

  begin<T extends { row: ListingRow }>(key: string, items: T[], queued: boolean) {
    const prior = this.progress.get(key);
    const start = Math.max(0, items.findIndex(({ row }) => row.id === prior?.next));
    const work = items.slice(start).concat(items.slice(0, start));
    this.progress.delete(key);
    if (this.progress.size >= 64) this.progress.delete(this.progress.keys().next().value!);
    const cursor: Cursor = { next: work[0]!.row.id, late: prior?.late };
    this.progress.set(key, cursor);
    let firstWave = true;
    let admitted = 0;
    const transition = (event: 'admit' | 'settle' | 'complete', item?: T) => {
      if (this.progress.get(key) !== cursor) return;
      if (event === 'complete') this.progress.delete(key);
      else if (event === 'settle') firstWave = false;
      else if (firstWave && item) {
        // Give a late first start one full turn, then yield to the next row.
        admitted++;
        if (queued && admitted === 1 && cursor.late !== item.row.id) cursor.late = item.row.id;
        else {
          cursor.next = work[admitted % work.length]!.row.id;
          cursor.late = undefined;
        }
      }
    };
    return { work, transition };
  }
}

class ListingAdmissions {
  readonly slots: StorePriorityScheduler;
  readonly rotation = new ListingRotation();

  constructor(readonly limit: number) {
    this.slots = new StorePriorityScheduler({
      controlId: 'listing.join-reads', maxConcurrent: limit, queueLimits: limit,
      ackReservedSlots: 0, healthReservedSlots: 0, normalReservedSlots: 0, backgroundReservedSlots: 0,
    });
  }

}

export class ListingJoinState {
  constructor(limit: number, private readonly owner: JoinReads, private readonly admissions = new ListingAdmissions(limit)) {}

  private async process<T>(items: readonly T[], signal: AbortSignal, expired: () => boolean, read: (item: T) => Promise<void>) {
    let next = 0;
    const consume = async () => {
      while (next < items.length && !expired()) {
        const item = items[next++]!;
        try {
          await this.admissions.slots.run('normal', 'join-state', () => expired() ? Promise.resolve() : read(item), signal);
        } catch { return; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(items.length, this.admissions.limit) }, consume));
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
    const { work, transition } = this.admissions.rotation.begin(key, candidates, this.admissions.slots.snapshot.normalInflight >= this.admissions.limit);
    const deadline = performance.now() + ms;
    try {
      await runBoundedOperation(signal => {
        const expired = () => signal.aborted || performance.now() >= deadline;
        const checkTime = () => { if (expired()) throw new Error('Join lookup budget expired'); };
        return this.process(work, signal, expired, async item => {
          try {
            const pending = await withRetainedQueryReads(owner.store, async () => {
              checkTime();
              transition('admit', item);
              try { return await readCandidate(owner, item.row.id, item.approved, signal, checkTime); }
              finally { transition('settle'); }
            }, { signal });
            if (!expired()) item.pending = !!pending;
          } catch { /* Preserve other completed rows. */ }
        });
      }, { timeoutMs: ms, label: 'Context graph join state' });
    } catch { /* Timed-out reads retain their physical slots until retired. */ }

    for (const item of candidates) {
      if (approvalCandidate(owner, item.row.id, caller) !== item.approved) item.pending = undefined;
      if (item.pending) annotated[item.index] = { ...item.row, joinState: APPROVED_METADATA_PENDING_JOIN_STATE };
    }
    const complete = candidates.every(item => item.pending !== undefined);
    if (complete) transition('complete');
    return { annotated, complete };
  }
}

export function listingJoinStates(limit: number) {
  const listings = new WeakMap<JoinQueries, ListingAdmissions>();
  return (owner: JoinQueries, approved: JoinReads['getApprovedAgent']) => {
    let listing = listings.get(owner);
    if (!listing) {
      listing = new ListingAdmissions(limit);
      listings.set(owner, listing);
    }
    return new ListingJoinState(limit, approvalReads(owner, approved), listing);
  };
}
