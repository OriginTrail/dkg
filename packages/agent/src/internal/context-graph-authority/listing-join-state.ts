// SPDX-License-Identifier: Apache-2.0

import { type TripleStore, StorePriorityScheduler, withRetainedQueryReads } from '@origintrail-official/dkg-storage';
import { runBoundedOperation } from '../../bounded-operation.js';
import { approvalCandidate, readCandidate, APPROVED_METADATA_PENDING_JOIN_STATE, type JoinQueries, type ApprovedAgent } from './approved-member-metadata-pending.js';

type ListingOwner = JoinQueries & { readonly store?: TripleStore };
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
    const current = () => this.progress.get(key) === cursor;
    return {
      work,
      admit(item: T) {
        if (!current() || !firstWave) return;
        // Give a late first start one full turn, then yield to the next row.
        admitted++;
        if (queued && admitted === 1 && cursor.late !== item.row.id) cursor.late = item.row.id;
        else {
          cursor.next = work[(work.indexOf(item) + 1) % work.length]!.row.id;
          cursor.late = undefined;
        }
      },
      settle() { firstWave = false; },
      complete: () => { if (current()) this.progress.delete(key); },
    };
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
  private readonly admissions: ListingAdmissions;

  constructor(limit: number, private readonly owner: ListingOwner) {
    this.admissions = new ListingAdmissions(limit);
  }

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
    wallet: ApprovedAgent, rows: readonly Row[], caller: string, ms: number, scope = '',
  ) {
    const { owner } = this;
    const annotated: Enriched<Row>[] = rows.slice();
    const candidates = rows.flatMap((row, index) => {
      const approved = row.callerInvolved === false && approvalCandidate(wallet, row.id, caller);
      return approved ? [{ row, index, approved, pending: undefined as boolean | undefined }] : [];
    });
    if (!candidates.length) return { annotated, complete: true };

    // Rotate admission after an incomplete listing. Keep the output in input order.
    const key = caller.toLowerCase() + scope;
    const attempt = this.admissions.rotation.begin(key, candidates, this.admissions.slots.snapshot.normalInflight >= this.admissions.limit);
    const deadline = performance.now() + ms;
    try {
      await runBoundedOperation(signal => {
        const expired = () => signal.aborted || performance.now() >= deadline;
        const checkTime = () => { if (expired()) throw new Error('Join lookup budget expired'); };
        return this.process(attempt.work, signal, expired, async item => {
          try {
            const pending = await withRetainedQueryReads(owner.store, async () => {
              checkTime();
              try { return await readCandidate(owner, wallet, item.row.id, item.approved, signal, checkTime); }
              finally { attempt.settle(); }
            }, { signal, onAdmit: () => attempt.admit(item) });
            if (!expired()) item.pending = !!pending;
          } catch { /* Preserve other completed rows. */ }
        });
      }, { timeoutMs: ms, label: 'Context graph join state' });
    } catch { /* Timed-out reads retain their physical slots until retired. */ }

    for (const item of candidates) {
      if (approvalCandidate(wallet, item.row.id, caller) !== item.approved) item.pending = undefined;
      if (item.pending) annotated[item.index] = { ...item.row, joinState: APPROVED_METADATA_PENDING_JOIN_STATE };
    }
    const complete = candidates.every(item => item.pending !== undefined);
    if (complete) attempt.complete();
    return { annotated, complete };
  }
}

export function listingJoinStates(limit: number) {
  const listings = new WeakMap<ListingOwner, ListingJoinState>();
  return (owner: ListingOwner, wallet: ApprovedAgent) => {
    let listing = listings.get(owner);
    if (!listing) {
      listing = new ListingJoinState(limit, owner);
      listings.set(owner, listing);
    }
    // Wallet access belongs to the calling listing, even while queued.
    return <Row extends ListingRow>(rows: readonly Row[], caller: string, ms: number, scope?: string) =>
      listing.enrich(wallet, rows, caller, ms, scope);
  };
}
