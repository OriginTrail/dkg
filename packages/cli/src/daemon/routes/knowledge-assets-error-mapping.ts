import { formatPromoteMessage } from '../promote-stage-diagnostics.js';
import { AsyncLiftJobConflictError, LiftJobPendingChainProofError, isKnowledgeAssetWorkspaceHeadCorruptError, isWorkspaceAgentEncryptionKeyMissingError, WORKSPACE_RECIPIENT_KEY_MISSING_CODE } from '@origintrail-official/dkg-publisher';
import { CATALOG_PUBLICATION_ADMISSION_CODE, isRetryableContextGraphAuthorityUnavailableError } from '@origintrail-official/dkg-agent';
import { classifyPromoteAdmissionError } from './promote-admission-response.js';
import { renderAssertionFailure, type AssertionFailureResponse } from './assertion-failure-response.js';
import {
  RECIPIENT_AUTHORITY_SITES,
  classifyPromoteRecoveryError,
  type PromoteRecoveryContext,
} from './promote-recovery-response.js';
export { respondPromoteRecoveryError } from './promote-recovery-response.js';
import type { RequestContext } from './context.js';
import {
  AMBIGUOUS_ASSERTION_AUTHOR_CODE,
  ASSERTION_AUTHOR_NOT_RESIDENT_CODE,
  ASYNC_PUBLISH_FOREIGN_AUTHOR_CODE,
  PUBLISH_AUTHOR_NOT_CUSTODIAL_CODE,
  RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS_CODE,
  isRfc64LegacySwmBoundaryRetirementInProgressError,
  USER_AUTHORED_TRUST_LEVEL_CODE,
} from '@origintrail-official/dkg-core';
import { PUBLISH_PRICING_POLICY_UPDATE_UNSUPPORTED_CODE, SUB_GRAPH_LOOKUP_UNAVAILABLE_CODE, SUB_GRAPH_NOT_FOUND_CODE } from '@origintrail-official/dkg-publisher';
import {
  isPayloadTooLargeError,
  jsonResponse,
  oversizedRdfLiteralResponseBody,
  payloadTooLargeResponseBody,
  classifyReconcileUnavailable,
  classifyStoreUnavailable,
  respondIfStoreUnavailable,
  classifyChainRpcTransportStatus,
  sanitizeRpcMessage,
} from '../http-utils.js';

/** Seconds a client waits before sending a publish whose graph authority was briefly unavailable again. */
const PUBLISH_AUTHORITY_RETRY_AFTER_SECONDS = '1';

/**
 * GH#3044 — the graph's authority could not be read, or did not hold still
 * while the recipient keys of a private graph resolved, although the publish
 * read it again within its bound. This happens before anything is signed or
 * sent, so the same publish may be sent again (the async lane retries it as
 * `authority_unavailable`): a retryable 503, not a server error. The reason
 * and the check that refused go to the daemon log as closed-set tokens.
 */
export function respondRetryablePublishAuthorityError(
  res: RequestContext["res"],
  e: unknown,
  context: { contextGraphId: string; name: string; subGraphName?: string },
): boolean {
  if (!isRetryableContextGraphAuthorityUnavailableError(e)) return false;
  const rawSite = optionalErrorString(e, 'site');
  const site = rawSite && RECIPIENT_AUTHORITY_SITES.has(rawSite) ? rawSite : undefined;
  const message = optionalErrorString(e, 'message') ?? 'Context graph authority is temporarily unavailable';
  process.stderr.write(`[DKG-Daemon] ${JSON.stringify({
    event: 'knowledge_asset_publish_authority_unavailable',
    code: e.code,
    causeReason: e.reason,
    ...(site ? { causeSite: site } : {}),
    ...context,
  })}\n`);
  jsonResponse(res, 503, { code: e.code, error: sanitizeRpcMessage(message), retryable: true },
    undefined, { 'Retry-After': PUBLISH_AUTHORITY_RETRY_AFTER_SECONDS });
  return true;
}

/** Seconds a client waits before sending a publish again that the node has already held back for its own bound. */
const PUBLISH_STAGING_RETRY_AFTER_SECONDS = '5';

/**
 * A publish of a new version that still met the fence of a legacy Shared
 * Working Memory retirement after its staging had waited for it. Staging comes
 * before the chain, so the same publish may be sent again (the async lane
 * retries it as `workspace_unavailable`). The refusal's own message is written
 * for the log; the client gets one that says what to do. A publish that gave
 * way to a share which arrived while it waited says that instead. A publish that
 * met another one of the same asset, also a queued one whose transaction is open,
 * is answered the same way.
 */
export function classifyPublishStagingFence(
  e: unknown,
): { code: string; error: string; retryable: boolean; existingJobId?: string } | undefined {
  if (e instanceof LiftJobPendingChainProofError) {
    return { code: e.code, error: e.message, retryable: e.retryable, existingJobId: e.existingJobId };
  }
  const { code, message } = (e ?? {}) as { code?: unknown; message?: string };
  if (code === 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS') return { code, error: String(message), retryable: true };
  if (!isRfc64LegacySwmBoundaryRetirementInProgressError(e)) return undefined;
  if (gaveWayToShare(e)) {
    return {
      code: RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS_CODE,
      error: 'The asset was shared again while this publish waited for the node, so this publish has not started '
        + 'and nothing was sent to the chain for it. Send the same publish again to publish the newer content.',
      retryable: true,
    };
  }
  return {
    code: RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS_CODE,
    error: 'The node is still applying earlier changes to Shared Memory, so this publish has not started '
      + 'and nothing was sent to the chain for it. Send the same publish again.',
    retryable: true,
  };
}

/** Whether the staging gave way to a share of the same asset (the publisher's `KnowledgeAssetSharedDuringStagingError`). */
function gaveWayToShare(e: unknown): boolean {
  return (e as { sharedDuringWait?: unknown }).sharedDuringWait === true;
}

/**
 * Answers {@link classifyPublishStagingFence} as a 503; `context` names the
 * publish in the daemon log. An update carries its content in the request
 * (`carriesContent`), so repeating one that gave way to a share would replace
 * that newer share: this is a 409 that leaves the choice to the caller, with
 * `PUBLISH_INTENT_STALE` because the fence's own code means "send it again".
 */
export function respondPublishStagingFence(
  res: RequestContext["res"],
  e: unknown,
  context: Readonly<Record<string, string | undefined>>,
  options: { carriesContent?: boolean } = {},
): boolean {
  const { code, message } = (e ?? {}) as { code?: unknown; message?: string };
  if (options.carriesContent && code === 'PUBLISH_INTENT_STALE') {
    // Another version is published by now. The message says how this content can follow it.
    jsonResponse(res, 409, { code, error: String(message) });
    return true;
  }
  const body = classifyPublishStagingFence(e);
  if (body === undefined) return false;
  process.stderr.write(`[DKG-Daemon] ${JSON.stringify({
    event: 'knowledge_asset_publish_staging_fenced',
    code: body.code,
    cause: optionalErrorString(e as object, 'message'),
    ...context,
  })}\n`);
  if (options.carriesContent && gaveWayToShare(e)) {
    jsonResponse(res, 409, {
      code: 'PUBLISH_INTENT_STALE',
      error: 'The asset was shared again while this update waited for the node, so this update has not started '
        + 'and nothing was sent to the chain for it. Sending the same update again replaces that newer share '
        + 'with the content of the update.',
      retryable: false,
    });
    return true;
  }
  jsonResponse(res, 503, body, undefined, body.retryable ? { 'Retry-After': PUBLISH_STAGING_RETRY_AFTER_SECONDS } : {});
  return true;
}

/** Serialized markers may carry malformed or unreadable optional diagnostics. */
function optionalErrorString(error: object, field: 'site' | 'message'): string | undefined {
  try {
    const value: unknown = Reflect.get(error, field);
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * GH#1778 — shared 409 mapping for the ambiguous-author VM-publish error, used
 * by both `vm/publish` and `vm/publish-async` so the `{ code, error, candidates }`
 * response shape cannot drift between the two routes. Returns `true` (and writes
 * the response) when it handled the error, `false` otherwise.
 */
export function respondAmbiguousAssertionAuthor(res: RequestContext["res"], e: any): boolean {
  if (e?.code !== AMBIGUOUS_ASSERTION_AUTHOR_CODE) return false;
  jsonResponse(res, 409, {
    code: AMBIGUOUS_ASSERTION_AUTHOR_CODE,
    error: e.message ?? String(e),
    candidates: e.candidates ?? [],
  });
  return true;
}

/**
 * GH#1786 — author-selection outcomes that are permanent, caller-actionable
 * state rather than server faults. Unmapped they would fall through to a generic
 * 500 on both publish lanes; they are answered here, and are matched BEFORE the
 * precondition / message-keyed branches so a future reword of either message
 * cannot be captured by those looser predicates.
 *
 *  - `ASSERTION_AUTHOR_NOT_RESIDENT`: the selected author has no finalized
 *    assertion at this coordinate. Echoes the resident `candidates` so the client
 *    can retry without a second round-trip.
 *  - `PUBLISH_AUTHOR_NOT_CUSTODIAL`: the selected author's KA needs an UPDATE,
 *    which the node cannot re-sign without that author's custodial key.
 *  - `ASYNC_PUBLISH_FOREIGN_AUTHOR` (GH#3294): the queued lane cannot take
 *    another node's KA; the synchronous `vm/publish` can.
 *  - `KA_UPDATE_AUTHOR_NOT_OWNER`: the author no longer owns the asset on chain.
 *    Refused before a transaction is sent, with the 403 of `/api/update`.
 */
export function respondAuthorSelectionError(res: RequestContext["res"], e: any): boolean {
  if (e?.code === 'KA_UPDATE_AUTHOR_NOT_OWNER') {
    jsonResponse(res, 403, { code: e.code, error: e.message ?? String(e) });
    return true;
  }
  if (
    e?.code !== ASSERTION_AUTHOR_NOT_RESIDENT_CODE
    && e?.code !== PUBLISH_AUTHOR_NOT_CUSTODIAL_CODE
    && e?.code !== ASYNC_PUBLISH_FOREIGN_AUTHOR_CODE
  ) {
    return false;
  }
  jsonResponse(res, 409, {
    code: e.code,
    error: e.message ?? String(e),
    ...(e.candidates ? { candidates: e.candidates } : {}),
  });
  return true;
}

export function respondPublicationPricingPolicyError(res: RequestContext["res"], e: any): boolean {
  if (e?.code !== PUBLISH_PRICING_POLICY_UPDATE_UNSUPPORTED_CODE) return false;
  jsonResponse(res, 409, {
    code: e.code,
    error: e.message ?? String(e),
  });
  return true;
}

const ASSERTION_CODE_STATUS: ReadonlyMap<string, number> = new Map([
  ['KA_ASSERTION_ALREADY_FINALIZED', 409],
  ['FINALIZE_PRECONDITION_FAILED', 409],
  ['KA_PROMOTE_ACK_REQUIREMENT_CONFLICT', 409],
  ['KA_SHARE_AUTHOR_MISMATCH', 409],
  // Members of a private graph have no node on its list of node ids: the owner invites those first.
  ['CONTEXT_GRAPH_NODE_LIST_INCOMPLETE', 409],
  ['KA_SHARE_INVENTORY_SIGNER_UNAVAILABLE', 422],
  ['KA_SLOT_ALREADY_CLAIMED', 409],
  ['KA_RESERVED_ID_MISMATCH', 409],
  ['ASSERTION_EMPTY', 409],
  ['KA_WM_LIFECYCLE_REQUIRED', 409],
  // An asset of the old kind: it can be read, and no lifecycle step changes it.
  ['LEGACY_KA_READ_ONLY', 409],
  // A discard of a name that has no record and no contents.
  ['KA_NOT_FOUND', 404],
  ['KA_WM_LIFECYCLE_CORRUPT', 500],
  // A write into a sub-graph that neither this node nor the graph's owner holds (#3293).
  [SUB_GRAPH_NOT_FOUND_CODE, 400],
  // Trust metadata is protocol-generated; a write that carries it is the caller's error.
  [USER_AUTHORED_TRUST_LEVEL_CODE, 400],
]);

/** Seconds until the node asks again for a sub-graph it has just asked for (`SUB_GRAPH_RESOLUTION_MISS_COOLDOWN_MS`). */
const SUB_GRAPH_LOOKUP_RETRY_AFTER_SECONDS = '30';

/**
 * A write into a sub-graph this node does not know, while the owner of its
 * graph is still being looked up or could not be reached. The sub-graph may
 * exist, so this is a retryable 503, never the 400 that says to create it.
 */
function classifySubGraphLookupUnavailable(e: any): AssertionFailureResponse | undefined {
  if (e?.code !== SUB_GRAPH_LOOKUP_UNAVAILABLE_CODE) return undefined;
  return { status: 503, partialDisposition: 'unavailable', body: { error: e.message, code: e.code, retryable: true },
    headers: { 'Retry-After': SUB_GRAPH_LOOKUP_RETRY_AFTER_SECONDS } };
}

/** New content of an asset while a publish of it is open: nothing was changed, and the same call works once that has its result. */
function classifyOpenPublish(e: any): AssertionFailureResponse | undefined {
  if (e?.code !== 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS') return undefined;
  return { status: 503, partialDisposition: 'unavailable', body: { error: e.message, code: e.code, retryable: true },
    headers: { 'Retry-After': PUBLISH_STAGING_RETRY_AFTER_SECONDS } };
}

/** Answers {@link classifySubGraphLookupUnavailable}; false when `e` is something else. */
export function respondSubGraphLookupUnavailable(res: RequestContext["res"], e: unknown): boolean {
  const failure = classifySubGraphLookupUnavailable(e);
  if (failure === undefined) return false;
  jsonResponse(res, failure.status, failure.body, undefined, failure.headers);
  return true;
}

/** Shared typed lifecycle classification; callers retain route-specific recovery. */
export function respondAssertionCodeError(res: RequestContext["res"], e: any): boolean {
  if (respondSubGraphLookupUnavailable(res, e)) return true;
  const open = classifyOpenPublish(e);
  if (open) { jsonResponse(res, open.status, open.body, undefined, open.headers); return true; }
  const status = ASSERTION_CODE_STATUS.get(e?.code);
  if (status === undefined) return false;
  jsonResponse(res, status, { error: e.message, code: e.code });
  return true;
}

/** Only the refusal of a write into a sub-graph this node does not know: the 400 that says to create it, or the 503 above. */
export function respondSubGraphRefusal(res: RequestContext["res"], e: any): boolean {
  return (e?.code === SUB_GRAPH_NOT_FOUND_CODE || e?.code === SUB_GRAPH_LOOKUP_UNAVAILABLE_CODE) && respondAssertionCodeError(res, e);
}

/** Only the share or publish that waits for the nodes of members on the graph's list. A publish raises it before anything is sent. */
export function respondNodeListIncomplete(res: RequestContext["res"], e: any): boolean {
  return e?.code === 'CONTEXT_GRAPH_NODE_LIST_INCOMPLETE' && respondAssertionCodeError(res, e);
}

/**
 * Map typed WM/SWM preconditions and integrity failures before message fallbacks.
 * VM publishing keeps its own mapping so chain failures remain server errors.
 */
export function classifyAssertionError(e: any, context?: PromoteRecoveryContext): AssertionFailureResponse {
  const recovery = classifyPromoteRecoveryError(e, context);
  if (recovery) return recovery;
  const failure = classifyAssertionErrorBody(e);
  return typeof failure.body.error === 'string'
    ? { ...failure, body: { ...failure.body, error: formatPromoteMessage(e, failure.body.error) } } : failure;
}

function classifyAssertionErrorBody(e: any): AssertionFailureResponse {
  const admission = classifyPromoteAdmissionError(e);
  if (admission) return admission;
  if (e?.code === "OVERSIZED_RDF_LITERAL") return { status: 400, body: oversizedRdfLiteralResponseBody(e) };
  if (isPayloadTooLargeError(e)) return { status: 413, body: payloadTooLargeResponseBody(e) };
  const store = classifyStoreUnavailable(e);
  if (store) return { ...(store.diagnostic ? { storeDiagnostic: store.diagnostic } : {}), status: 503, partialDisposition: 'unavailable', body: store.body, headers: { 'Retry-After': '1' } };
  if (e?.name === "AssertionNotPersistedError" || e?.code === "ASSERTION_NOT_PERSISTED") {
    return { status: 409, body: {
      error: e.message, code: "ASSERTION_NOT_PERSISTED", contextGraphId: e.contextGraphId,
      assertionGraph: e.assertionGraph, expectedTripleCount: e.expectedTripleCount,
    } };
  }
  if (e?.code === "CURATOR_UNCONFIRMED" || e?.code === "CURATOR_REJECTED") {
    const unconfirmed = e.code === 'CURATOR_UNCONFIRMED';
    return { status: unconfirmed ? 503 : 409, body: { error: e.message, code: e.code,
      curatorDelivery: unconfirmed ? 'unconfirmed' : 'rejected', contextGraphId: e.contextGraphId } };
  }
  const lookup = classifySubGraphLookupUnavailable(e) ?? classifyOpenPublish(e);
  if (lookup) return lookup;
  const status = ASSERTION_CODE_STATUS.get(e?.code);
  if (status !== undefined) return { status, body: { error: e.message, code: e.code } };
  const reconcile = classifyReconcileUnavailable(e);
  if (reconcile) return { status: 503, body: reconcile };
  const transport = classifyChainRpcTransportStatus(e);
  if (transport) return { ...transport, ...(transport.body.code === 'RPC_REQUEST_GOVERNOR_QUEUE_FULL'
    ? { headers: { 'Retry-After': '1' } } : {}) };
  if (isWorkspaceAgentEncryptionKeyMissingError(e)) {
    return { status: 500, body: { error: e.message, code: WORKSPACE_RECIPIENT_KEY_MISSING_CODE, agentAddresses: [...e.agentAddresses] } };
  }
  const msg = e?.message ?? String(e);
  const invalid = e?.name === "ReservedNamespaceError" || msg.includes("not found")
    || msg.includes("Invalid") || msg.includes("Unsafe") || msg.includes("reserved namespace");
  return { status: invalid ? 400 : 500, body: { error: msg } };
}

/**
 * For a route with an answer of its own, such as EPCIS capture: whether the
 * knowledge-asset write routes answer `e` as a retryable 503, and the
 * `Retry-After` they send with it. It says nothing of what was already written.
 */
export function classifyRetryableUnavailable(e: unknown): Pick<AssertionFailureResponse, 'headers' | 'storeDiagnostic'> | undefined {
  if (isRetryableContextGraphAuthorityUnavailableError(e)) {
    return { headers: { 'Retry-After': PUBLISH_AUTHORITY_RETRY_AFTER_SECONDS } };
  }
  const { status, body, headers, storeDiagnostic } = classifyAssertionError(e);
  return status === 503 && body.retryable === true ? { headers, storeDiagnostic } : undefined;
}

export function respondAssertionError(res: RequestContext["res"], e: any, context?: PromoteRecoveryContext): void {
  const failure = classifyAssertionError(e, context);
  renderAssertionFailure(res, failure);
}

/** Only pre-publication immutable-identity failures receive this client classification. */
export function respondCatalogPublicationAdmissionError(res: RequestContext['res'], error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== CATALOG_PUBLICATION_ADMISSION_CODE) return false;
  jsonResponse(res, 400, { code: CATALOG_PUBLICATION_ADMISSION_CODE, error: error instanceof Error ? error.message : String(error) });
  return true;
}

function pendingProofGuidance(err: LiftJobPendingChainProofError): string {
  const clear = `POST /api/publisher/clear-job ${JSON.stringify({ jobId: err.existingJobId, allowPendingTransaction: true })}`
    + ' as the enqueuing agent or node operator. Without the flag the clear refuses this job.';
  if (err.blocker?.code === 'recovery_not_configured') switch (err.blocker.lookupUnavailable) {
    case 'wallet-adapter-missing':
      return 'Restore the publisher adapter for the recorded signer. If restoration is impossible, '
        + 'independently check the transaction before using ' + clear;
    case 'publish-lookup-unsupported':
      return 'Configure transaction lookup (resolvePublishTransaction) on the recorded signer’s publisher adapter. '
        + 'If unavailable, independently check the transaction before using ' + clear;
    default: return 'Restore chain recovery for this publisher.';
  }
  if (err.retryable) {
    return 'Chain recovery re-checks this job every tick. It finalizes mined jobs and requeues provably absent '
      + 'transactions when safe. If a dropped transaction stays held, check it yourself before using ' + clear;
  }
  return "This job's record gives chain recovery no automatic exit. Check the transaction yourself before using " + clear;
}

/** Only pre-enqueue failures can attest that this request created no job. */
export function respondAsyncVmPublishError(
  res: RequestContext['res'], err: any, phase: 'pre-enqueue' | 'enqueue',
): void {
  const noJob = phase === 'pre-enqueue' ? { jobCreated: false } : {};
  // A store read may have an indeterminate outcome while this request has
  // not created a publish job. Keep these separate; enqueue itself may
  // persist a job before throwing, so never make a no-job claim then.
  if (respondIfStoreUnavailable(res, err, (response, body, headers) =>
    jsonResponse(response, 503, { ...body, ...noJob }, undefined, headers))) return;
  if (phase === 'pre-enqueue' && respondCatalogPublicationAdmissionError(res, err)) return;
  if (respondPublicationPricingPolicyError(res, err)) return;
  if (err instanceof AsyncLiftJobConflictError) {
    return jsonResponse(res, 409, {
      error: err.message,
      existingJobId: err.existingJobId,
    });
  }
  // GH#2270 — admission refused to republish a job that may already have sent a
  // transaction. Deliberately NOT the 409 below: nothing is wrong with the client's
  // request, and the job KEEPS its lifecycle subject (`existingJobId`).
  //
  // PR #2300 r1 (🟡 3809054821) — `retryable` is JOB-SPECIFIC, carried on the error from
  // the policy module's hasAutomaticRecoveryExit: `true` means an automatic lane exists
  // that can move THIS job (the proof-first dispatcher re-checks it every recover() tick —
  // canonical recognition, or the create-only absence release), so re-submitting converges
  // without an operator; it is still not a deadline — while the chain stays silent the 503
  // keeps coming. A held job may need restored runtime wiring or a record-specific remedy.
  // The typed blocker distinguishes these even if the dispatcher never ran.
  if (err instanceof LiftJobPendingChainProofError) {
    return jsonResponse(res, 503, {
      code: err.code,
      error: `${err.message}. ${pendingProofGuidance(err)}`,
      retryable: err.retryable,
      existingJobId: err.existingJobId,
      // GH#2942 - WHY this job is held (what its record lacks, or whether this node can act on
      // it), in the vocabulary `retryState.blocker` uses. Additive: the prose above and
      // `retryable` keep their meaning, and a thrower with no blocker simply omits the key.
      ...(err.blocker ? { blocker: err.blocker } : {}),
    });
  }
  if (err?.code === "PUBLISH_NOT_FULL_SHARE" || err?.code === "PUBLISH_INTENT_STALE") {
    return jsonResponse(res, 409, {
      code: err.code,
      error: err.message ?? String(err),
      ...noJob,
    });
  }
  // GH#2273 — a multi-valued SWM head now fails closed in the resolver. That is
  // transient SERVER-side corruption the sync repair heals, not a stale client
  // intent, so it must not read as the 409 above (the client would re-share for
  // nothing) or fall through to a generic 500: 503 + retryable tells the caller to
  // retry the same enqueue after catch-up converges the head.
  if (isKnowledgeAssetWorkspaceHeadCorruptError(err)) {
    return jsonResponse(res, 503, {
      code: err.code,
      error: err.message ?? String(err),
      retryable: true,
    });
  }
  // GH#1778 — several authors share this KA name; the caller must
  // disambiguate. Surface the candidate authors so the UI/CLI can pick.
  if (respondAmbiguousAssertionAuthor(res, err)) return;
  // GH#1786 — must precede the message-keyed 400 below, which would otherwise
  // capture any author-selection message containing "Invalid"/"must be".
  if (respondAuthorSelectionError(res, err)) return;
  if (
    err.message?.includes("required") ||
    err.message?.includes("Invalid") ||
    err.message?.includes("must be")
  ) {
    return jsonResponse(res, 400, { error: err.message });
  }
  throw err;
}
