// SPDX-License-Identifier: Apache-2.0
import type { DurableSyncResult } from './durable-sync-result.js';
import type { SharedMemorySyncResult } from './shared-memory-diagnostics.js';

const counters = [
  'deferredBackpressure', 'fetchedMetaTriples', 'fetchedDataTriples', 'insertedMetaTriples',
  'insertedDataTriples', 'bytesReceived', 'resumedPhases', 'timedOutPhases', 'completedPhases',
  'checkpointAdvances', 'emptyResponses', 'failedPeers', 'failedPhases',
] as const satisfies readonly (keyof (DurableSyncResult | SharedMemorySyncResult))[];

type Plane = 'durable' | 'sharedMemory';
export type Counts = Partial<Record<typeof counters[number], number>> & { attempts: number };
export type CatchupAttemptTotals = Record<Plane, Counts>;

/** Record counters before a graph-owned run reduces slices to one peer verdict. */
export function addAttempts(row: Counts, answer: Partial<Counts>, count = 1): void {
  row.attempts += count;
  for (const key of counters) row[key] = (row[key] ?? 0) + (answer[key] ?? 0);
}

/**
 * Count physical answers before retaining evidence or deciding whether to retry.
 * Never add these to the verdict counters. A failed first attempt followed by a
 * clean response is a successful peer, with two attempts visible to operators.
 */
export function collectCatchupAttempts(diagnostics: { attemptTotals?: CatchupAttemptTotals }) {
  const totals: CatchupAttemptTotals = { durable: { attempts: 0 }, sharedMemory: { attempts: 0 } };
  return (plane: Plane, answer: (Partial<Counts> & { recoveryAttempts?: Counts }) | null) => {
    if (!answer) return;
    const row = totals[plane];
    const counted = answer.recoveryAttempts;
    addAttempts(row, counted ?? answer, counted?.attempts);
    // An admission refusal between slices is visible on the outcome alone.
    if (counted && answer.deferredBackpressure && !counted.deferredBackpressure) {
      row.deferredBackpressure = (row.deferredBackpressure ?? 0) + answer.deferredBackpressure;
    }
    // Keep the wire shape for ordinary jobs. Publish both planes when admission
    // pressure occurs, including work before the first yield and after the last.
    if (answer.deferredBackpressure || counted?.deferredBackpressure) diagnostics.attemptTotals = totals;
  };
}
