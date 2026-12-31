// SPDX-License-Identifier: Apache-2.0
import type { DurableManifestDigest } from './checkpoint/state.js';
import type { DurableSyncResult } from '../dkg-agent-types.js';
import type { FullRoundContinuation, MissingDurableAsset } from './requester/durable-data-holdings.js';
import type { DurableSyncAdmissionOutcome } from './requester/admission-boundary.js';

/** The exact generation and boundary refused by this slice, even after its checkpoint is cleared. */
export interface DurableResumeRejection {
  readonly manifestDigest: DurableManifestDigest;
  readonly offset: number;
}

/** Decisions from one graph round; retained META and confirmation caches are inputs. */
export type DurableRecoveryRoundDecision = {
  readonly resumeRejection?: DurableResumeRejection;
} & (
  | { readonly strategy: 'not-started' | 'held' | 'legacy' }
  | { readonly strategy: 'full'; readonly continuation: FullRoundContinuation }
  | { readonly strategy: 'exact-missing'; readonly batches: readonly (readonly MissingDurableAsset[])[];
    /** Assets the holdings check did not get to; `wait` when it made no headway and the graph is left as it is. */
    readonly unchecked?: { readonly assets: number; readonly wait: boolean } }
);

export interface DurableRecoveryRoundOutcome {
  readonly result: DurableSyncResult;
  readonly decision: DurableRecoveryRoundDecision;
}

/** A round as a caller of the agent's `runGraphOwnedDurableRecoveryRound` receives it: also whether local admission let it start. */
export interface DurableRecoverySlice extends DurableRecoveryRoundOutcome {
  readonly admission: DurableSyncAdmissionOutcome;
}
