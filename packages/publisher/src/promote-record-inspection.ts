// SPDX-License-Identifier: Apache-2.0
import type { PromoteRecordInspection, PromoteWorkScheduler } from './async-promote-queue-types.js';

type Observer = PromoteWorkScheduler['onInspectionRequired'];
type Collect = (records: readonly PromoteRecordInspection[], coverage?: 'running' | 'active') => void;
type Lane = 'claim' | 'replay' | 'startup';

/** Keep evidence even when a later mutation rejects. Only delivery invokes user code. */
export class PromoteRecordInspections {
  private readonly reported = { startup: new Map<string, string>(), claim: new Map<string, string>(), replay: new Map<string, string>() };
  constructor(private readonly scheduler: () => PromoteWorkScheduler | undefined) {}

  resetClaims() { this.reported.claim.clear(); }

  async run<T>(lane: Lane, operation: (collect: Collect) => Promise<T>, observer?: Observer): Promise<T> {
    const records = new Map<string, PromoteRecordInspection>();
    let inspected = lane === 'replay';
    let broad = lane === 'replay';
    let complete = false;
    try {
      const value = await operation((batch, coverage) => {
        if (coverage === 'active') broad = true;
        inspected = true;
        for (const record of batch) records.set(record.subject, record);
      });
      // Only a completed scan of the whole lane may retire old reports.
      complete = broad;
      return value;
    } finally {
      // The operation owns the lock. All its holds have ended on both paths.
      if (inspected) this.deliver(lane, records, complete, observer);
    }
  }

  private deliver(lane: Lane, records: Map<string, PromoteRecordInspection>, complete: boolean, observer?: Observer) {
    let notify: Observer;
    try {
      const scheduler = this.scheduler();
      notify = observer ?? scheduler?.onInspectionRequired?.bind(scheduler);
    } catch { return; }
    if (!notify) return;
    if (lane === 'startup') this.reported.startup.clear();
    const previous = this.reported[lane];
    // A failed pass cannot establish that previously seen disputes are gone.
    const next = this.reported[lane] = complete ? new Map<string, string>() : new Map(previous);
    for (const [id, record] of records) {
      next.set(id, record.reason);
      if (previous.get(id) === record.reason) continue;
      try { void Promise.resolve(notify(record)).catch(() => {}); }
      catch { /* Diagnostic failure cannot replace the queue operation's result. */ }
    }
  }
}
