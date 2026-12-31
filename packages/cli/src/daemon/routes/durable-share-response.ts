import { isShareInventorySizeFailure, SHARE_INVENTORY_SIZE_DIAGNOSTIC } from '../share-inventory-limit.js';
import { PromoteStaleAdmissionError, PromoteJobConflictError, PromoteAdmissionUncertainError } from '@origintrail-official/dkg-publisher';
import { classifyAssertionError } from './knowledge-assets-error-mapping.js';
import { sanitizeRpcMessage } from '../http-utils.js';
import { formatPromoteMessage } from '../promote-stage-diagnostics.js';
import type { AssertionFailureResponse } from './assertion-failure-response.js';
import type { PromoteRecoveryContext } from './promote-recovery-response.js';
import { DurableShareFailure, shareJobStatusUrl } from './durable-share-failure.js';

/** Only observation metadata is public; never expose the queue claim or binding. */
function durableRecoveryDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof DurableShareFailure) || error.observation.state === 'unavailable') return {};
  const { state, jobId } = error.observation;
  return { recoveryJobId: jobId, recoveryState: state,
    recoveryStatusUrl: shareJobStatusUrl(jobId),
    ...(state === 'inspection-required' || state === 'completed' ? { retryable: false } : {}) };
}

/** Classify the original domain cause once; add observation only at this HTTP boundary. */
export interface SynchronousShareFailureDecision {
  response: AssertionFailureResponse;
  recovery: Record<string, unknown>;
  partialDisposition: 'respond' | 'accumulate';
  message: string;
}

export function classifySynchronousShareFailure(error: unknown, context: PromoteRecoveryContext): AssertionFailureResponse {
  return synchronousShareFailureDecision(error, context).response;
}

/** One original-cause classification owns both HTTP status and one-shot continuation. */
export function synchronousShareFailureDecision(error: unknown, context: PromoteRecoveryContext): SynchronousShareFailureDecision {
  const cause: any = error instanceof DurableShareFailure ? error.cause : error;
  let failure: AssertionFailureResponse;
  if (isShareInventorySizeFailure(cause)) {
    failure = { status: 500, body: {
      code: SHARE_INVENTORY_SIZE_DIAGNOSTIC.code,
      error: 'The node exceeded its signed share inventory size limit', retryable: false,
    } };
  } else if (cause instanceof PromoteStaleAdmissionError) {
    failure = { status: 409, body: { code: 'SHARE_ADMISSION_STALE', error: cause.message, retryable: false } };
  } else if (cause?.code === 'UNSEALED_SHARE_BLOCKED') {
    failure = { status: 409, body: { code: cause.code, error: cause.message, recovery: cause.recovery } };
  } else if (cause?.code === 'KA_NAMED_GRAPH_SHARE_UNSUPPORTED') {
    failure = { status: 409, body: { code: cause.code, error: cause.message,
      namedGraphs: Array.isArray(cause.namedGraphs) ? cause.namedGraphs : undefined } };
  } else {
    failure = classifyAssertionError(cause, context);
  }
  let partialDisposition: 'respond' | 'accumulate' = failure.partialDisposition === 'unavailable' ? 'respond' : 'accumulate';
  if (error instanceof DurableShareFailure) {
    const state = error.observation.state;
    const code = cause instanceof PromoteAdmissionUncertainError ? 'SHARE_ADMISSION_UNCERTAIN'
      : cause instanceof PromoteJobConflictError ? 'SHARE_OWNER_CONFLICT' : undefined;
    const body: Record<string, unknown> = { ...failure.body, ...(code ? { code } : {}) };
    switch (state) {
      case 'pending': case 'admission-unconfirmed': case 'unobserved': case 'unavailable':
        partialDisposition = 'respond';
        failure = { ...failure, status: 503, headers: { ...failure.headers, 'Retry-After': '1' },
          body: { ...body, code: body.code ?? (state === 'unavailable' ? 'SHARE_RECOVERY_UNAVAILABLE' : 'SHARE_RECOVERY_PENDING'),
            error: sanitizeRpcMessage(String(body.error ?? error.message)), retryable: true } };
        break;
      case 'inspection-required': case 'completed':
        failure = { ...failure, ...(cause instanceof PromoteJobConflictError ? { status: 409 } : {}), body };
        break;
      default: { const exhaustive: never = state; throw new Error(`Unknown recovery state: ${exhaustive}`); }
    }
  }
  const recovery = durableRecoveryDetails(error);
  return { response: { ...failure, body: { ...failure.body, ...recovery } }, recovery, partialDisposition,
    message: formatPromoteMessage(cause, sanitizeRpcMessage(error instanceof Error ? error.message : String(error))) };
}

export function partialDurableShareFailure(result: Record<string, unknown>, recovery: Record<string, unknown>, name: string) {
  return { created: true, ...result, ...recovery, partial: true,
    phase: 'swm-share', failedPhase: 'swm-share',
    retryAction: recovery.retryAction ?? 'retry_same_knowledge_asset', retryKnowledgeAssetName: name };
}
