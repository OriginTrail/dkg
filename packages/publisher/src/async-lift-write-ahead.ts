import { StaleLiftJobClaimError, type ExecutionFailureEvidence } from './async-lift-publisher-types.js';
import type { PreBroadcastRecord } from './publisher.js';
import { isDefinitivePreAcceptanceSendFailure } from './async-lift-pre-acceptance.js';

type BeforeBroadcast = (record: PreBroadcastRecord) => Promise<void>;

/** A record could not be made durable, and taking it back failed too, with `cause`. That write may still land. */
export class WriteAheadRollbackError extends Error {
  constructor(cause: unknown) {
    super('Could not take back the record of a transaction that was not sent', { cause });
    this.name = 'WriteAheadRollbackError';
  }
}

interface WriteAheadExecution<T> {
  /** Rejects with a {@link WriteAheadRollbackError} when it could not take a failed record back. */
  readonly recordBeforeSend: (record: PreBroadcastRecord) => Promise<void>;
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
 * A failed rollback becomes evidence here: the adapter and the classifiers see the store's own error.
 */
export async function executePublishWithWriteAhead<T>(input: WriteAheadExecution<T>): Promise<PublishExecutionResult<T>> {
  let recordedDurable = false;
  let rollbackFailed = false;
  let writeAhead: Promise<void> | undefined;
  const onBeforeBroadcast: BeforeBroadcast = record => writeAhead ??= Promise.resolve().then(
    () => input.recordBeforeSend(record),
  ).then(() => {
    recordedDurable = true;
  }, (error: unknown) => {
    if (!(error instanceof WriteAheadRollbackError)) throw error;
    rollbackFailed = true;
    throw error.cause;
  });
  try {
    return { kind: 'succeeded', value: await input.execute(onBeforeBroadcast) };
  } catch (error) {
    if (error instanceof StaleLiftJobClaimError) throw error;
    return { kind: 'failed', error, evidence: { neverDispatched: !recordedDurable, rollbackFailed } };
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
