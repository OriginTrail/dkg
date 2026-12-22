// SPDX-License-Identifier: Apache-2.0

import { StorePriorityScheduler, withRetainedQueryReads } from '@origintrail-official/dkg-storage';
import { runBoundedOperation } from '../../bounded-operation.js';
import { approvalCandidate, readCandidate, APPROVED_METADATA_PENDING_JOIN_STATE, joinReads, type JoinQueries, type JoinReads } from './approved-member-metadata-pending.js';

type ListingRow = { readonly id: string; readonly callerInvolved?: boolean };
type Enriched<Row> = Row & { joinState?: typeof APPROVED_METADATA_PENDING_JOIN_STATE };

export class ListingJoinState {
  private readonly slots: StorePriorityScheduler;
  private readonly progress = new Map<string, { next: string; late?: string }>();

  constructor(private readonly limit: number) {
    this.slots = new StorePriorityScheduler({
      controlId: 'listing.join-reads', maxConcurrent: limit, queueLimits: limit,
      ackReservedSlots: 0, healthReservedSlots: 0, normalReservedSlots: 0, backgroundReservedSlots: 0,
    });
  }

  private async process<T>(items: readonly T[], signal: AbortSignal, expired: () => boolean, read: (item: T) => Promise<void>) {
    let next = 0;
    const consume = async () => {
      while (next < items.length && !expired()) {
        const item = items[next++]!;
        try {
          await this.slots.run('normal', 'join-state', () => expired() ? Promise.resolve() : read(item), signal);
        } catch { return; }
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
    const previous = this.progress.get(key);
    const next = previous?.next;
    const start = Math.max(0, candidates.findIndex(({ row }) => row.id === next));
    const work = candidates.slice(start).concat(candidates.slice(0, start));
    // Install the owner once. A late admission from an older listing cannot reclaim this cursor.
    this.progress.delete(key);
    if (this.progress.size >= 64) this.progress.delete(this.progress.keys().next().value!);
    const cursor = { next: work[0]!.row.id, late: previous?.late };
    this.progress.set(key, cursor);
    const deadline = performance.now() + ms;
    // Only advance for rows that actually enter the store, in the first
    // concurrent group. One late start may keep its place for a full turn,
    // but it must then yield to the next row even if the queue stays busy.
    let firstWave = true;
    let admitted = 0;
    const queued = this.slots.snapshot.normalInflight >= this.limit;
    try {
      await runBoundedOperation(signal => {
        const expired = () => signal.aborted || performance.now() >= deadline;
        const checkTime = () => { if (expired()) throw new Error('Join lookup budget expired'); };
        return this.process(work, signal, expired, async item => {
          try {
            const pending = await withRetainedQueryReads(owner.store, async () => {
              checkTime();
              if (firstWave) {
                admitted++;
                if (queued && admitted === 1 && cursor.late !== item.row.id) cursor.late = item.row.id;
                else {
                  cursor.next = work[admitted % work.length]!.row.id;
                  cursor.late = undefined;
                }
              }
              try { return await readCandidate(owner, item.row.id, item.approved, signal, checkTime); }
              finally { firstWave = false; }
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
    if (complete && this.progress.get(key) === cursor) this.progress.delete(key);
    return { annotated, complete };
  }
}

export function listingJoinStates(limit: number) {
  const listings = new WeakMap<JoinQueries, ReturnType<ListingJoinState['bind']>>();
  return (owner: JoinQueries) => {
    let listing = listings.get(owner);
    if (!listing) {
      listing = new ListingJoinState(limit).bind(joinReads(owner));
      listings.set(owner, listing);
    }
    return listing;
  };
}
