// SPDX-License-Identifier: Apache-2.0
import type { PromoteRecordInspection, PromoteInspectionObserver } from './async-promote-queue-types.js';

const sources = { startup: 'recoverOnStartup', claim: 'claimNext', replay: 'recoverPostCommitFailures' } as const;
export interface InspectionScan {
  collect(records: readonly PromoteRecordInspection[], coverage: 'running' | 'active' | 'replay-page' | 'replay-complete'): void;
}
type Alert = { reason: string };
type Lane = 'claim' | 'replay' | 'startup';

/** Keep evidence even when a later mutation rejects. Only delivery invokes user code. */
export class PromoteRecordInspections {
  private readonly history = new WeakMap<PromoteInspectionObserver, Partial<Record<Lane, Map<string, Alert>>>>();

  async run<T>(lane: Lane, operation: (scan: InspectionScan) => Promise<T>, observer?: PromoteInspectionObserver): Promise<T> {
    const records = new Map<string, PromoteRecordInspection>();
    let complete = false;
    let succeeded = false;
    try {
      const value = await operation({
        collect(batch, coverage) {
          for (const record of batch) records.set(record.subject, record);
          // A running-only poll cannot clear earlier queued diagnostics.
          if (coverage === 'active' || coverage === 'replay-complete'
            || (coverage === 'running' && lane === 'startup')) complete = true;
        },
      });
      succeeded = true;
      return value;
    } finally {
      this.deliver(lane, records, succeeded && complete, observer);
    }
  }

  private deliver(lane: Lane, records: Map<string, PromoteRecordInspection>, complete: boolean, observer?: PromoteInspectionObserver) {
    if (!observer) return;
    const reports = this.history.get(observer) ?? {};
    this.history.set(observer, reports);
    const alerts = reports[lane] ??= new Map<string, Alert>();
    if (complete || lane === 'startup') {
      for (const id of alerts.keys()) if (lane === 'startup' || !records.has(id)) alerts.delete(id);
    }
    for (const [id, record] of records) {
      if (alerts.get(id)?.reason === record.reason) continue;
      // Reserve pending delivery without awaiting user code. A late failure may
      // release only this attempt, never a replacement for a newer dispute.
      const delivery = { reason: record.reason };
      alerts.set(id, delivery);
      const failed = () => { if (alerts.get(id) === delivery) alerts.delete(id); };
      try { void Promise.resolve(observer(record, sources[lane])).catch(failed); }
      catch { failed(); }
    }
  }
}
