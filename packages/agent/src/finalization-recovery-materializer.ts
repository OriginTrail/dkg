// SPDX-License-Identifier: Apache-2.0
import type { ParsedGraphScopedFinalization, VerifiedGraphScopedFinalizationEvidence } from './finalization-graph-envelope.js';
import type { FinalizationRecoveryEntry } from './finalization-recovery-store.js';
import type { ExactVerifiedMemoryCopy, ExactVerifiedMemoryCopyQuery } from './finalization-recovery-verified-memory.js';
import type {
  FinalizationRecoveryPreparedMaterialization, FinalizationRecoveryLiveInput, FinalizationRecoveryApplyOutcome,
  FinalizationRecoveryReplayInput, FinalizationRecoveryReplayMaterializationOutcome, FinalizationRecoveryInvalidationOutcome,
} from './finalization-recovery.js';

export interface FinalizationRecoveryMaterializer<
  Prepared extends FinalizationRecoveryPreparedMaterialization,
> {
  /** Scope shared VM evidence to this replay only; live arrivals and later retries read afresh. */
  forReplay(query: ExactVerifiedMemoryCopyQuery): Pick<FinalizationRecoveryMaterializer<Prepared>,
    'prepare' | 'recoverVerifiedEvidence' | 'findExactVerifiedMemoryCopy'>;
  prepare(input: FinalizationRecoveryLiveInput): Promise<Prepared | undefined>;
  apply(input: {
    prepared: Prepared;
    blockNumber: number;
    txIndex: number;
    authorAddress?: string;
  }): Promise<FinalizationRecoveryApplyOutcome>;
  replayVerified(input: {
    replay: FinalizationRecoveryReplayInput;
    entry: FinalizationRecoveryEntry;
    candidate: ParsedGraphScopedFinalization;
    evidence: VerifiedGraphScopedFinalizationEvidence;
  }): Promise<FinalizationRecoveryReplayMaterializationOutcome>;
  recoverVerifiedEvidence(input: {
    replay: FinalizationRecoveryReplayInput;
    entry: FinalizationRecoveryEntry;
    candidate: ParsedGraphScopedFinalization;
  }): Promise<VerifiedGraphScopedFinalizationEvidence | undefined>;
  invalidateVerified(input: {
    entry: FinalizationRecoveryEntry;
    candidate: ParsedGraphScopedFinalization;
    evidence: VerifiedGraphScopedFinalizationEvidence;
    reason: string;
  }): Promise<FinalizationRecoveryInvalidationOutcome>;
  /** How Verified Memory holds this exact assertion, verified against `merkleRoot`, if it does. */
  findExactVerifiedMemoryCopy(query: ExactVerifiedMemoryCopyQuery): Promise<ExactVerifiedMemoryCopy | undefined>;
  isRetryableError(error: unknown): boolean;
}

