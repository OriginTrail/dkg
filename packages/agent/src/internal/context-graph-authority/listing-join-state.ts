// SPDX-License-Identifier: Apache-2.0

import { withWorkerReadDrain } from '@origintrail-official/dkg-storage';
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
      return await withWorkerReadDrain(signal, work);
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

/** Share one deadline for queuing and both reads. Only complete answers can be cached. */
export async function readCallerJoinState<Row extends ListingRow>(
  owner: JoinReads & { callerJoinSlots?: JoinReadSlots }, approvals: ReadonlyMap<string, string>, row: Row, caller: string,
  budget: { ms: number; concurrency: number },
): Promise<{ row: Enriched<Row>; available: boolean }> {
  if (row.callerInvolved !== false) return { row, available: true };
  const candidate = () => approvalCandidate(approvals, row.id, caller);
  const approved = candidate();
  if (!approved) return { row, available: true };
  if (budget.ms <= 0) return { row, available: false };
  const gate = owner.callerJoinSlots ??= new JoinReadSlots(budget.concurrency);
  try {
    const pending = await runBoundedOperation(signal =>
      gate.run(signal, async () => {
        if (candidate() !== approved) throw new Error('Approval changed before join read');
        return readCandidate(owner, row.id, approved, signal);
      }),
    { timeoutMs: budget.ms, label: 'Context graph join state' });
    if (candidate() !== approved) return { row, available: false };
    return { row: pending ? { ...row, joinState: APPROVED_METADATA_PENDING_JOIN_STATE } : row, available: true };
  } catch {
    return { row, available: false };
  }
}
