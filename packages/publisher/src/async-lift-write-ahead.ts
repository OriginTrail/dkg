import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { ExecutionFailureEvidence } from './async-lift-execution-evidence.js';
import { StaleLiftJobClaimError } from './async-lift-publisher-types.js';
import type { PreBroadcastRecord, PublishResult } from './publisher.js';
import { canFenceLiftJobRecord } from './job-record-atomic-write.js';
import { Logger, createOperationContext } from '@origintrail-official/dkg-core';
import { isDefinitivePreAcceptanceSendFailure } from './async-lift-pre-acceptance.js';
import { isStoreOperationProvenNotStarted } from './promote-replay-safety.js';

const log = new Logger('AsyncLiftPublisher');
type Confirmation = Pick<PublishResult, 'status' | 'onChainResult'>;
type VmOutcome =
  | { readonly kind: 'published'; readonly publishResult: Confirmation }
  | { readonly kind: 'detached' };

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
type WriteAheadSuccess<T> = { readonly kind: 'succeeded'; readonly value: T };
type PublishExecutionResult<T> =
  | (WriteAheadSuccess<T> & { readonly recordedDurable: boolean })
  | { readonly kind: 'failed'; readonly error: unknown; readonly evidence: ExecutionFailureEvidence };

/**
 * Own one execution's write-ahead and its positional no-send proof. The executor
 * must await this hook before sending. Retain even a rejected promise: repeated
 * hook calls cannot send after a failed write-ahead or pass an in-flight flush.
 * No state is exposed until execution returns, and claim loss remains control flow.
 * A returned failure becomes evidence here: the adapter and the classifiers see the store's own error.
 */
async function executeWithWriteAhead<T>(input: WriteAheadExecution<T>): Promise<PublishExecutionResult<T>> {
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
  let value: T;
  try {
    value = await input.execute(onBeforeBroadcast);
  } catch (error) {
    if (error instanceof StaleLiftJobClaimError) throw error;
    return { kind: 'failed', error, evidence: { neverDispatched: !recordedDurable, mayStillLand } };
  }
  return { kind: 'succeeded', value, recordedDurable };
}

// The two entry points keep their own success shapes. The generic
// write-ahead operation snapshots durability before any continuation.
function warnIfUnrecorded(recordedDurable: boolean, result: Confirmation): void {
  if (recordedDurable) return;
  try {
    if (result.status === 'confirmed' && result.onChainResult?.txHash) {
      log.warn(createOperationContext('publish'), 'Executor confirmed a transaction without a durable onBeforeBroadcast record');
    }
  } catch { /* observational only */ }
}

export async function executePublishWithWriteAhead<T extends Confirmation>(input: WriteAheadExecution<T>) {
  const result = await executeWithWriteAhead(input);
  if (result.kind === 'failed') return result;
  warnIfUnrecorded(result.recordedDurable, result.value);
  return { kind: 'succeeded' as const, value: result.value };
}

type KnowledgeAssetVmPublishExecutionResult<T> =
  | WriteAheadSuccess<T>
  | { readonly kind: 'ambiguousBroadcast' }
  | { readonly kind: 'terminalFailure'; readonly error: unknown; readonly evidence: ExecutionFailureEvidence };

/** A possibly accepted transaction stays broadcast until chain recovery proves its outcome. */
export async function executeKnowledgeAssetVmPublishWithWriteAhead<T extends VmOutcome>(
  input: WriteAheadExecution<T>,
): Promise<KnowledgeAssetVmPublishExecutionResult<T>> {
  const result = await executeWithWriteAhead(input);
  if (result.kind === 'succeeded') {
    const { value, recordedDurable } = result;
    if (value.kind === 'published') warnIfUnrecorded(recordedDurable, value.publishResult);
    return { kind: 'succeeded', value };
  }
  if (!result.evidence.neverDispatched && !isDefinitivePreAcceptanceSendFailure(result.error)) {
    return { kind: 'ambiguousBroadcast' };
  }
  return { ...result, kind: 'terminalFailure' };
}
