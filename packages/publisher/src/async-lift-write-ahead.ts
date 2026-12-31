import { Logger, createOperationContext } from '@origintrail-official/dkg-core';
import { StaleLiftJobClaimError, type ExecutionFailureEvidence } from './async-lift-publisher-types.js';
import type { PreBroadcastRecord, PublishResult } from './publisher.js';
import { isDefinitivePreAcceptanceSendFailure } from './async-lift-pre-acceptance.js';

const log = new Logger('AsyncLiftPublisher');
type PublicationOutcome =
  | { readonly kind: 'published'; readonly publishResult: Pick<PublishResult, 'status' | 'onChainResult'> }
  | { readonly kind: 'detached' };

type BeforeBroadcast = (record: PreBroadcastRecord) => Promise<void>;
interface WriteAheadExecution<T> {
  readonly recordBeforeSend: BeforeBroadcast;
  readonly execute: (onBeforeBroadcast: BeforeBroadcast) => Promise<T>;
}
type WriteAheadSuccess<T> = { readonly kind: 'succeeded'; readonly value: T };
type PublishExecutionResult<T> =
  | WriteAheadSuccess<T>
  | { readonly kind: 'failed'; readonly error: unknown; readonly evidence: ExecutionFailureEvidence };

/**
 * Own one execution's write-ahead and its positional no-send proof. The executor
 * must await this hook before sending. Retain even a rejected promise: repeated
 * hook calls cannot send after a failed write-ahead or pass an in-flight flush.
 * No state is exposed until execution returns, and claim loss remains control flow.
 */
export async function executePublishWithWriteAhead<T extends PublicationOutcome>(input: WriteAheadExecution<T>): Promise<PublishExecutionResult<T>> {
  let recordedDurable = false;
  let writeAhead: Promise<void> | undefined;
  const onBeforeBroadcast: BeforeBroadcast = record => writeAhead ??= Promise.resolve().then(() => input.recordBeforeSend(record)).then(() => {
    recordedDurable = true;
  });
  let value: T;
  try {
    value = await input.execute(onBeforeBroadcast);
  } catch (error) {
    if (error instanceof StaleLiftJobClaimError) throw error;
    return { kind: 'failed', error, evidence: { neverDispatched: !recordedDurable } };
  }
  // Diagnostics must never turn a
  // confirmed publication into a retry or warn about a detached attempt.
  if (!recordedDurable) {
    try {
      const result = value.kind === 'published' ? value.publishResult : undefined;
      if (result?.status === 'confirmed' && result.onChainResult?.txHash) {
        log.warn(createOperationContext('publish'), 'Executor confirmed a transaction without a durable onBeforeBroadcast record');
      }
    } catch { /* observational only */ }
  }
  return { kind: 'succeeded', value };
}

type KnowledgeAssetVmPublishExecutionResult<T> =
  | WriteAheadSuccess<T>
  | { readonly kind: 'ambiguousBroadcast' }
  | { readonly kind: 'terminalFailure'; readonly error: unknown; readonly evidence: ExecutionFailureEvidence };

/** A possibly accepted transaction stays broadcast until chain recovery proves its outcome. */
export async function executeKnowledgeAssetVmPublishWithWriteAhead<T extends PublicationOutcome>(
  input: WriteAheadExecution<T>,
): Promise<KnowledgeAssetVmPublishExecutionResult<T>> {
  const result = await executePublishWithWriteAhead(input);
  if (result.kind === 'succeeded') return result;
  if (!result.evidence.neverDispatched && !isDefinitivePreAcceptanceSendFailure(result.error)) {
    return { kind: 'ambiguousBroadcast' };
  }
  return { ...result, kind: 'terminalFailure' };
}
