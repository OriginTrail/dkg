// SPDX-License-Identifier: Apache-2.0
import type { ParsedGraphScopedFinalization, VerifiedGraphScopedFinalizationEvidence } from './finalization-graph-envelope.js';
import type { FinalizationRecoveryEntry } from './finalization-recovery-store.js';
import type { ExactVerifiedMemoryCopy } from './finalization-recovery-verified-memory.js';
import type {
  FinalizationRecoveryPreparedMaterialization, FinalizationRecoveryLiveInput, FinalizationRecoveryApplyOutcome,
  FinalizationRecoveryReplayInput, FinalizationRecoveryReplayMaterializationOutcome, FinalizationRecoveryInvalidationOutcome,
} from './finalization-recovery.js';

export interface FinalizationRecoveryMaterializer<
  Prepared extends FinalizationRecoveryPreparedMaterialization,
> {
  /** Scope shared VM evidence to this replay only; live arrivals and later retries read afresh. */
  forReplay(context: FinalizationReplayContext): FinalizationReplayMaterializer<Prepared>;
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
  invalidateVerified(input: {
    entry: FinalizationRecoveryEntry;
    candidate: ParsedGraphScopedFinalization;
    evidence: VerifiedGraphScopedFinalizationEvidence;
    reason: string;
  }): Promise<FinalizationRecoveryInvalidationOutcome>;
  isRetryableError(error: unknown): boolean;
}

/** Immutable replay identity, bound once before any VM observation. */
export interface FinalizationReplayContext {
  readonly replay: FinalizationRecoveryReplayInput;
  readonly entry: FinalizationRecoveryEntry;
  readonly input: FinalizationRecoveryLiveInput;
}

/** Decisions sharing the exact VM observation captured for one replay attempt. */
export interface FinalizationReplayMaterializer<Prepared extends FinalizationRecoveryPreparedMaterialization> {
  prepare(): Promise<Prepared | undefined>;
  recoverVerifiedEvidence(): Promise<VerifiedGraphScopedFinalizationEvidence | undefined>;
  findExactVerifiedMemoryCopy(): Promise<ExactVerifiedMemoryCopy | undefined>;
}

/** One publisher-precedence policy shared by live recovery and bound replay preparation. */
export function finalizationPreparationInput(
  input: FinalizationRecoveryLiveInput,
  entry?: Pick<FinalizationRecoveryEntry, 'trustedPublisherPeerId'>,
): FinalizationRecoveryLiveInput {
  return entry?.trustedPublisherPeerId ? { ...input, sourcePeerId: entry.trustedPublisherPeerId } : input;
}

export function replayMaterializationInput(
  entry: FinalizationRecoveryEntry, candidate: ParsedGraphScopedFinalization,
): FinalizationRecoveryLiveInput {
  return finalizationPreparationInput({ rawMessage: entry.rawMessage, contextGraphId: entry.contextGraphId,
    candidate, ...(entry.sourcePeerId ? { sourcePeerId: entry.sourcePeerId } : {}) }, entry);
}
