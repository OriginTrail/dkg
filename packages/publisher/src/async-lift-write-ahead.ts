import { findTripleStoreCapability, readGraphCapabilitiesOf, type ReadGraphCapableAdapter, type TripleStore } from '@origintrail-official/dkg-storage';
import { StaleLiftJobClaimError, type ExecutionFailureEvidence } from './async-lift-publisher-types.js';
import type { PreBroadcastRecord } from './publisher.js';
import { isDefinitivePreAcceptanceSendFailure } from './async-lift-pre-acceptance.js';
import { isStoreOperationProvenNotStarted } from './promote-replay-safety.js';

type BeforeBroadcast = (record: PreBroadcastRecord) => Promise<void>;

/** A record could not be made durable, and a write of this step, which failed with `cause`, may still land. */
export class WriteAheadUnsettledError extends Error {
  constructor(cause: unknown) {
    super('A write for a transaction that was not sent may still land', { cause });
    this.name = 'WriteAheadUnsettledError';
  }
}

/**
 * Can a write that failed with `error` still land after a later write was answered? Not if it never started, and
 * not in a store that applies updates one at a time, in the order they came (`serialUpdates`). A store that runs
 * them side by side can finish the older one last.
 *
 * This trusts the order of arrival, as the read graphs do. One later write can still overtake at the store's
 * door, so they wait for two in a row. A next attempt here also has at least two before it: the job's return to
 * the queue and its new claim. A request held up even longer on its way is not covered.
 */
export function mayLandAfterLaterWrites(store: TripleStore, error: unknown): boolean {
  const adapter = findTripleStoreCapability(store, (candidate): candidate is ReadGraphCapableAdapter =>
    readGraphCapabilitiesOf(candidate) !== undefined);
  return adapter?.readGraphCapabilities.serialUpdates !== true && !isStoreOperationProvenNotStarted(error);
}

interface WriteAheadExecution<T> {
  /** Rejects with a {@link WriteAheadUnsettledError} when one of its writes may still land. */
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
 * An unsettled write becomes evidence here: the adapter and the classifiers see the store's own error.
 */
export async function executePublishWithWriteAhead<T>(input: WriteAheadExecution<T>): Promise<PublishExecutionResult<T>> {
  let recordedDurable = false;
  let mayStillLand = false;
  let writeAhead: Promise<void> | undefined;
  const onBeforeBroadcast: BeforeBroadcast = record => writeAhead ??= Promise.resolve().then(
    () => input.recordBeforeSend(record),
  ).then(() => {
    recordedDurable = true;
  }, (error: unknown) => {
    if (!(error instanceof WriteAheadUnsettledError)) throw error;
    mayStillLand = true;
    throw error.cause;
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
