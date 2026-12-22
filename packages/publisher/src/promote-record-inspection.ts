// SPDX-License-Identifier: Apache-2.0
import type { PromoteRecordInspection, PromoteInspectionObserver } from './async-promote-queue-types.js';

const sources = { startup: 'recoverOnStartup', claim: 'claimNext', replay: 'recoverPostCommitFailures' } as const;
type Collect = (records: readonly PromoteRecordInspection[], coverage: 'partial' | 'complete') => void;
type Lane = 'claim' | 'replay' | 'startup';

/** Keep evidence even when a later mutation rejects. Only delivery invokes user code. */
export class PromoteRecordInspections {
  private readonly history = new WeakMap<PromoteInspectionObserver, Partial<Record<Lane, Map<string, string>>>>();

  async run<T>(lane: Lane, operation: (collect: Collect) => Promise<T>, observer?: PromoteInspectionObserver): Promise<T> {
    const records = new Map<string, PromoteRecordInspection>();
    let coverage: 'partial' | 'complete' | undefined;
    let succeeded = false;
    try {
      const value = await operation((batch, scope) => {
        if (coverage !== 'complete') coverage = scope;
        for (const record of batch) records.set(record.subject, record);
      });
      succeeded = true;
      return value;
    } finally {
      if (coverage) this.deliver(lane, records, succeeded && coverage === 'complete', observer);
    }
  }

  private deliver(lane: Lane, records: Map<string, PromoteRecordInspection>, complete: boolean, observer?: PromoteInspectionObserver) {
    if (!observer) return;
    const reports = this.history.get(observer) ?? {};
    this.history.set(observer, reports);
    const previous = lane === 'startup' ? undefined : reports[lane];
    // A failed pass cannot establish that previously seen disputes are gone.
    const next = reports[lane] = complete ? new Map<string, string>() : new Map(previous);
    for (const [id, record] of records) {
      next.set(id, record.reason);
      if (previous?.get(id) === record.reason) continue;
      try { void Promise.resolve(observer(record, sources[lane])).catch(() => {}); }
      catch { /* Diagnostic failure cannot replace the queue operation's result. */ }
    }
  }
}
