// SPDX-License-Identifier: Apache-2.0
import type { DurableSyncDiagnostics } from '../dkg-agent-types.js';

export interface DurableSyncCounters extends DurableSyncDiagnostics {
  insertedTriples: number;
  deniedPhases: number;
}

export interface DurableSyncResult extends DurableSyncCounters {
  /** Explicit zero or multiple slices, separate from the final classification. */
  recoveryAttempts?: import('./catchup-attempt-totals.js').Counts;
  /** Local eligibility lookup failed after progress. No peer fault. */
  eligibilityFailed?: true;
  /**
   * True only when every requested Context Graph reached a verified terminal state.
   * Committed-prefix counters remain observable even when the whole run is incomplete.
   */
  complete: boolean;
  /** A local refusal has zero counters and carries no evidence of a peer response. */
  notAttempted?: true | 'durable-disabled' | 'catalog-authoritative';
}
