import { Logger, createOperationContext } from '@origintrail-official/dkg-core';
import { StaleLiftJobClaimError, type ExecutionFailureEvidence } from './async-lift-publisher-types.js';
import type { PreBroadcastRecord, PublishResult } from './publisher.js';
import { isDefinitivePreAcceptanceSendFailure } from './async-lift-pre-acceptance.js';

const log = new Logger('AsyncLiftPublisher');
type Confirmation = Pick<PublishResult, 'status' | 'onChainResult'>;
type VmOutcome =
  | { readonly kind: 'published'; readonly publishResult: Confirmation }
  | { readonly kind: 'detached' };

type BeforeBroadcast = (record: PreBroadcastRecord) => Promise<void>;
interface WriteAheadExecution<T> {
  readonly recordBeforeSend: BeforeBroadcast;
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
 */
async function executeWithWriteAhead<T>(input: WriteAheadExecution<T>): Promise<PublishExecutionResult<T>> {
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
