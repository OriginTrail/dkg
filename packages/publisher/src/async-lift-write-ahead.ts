import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { ExecutionFailureEvidence } from './async-lift-execution-evidence.js';
import { StaleLiftJobClaimError } from './async-lift-publisher-types.js';
import type { PreBroadcastRecord } from './publisher.js';
import { canFenceLiftJobRecord } from './job-record-atomic-write.js';
import { isDefinitivePreAcceptanceSendFailure } from './async-lift-pre-acceptance.js';
import { isStoreOperationProvenNotStarted } from './promote-replay-safety.js';

type BeforeBroadcast = (record: PreBroadcastRecord) => Promise<void>;

/** The record of a transaction could not be made durable, so the transaction is not sent. */
export interface WriteAheadFailure { readonly error: unknown; readonly mayStillLand: boolean }

/**
 * What the failed writes of one write-ahead leave behind: the record's own error first, then that of the write
 * that takes it back. A write that started can still land over a later record, unless the store checks which
 * record it replaces. The error of such a write is reported before one that says nothing was started.
 */
export function writeAheadFailureOf(store: TripleStore, errors: readonly unknown[]): WriteAheadFailure {
  const open = canFenceLiftJobRecord(store) ? [] : errors.filter(error => !isStoreOperationProvenNotStarted(error));
  return { error: open[0] ?? errors[0], mayStillLand: open.length > 0 };
}

interface WriteAheadExecution<T> {
  /** Resolves with nothing once the record is durable. */
  readonly recordBeforeSend: (record: PreBroadcastRecord) => Promise<WriteAheadFailure | undefined>;
  readonly execute: (onBeforeBroadcast: BeforeBroadcast) => Promise<T>;
}
type PublishExecutionResult<T> =
  | { readonly kind: 'succeeded'; readonly value: T }
  | { readonly kind: 'failed'; readonly error: unknown; readonly evidence: ExecutionFailureEvidence };

/**
 * Own one execution's write-ahead and its positional no-send proof. The executor
 * must await this hook before sending. Retain even a rejected promise: repeated
 * hook calls cannot send after a failed write-ahead or pass an in-flight flush.
 * No state is exposed until execution returns, and claim loss remains control flow.
 * A returned failure becomes evidence here: the adapter and the classifiers see the store's own error.
 */
export async function executePublishWithWriteAhead<T>(input: WriteAheadExecution<T>): Promise<PublishExecutionResult<T>> {
  let recordedDurable = false;
  let mayStillLand = false;
  let writeAhead: Promise<void> | undefined;
  const onBeforeBroadcast: BeforeBroadcast = record => writeAhead ??= Promise.resolve().then(
    () => input.recordBeforeSend(record),
  ).then(failure => {
    if (failure) {
      mayStillLand = failure.mayStillLand;
      throw failure.error;
    }
    recordedDurable = true;
  });
  try {
    return { kind: 'succeeded', value: await input.execute(onBeforeBroadcast) };
  } catch (error) {
    if (error instanceof StaleLiftJobClaimError) throw error;
    return { kind: 'failed', error, evidence: { neverDispatched: !recordedDurable, mayStillLand } };
  }
}

type KnowledgeAssetVmPublishExecutionResult<T> =
  | { readonly kind: 'succeeded'; readonly value: T }
  | { readonly kind: 'ambiguousBroadcast' }
  | { readonly kind: 'terminalFailure'; readonly error: unknown; readonly evidence: ExecutionFailureEvidence };

/** A possibly accepted transaction stays broadcast until chain recovery proves its outcome. */
export async function executeKnowledgeAssetVmPublishWithWriteAhead<T>(
  input: WriteAheadExecution<T>,
): Promise<KnowledgeAssetVmPublishExecutionResult<T>> {
  const result = await executePublishWithWriteAhead(input);
  if (result.kind === 'succeeded') return result;
  if (!result.evidence.neverDispatched && !isDefinitivePreAcceptanceSendFailure(result.error)) {
    return { kind: 'ambiguousBroadcast' };
  }
  return { ...result, kind: 'terminalFailure' };
}
