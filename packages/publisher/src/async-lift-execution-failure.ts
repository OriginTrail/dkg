import { prepareLiftJobFailure, type LiftJobFailureDecision } from './lift-job-failure-decision.js';
import { InvalidWorkspaceSnapshotError } from './workspace-snapshot-error.js';
import { isStoreReadTransportFailure } from '@origintrail-official/dkg-storage';
import { LiftPayloadValidationError, LiftValidationStageError, type LiftValidationDiagnostic } from './lift-validation-error.js';
import { isCatalogFloorAuthorityUnavailable } from './catalog-floor-authority-error.js';
import {
  getChainWriteAheadHookCause,
  isChainWriteAheadHookError,
  isTransientRpcTransportFailureWithoutTransaction,
} from '@origintrail-official/dkg-chain';
import { PCA_FUNDING_UNKNOWN_CODE, RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS_CODE } from '@origintrail-official/dkg-core';
import { isRpcPreconditionError } from './ack-errors.js';
import type { ExecutionFailureEvidence } from './async-lift-execution-evidence.js';
import { StaleLiftJobClaimError } from './async-lift-publisher-types.js';
import type { PersistedFailedJob } from './async-lift-publisher-utils.js';
import { isPermanentAuthorCapabilityFailure, decidePublishExceptionFailure, readPublishErrorFacts } from './async-lift-publish-result.js';
import {
  type LiftJobFailureCode,
  type LiftJobFailureMetadata,
  type LiftJobState,
} from './lift-job.js';
import { isStoreOperationProvenNotStarted } from './promote-replay-safety.js';
import { SUB_GRAPH_LOOKUP_UNAVAILABLE_CODE } from './sub-graph-registration.js';
import { isKnowledgeAssetWorkspaceHeadCorruptError } from './workspace-resolution.js';

/**
 * GH#2940 — is this failure the storage layer's own statement that a store operation never
 * started? Reads the typed contract on the thrown error, or — when the chain adapter re-throws a
 * rejected write-ahead hook — on the hook's own error, which that ONE wrapper
 * (`ChainWriteAheadHookError`) carries as `cause`. Nothing else is unwrapped: an arbitrary cause
 * chain is not walked, so an unrelated error that merely carries a typed cause does not qualify,
 * and prose never does. A wrapper that dropped its cause (an older or third-party adapter) simply
 * does not qualify, which leaves today's classification untouched — it fails conservative.
 */
function isProvenStoreRejection(error: unknown): boolean {
  return isStoreOperationProvenNotStarted(error)
    || isStoreOperationProvenNotStarted(getChainWriteAheadHookCause(error));
}

/**
 * Did the write-ahead hook itself fail? The adapter awaits it before the send and sends nothing if it
 * fails, so the store's answer does not matter: a write that ran into its deadline may still have reached
 * the store, but no publication was sent. The proof is the position, so this counts only with both
 * conditions below (`validated_only`).
 *
 * One failure is not included. If the hook failed because this worker lost its claim, the job belongs to
 * its next owner, and this worker must not schedule it again.
 */
function isWriteAheadHookFailure(error: unknown): boolean {
  return isChainWriteAheadHookError(error) && !(getChainWriteAheadHookCause(error) instanceof StaleLiftJobClaimError);
}

/**
 * GH#2942 — is this failure a typed TRANSIENT transport failure that names no transaction?
 * Reads the chain's own typed contract on the thrown error or — the ONE wrapper the publisher
 * owns — on the `cause` of an `RpcPreconditionError`, which the agent puts around the cold-start
 * chain reads that precede ACK collection (chain id, lifecycle address, quorum). Nothing else is
 * unwrapped: an arbitrary cause chain is not walked, and prose never qualifies. Throw-safe.
 */
function isTransientRpcFailure(error: unknown): boolean {
  if (isTransientRpcTransportFailureWithoutTransaction(error)) return true;
  if (!isRpcPreconditionError(error)) return false;
  try {
    return isTransientRpcTransportFailureWithoutTransaction(error.cause);
  } catch {
    return false;
  }
}

const OTHER_PUBLISH_OPEN = 'Another publish of this asset is running, or its transaction is not settled yet. '
  + 'Nothing was sent for this job. The node tries it again by itself until its tries are spent.';
/** An open transaction holds back a repeat for 15 minutes, longer than the tries of a job last. */
const UNCOUNTED_WAIT_MS = 30 * 60 * 1000;

/** How long a job has waited, if its last try only met another publish of the asset, soon enough not to be counted. */
export function uncountedWaitMs({ failure, timestamps }: PersistedFailedJob, now: number): number {
  const waited = now - timestamps.acceptedAt;
  return failure.message === OTHER_PUBLISH_OPEN && waited < UNCOUNTED_WAIT_MS ? waited : 0;
}

function isRegistrationOutcomeOpen(error: unknown): boolean {
  try {
    return (error as { registrationOutcomeOpen?: unknown } | null | undefined)?.registrationOutcomeOpen === true;
  } catch {
    return false;
  }
}

/** The error's code, if the error names no transaction. A cause, never proof that no publication was sent. */
function codeWithoutTransaction(error: unknown): unknown {
  try {
    const candidate = error as {
      code?: unknown; txHash?: unknown; transactionHash?: unknown; receipt?: unknown;
    } | null | undefined;
    return candidate?.txHash == null && candidate?.transactionHash == null && candidate?.receipt == null
      ? candidate?.code : undefined;
  } catch {
    return undefined;
  }
}

function isPcaFundingReadUnavailable(error: unknown): boolean {
  return codeWithoutTransaction(error) === PCA_FUNDING_UNKNOWN_CODE;
}

/** The codes of refusals before the publish that stay the same until a user changes something. */
const isEndedUntilUserActs = (code: unknown): boolean => code === 'CONTEXT_GRAPH_NAME_TAKEN'
  || code === 'CONTEXT_GRAPH_NAME_HASH_AMBIGUOUS' || code === 'CONTEXT_GRAPH_NODE_LIST_INCOMPLETE';
const JOB_ENDED = 'This job has ended. When the reason is gone, queue the publish again.';

const NUMBER_TAKEN = 'Another transaction of the same wallet took the number (nonce) that a transaction for this job was about to use. '
  + 'Nothing was published for this job. The node tries it again by itself until its tries are spent.';

/**
 * #4552 — was a transaction refused because another one of the same wallet has its nonce, mined
 * (`NONCE_EXPIRED`) or still waiting (`REPLACEMENT_UNDERPRICED`)? The queue and the rest of the node can
 * send from one wallet, so the TRAC approval before a publish can meet this. Only ethers' code counts,
 * never the text. It is a cause, never proof that no publication was sent: the publish transaction itself
 * can be refused with the same codes.
 */
function isRefusedForTakenNonce(error: unknown): boolean {
  const code = codeWithoutTransaction(error);
  return code === 'NONCE_EXPIRED' || code === 'REPLACEMENT_UNDERPRICED';
}

/**
 * The ONE registration point for STRUCTURED (typed) KA VM-publish
 * precondition failures: a non-null result simultaneously (a) forces the
 * failure to be recorded from the pre-send 'validated' state — from
 * 'broadcast' the publish-side classifier's message sniffing lands e.g.
 * corrupt-head text containing 'mismatch' on terminal `confirmation_mismatch`,
 * and codes like `workspace_unavailable` are not even recordable there — and
 * (b) IS the persisted failure code. Registering a future structured
 * preflight error here cannot desynchronize state and code, which was
 * previously possible because the two decisions lived in independent
 * condition chains. Unrecognized pre-validation failures remain terminal and unknown; message text
 * cannot establish content failure or authorize a retry.
 */
// GH#2940 — only register causes that are pre-send BY CONSTRUCTION (raised before anything is
// signed). A typed store rejection is position-agnostic: it can equally arise after the send, so
// it must NOT be added here. This function also routes the failure to 'validated' unconditionally
// (`isKnowledgeAssetPublishPreconditionFailure`), with no write-ahead proof; the store-rejection
// case is decided in `mapExecutionFailure`, where that proof and the persisted status are both in
// hand.
function classifyKnowledgeAssetVmPublishPreconditionCode(error: unknown): LiftJobFailureCode | null {
  // GH#1786 — permanent author-capability refusal; no transaction was ever sent.
  if (isPermanentAuthorCapabilityFailure(error)) return 'authority_forbidden';
  let structuredCode: unknown;
  try {
    structuredCode = (error as { code?: unknown } | null | undefined)?.code;
  } catch {
    structuredCode = undefined;
  }
  let structuredReason: unknown;
  try {
    structuredReason = (error as { reason?: unknown } | null | undefined)?.reason;
  } catch {
    structuredReason = undefined;
  }
  // The registered-CG authority gate raises this before signing or
  // broadcasting. Its closed reason registry has the same transient/terminal
  // partition as the agent's promote prerequisite. Keep the package boundary
  // structural (publisher cannot import agent without a cycle), and fail any
  // future/ill-shaped reason closed as terminal until it is classified here.
  // Recording one of these as a tx-submit timeout would invent broadcast
  // uncertainty for a transaction that does not exist.
  if (structuredCode === 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE') {
    switch (structuredReason) {
      case 'finalized-name-absence-unaccepted':
      case 'chain-name-binding-unavailable':
      // An RFC-64 authority read cooldown ends on its own without anything
      // being asked of the pool, so it is transient in exactly the sense
      // this group means. The agent's own promote policy classifies it the
      // same way; left to the terminal default it would turn one unrelated
      // graph's RPC exhaustion into a permanent failure for this publish.
      case 'authority-circuit-open':
      case 'local-chain-binding-unavailable':
      case 'local-existence-unavailable':
      case 'chain-access-policy-unavailable':
      case 'chain-access-policy-timeout':
      case 'chain-participant-authority-unavailable':
      case 'rfc64-private-read-roster-unavailable':
      // An approved member whose member list is still arriving (#3421).
      case 'approved-member-metadata-pending':
        return 'authority_unavailable';
      case 'chain-access-policy-unknown':
      case 'chain-participant-authority-unsupported':
      case 'chain-participant-authority-invalid':
      default:
        return 'authority_forbidden';
    }
  }
  // The registration before the publish was refused, and nothing was sent: the name is on chain
  // and can't be used from this node. The answer stays the same until the user changes something,
  // for example the members of the graph or a wrong number on the node. So the job ends, and its
  // message says to queue the publish again after that. A handler that doesn't register before the
  // publish can meet a name with several numbers itself.
  // Members of a private graph without a node on its list of node ids are refused the same way,
  // while the keys for the publish are prepared: only the graph's owner can add their nodes.
  if (isEndedUntilUserActs(structuredCode)) return 'authority_forbidden';
  // The agent marks what the registration before the publish failed with while its result is open.
  if (isRegistrationOutcomeOpen(error)) return 'workspace_unavailable';
  if (structuredCode === 'PUBLISH_INTENT_STALE' || structuredCode === 'PUBLISH_SHARE_EXPIRED') return 'publish_intent_stale';
  // The agent asks about other publishes of the asset before it signs one for the job.
  if (structuredCode === 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS') return 'workspace_unavailable';
  // The EVM adapter rejects this before signing or broadcasting. Keep it in
  // the validated retry lane, where an operator can raise the cap or wait for
  // the base fee to fall. It must never create durable transaction evidence.
  if (structuredCode === 'FEE_CAP_BELOW_BASE_FEE') return 'fee_cap_below_base_fee';
  // GH#3049 — an update refused at SWM staging by the agent's RFC-64 legacy SWM
  // retirement fence (the code is the shared contract in dkg-core). It is raised
  // before the write-ahead, so nothing was signed, and the fence ends on its own:
  // the auto-retry lane, like a transient workspace read.
  if (structuredCode === RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS_CODE) return 'workspace_unavailable';
  // The graph's owner has not answered yet for a sub-graph this node does not
  // know. Raised before anything is signed; the next attempt asks again.
  if (structuredCode === SUB_GRAPH_LOOKUP_UNAVAILABLE_CODE) return 'workspace_unavailable';
  // GH#2273 — multi-valued SWM head: transient local corruption the sync
  // repair heals, NOT a stale intent; the queued request may still be
  // byte-identical to what the head certified at admission.
  if (isKnowledgeAssetWorkspaceHeadCorruptError(error)) return 'workspace_unavailable';
  // Structured admission/registration preconditions. Their persisted code
  // PRESERVES the pre-existing effective mapping: neither message ("is not
  // registered on-chain", "not a complete full share") matches any keyword
  // in the legacy chain, so both always fell through to
  // `canonicalization_failed`. Re-taxonomizing them is #1974's call — what
  // this helper guarantees is only that the code that ROUTES the failure to
  // the pre-send state is also the code that decides what gets persisted.
  if (structuredCode === 'PUBLISH_NOT_FULL_SHARE' || structuredCode === 'CG_NOT_REGISTERED') {
    return 'canonicalization_failed';
  }
  return null;
}

/** Recognize the cause once; dispatch policy below consumes only this closed result. */
function classifyValidationFailure(error: unknown, evidence: ExecutionFailureEvidence | undefined): {
  code: LiftJobFailureCode;
  cause: LiftValidationDiagnostic['cause'];
  gate?: 'pre_dispatch' | 'validated_only';
  requiresProof?: true;
} {
  // A structured refusal may also carry typed dispatch evidence. Keep its code precedence
  // while retaining that evidence for origin selection (for example, a rejected write-ahead).
  // A write that may still land could replace or remove the hash that a next attempt sends, so no cause allows one.
  const dependency = evidence?.mayStillLand ? undefined : isStoreReadTransportFailure(error)
    ? { code: 'workspace_unavailable', cause: 'store_read_transport', gate: 'pre_dispatch' } as const
    : isTransientRpcFailure(error)
      ? { code: 'workspace_unavailable', cause: 'rpc_transport', gate: 'pre_dispatch' } as const
      : isProvenStoreRejection(error)
        ? { code: 'workspace_unavailable', cause: 'store_not_started', gate: 'pre_dispatch' } as const
        : isPcaFundingReadUnavailable(error)
          ? { code: 'workspace_unavailable', cause: 'precondition', gate: 'validated_only' } as const
          : isCatalogFloorAuthorityUnavailable(error)
            ? { code: 'authority_unavailable', cause: 'precondition', gate: 'validated_only' } as const
            : isRefusedForTakenNonce(error) || isWriteAheadHookFailure(error)
              ? { code: 'workspace_unavailable', cause: 'precondition', gate: 'validated_only' } as const : undefined;
  const structured = classifyKnowledgeAssetVmPublishPreconditionCode(error);
  if (structured) return { code: structured, cause: 'precondition', gate: dependency?.gate };
  if (dependency) return { ...dependency, requiresProof: true };
  if (error instanceof LiftPayloadValidationError || error instanceof InvalidWorkspaceSnapshotError) {
    return { code: 'canonicalization_failed', cause: 'content' };
  }
  return { code: 'validation_unknown', cause: 'unknown' };
}

export function isKnowledgeAssetPublishPreconditionFailure(error: unknown): boolean {
  if (error instanceof LiftValidationStageError) error = error.cause;
  if (classifyKnowledgeAssetVmPublishPreconditionCode(error) !== null) return true;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /is not finalized/i.test(message)
    || /No quads in shared memory/i.test(message)
    || /has no private payload/i.test(message)
    || /not a complete full share/i.test(message)
    || /cannot recover .*reservedKaId/i.test(message)
    || /seal binds/i.test(message);
}

export interface ExecutionFailureInput {
  readonly jobId: string;
  /** The job's PERSISTED status, read under the transition lock. */
  readonly currentStatus: LiftJobState;
  /** The origin the caller reports. */
  readonly requestedOrigin: LiftJobState;
  readonly error: unknown;
  readonly evidence?: ExecutionFailureEvidence;
  /** Lazy: read only when a timeout is recorded, so a clock that advances per call is read as often as ever. */
  readonly now: () => number;
}

/**
 * The failure a job records when its publish fails while being executed: the failed-from state, the
 * code, the message and the timeout metadata. Pure — persistence, the retry schedule and the state
 * transition stay with the caller.
 *
 * GH#2940 — a typed store rejection that PROVABLY preceded dispatch is a pre-send failure, not a
 * transaction-submission timeout. Its message reads "Store scheduler queue wait timeout (...)",
 * which the broadcast-origin classifiers match on the bare word `timeout`: it used to be recorded as
 * `tx_submit_timeout` — "check the chain" — for a job with no transaction to check, which no
 * automatic lane can ever resolve.
 * GH#2942 — the same holds for a typed TRANSIENT RPC transport failure that names no transaction
 * (`isTransientRpcTransportFailureWithoutTransaction`): estimate / populate / sign exhausted every
 * endpoint, the request governor was full, a bounded request ran out of time. Those are raised while
 * the publish transaction is still being prepared, strictly before the write-ahead hook, so they
 * follow the same rule. An approval or a context-graph registration may already have been sent by
 * this attempt; neither is the publication, and nothing here says otherwise.
 * #4552 — and for a transaction refused because another one of the wallet has its nonce
 * (`isRefusedForTakenNonce`): with the proof below it was the approval or the registration, never the
 * publication.
 * And for a write-ahead hook that failed, whatever the reason (`isWriteAheadHookFailure`): the adapter
 * sends nothing then. A lost claim and a write that may still land are left out.
 * All three conjuncts are required, and each is an independent barrier (the first two overlap in
 * practice — a recorded write-ahead leaves the record at 'broadcast' — which is exactly why neither
 * may stand in for the other):
 *   - the write-ahead never durably recorded a hash (the recorder's positional proof — the hook is
 *     awaited strictly before the send and fails closed);
 *   - the PERSISTED status is still 'validated' — if the write-ahead rollback itself failed the
 *     record is `broadcast` + hash, and recording it "from validated" would discard that evidence
 *     (the state model throws), so it falls back to the held failure it has always been;
 *   - the cause is typed: the storage layer's `not_started` contract, on the thrown error or on the
 *     hook error that the chain adapter's write-ahead wrapper carries as `cause`
 *     (`isProvenStoreRejection`), that wrapper itself, the chain's transient transport failure, or
 *     ethers' code for a taken nonce. Prose never qualifies, and an absent `txHash` is never a proof —
 *     it is only one more exclusion.
 */
export function mapExecutionFailure(input: ExecutionFailureInput): LiftJobFailureMetadata {
  return decideExecutionFailure(input).metadata;
}

export function decideExecutionFailure(input: ExecutionFailureInput): LiftJobFailureDecision {
  const { jobId, currentStatus, requestedOrigin, evidence, now } = input;
  const staged = input.error instanceof LiftValidationStageError ? input.error : undefined;
  const error = staged ? staged.cause : input.error;
  const classified = classifyValidationFailure(error, evidence);
  const validatedBeforeDispatch = evidence?.neverDispatched === true && currentStatus === 'validated';
  const claimedBeforeDispatch = requestedOrigin === 'claimed' && currentStatus === 'claimed';
  const dependencyRetrySafe = validatedBeforeDispatch
    || (claimedBeforeDispatch && classified.gate === 'pre_dispatch');
  const origin: LiftJobState = validatedBeforeDispatch && (classified.gate || staged)
    ? 'validated' : requestedOrigin;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown publication execution failure';
  const errorPayloadRef = `urn:dkg:publisher:error:${jobId}`;

  if (origin === 'claimed' || origin === 'validated') {
    const code = classified.requiresProof && !dependencyRetrySafe ? 'validation_unknown' : classified.code;
    const { cause } = classified;
    // Never serialize the cause: store responses and content guards can embed private payloads.
    const errorCode = readPublishErrorFacts(error).code;
    const diagnosticMessage = code === 'validation_unknown' ? 'Publication validation failed for an unknown reason'
      : cause === 'store_read_transport' ? 'Publication validation dependency read was interrupted'
      : cause === 'content' ? 'Publication payload failed deterministic validation'
      : errorCode === 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS' ? OTHER_PUBLISH_OPEN
      : code === 'workspace_unavailable' && isRegistrationOutcomeOpen(error) ? 'The context graph is being registered on chain, and the result is not known yet. '
        + 'Nothing was published for this job. The node tries it again by itself until its tries are spent. '
        + 'Registering the graph by hand shows what is missing.'
      : errorCode === 'PUBLISH_SHARE_EXPIRED' ? 'The share of this asset has expired while the job waited, so nothing was published. '
        + 'Share the asset again, then queue the publish again.'
      : staged ? `Publication validation failed (${code})`
      : code === 'workspace_unavailable' && isRefusedForTakenNonce(error) ? NUMBER_TAKEN
      // A stored message has a limited length, and this one can name many members: what became of the job goes first.
      : errorCode === 'CONTEXT_GRAPH_NODE_LIST_INCOMPLETE' ? `${JOB_ENDED} ${message}`
      : isEndedUntilUserActs(errorCode) ? `${message} ${JOB_ENDED}` : message;
    return prepareLiftJobFailure({
      failedFromState: origin, code, message: diagnosticMessage, errorPayloadRef,
      validationDiagnostic: { ...(staged ? { stage: staged.stage } : {}), cause },
    });
  }

  if (staged) {
    const failedFromState = requestedOrigin === 'included' ? 'included' : 'broadcast';
    return prepareLiftJobFailure({
      failedFromState, code: failedFromState === 'included' ? 'confirmation_mismatch' : 'rpc_unavailable',
      message: 'Publication validation boundary conflicts with persisted execution state',
      errorPayloadRef, validationDiagnostic: { stage: staged.stage, cause: 'unknown' },
    });
  }
  const { lowerMessage: lower } = readPublishErrorFacts(error);
  return decidePublishExceptionFailure({
    error,
    failedFromState: requestedOrigin === 'included' ? 'included' : 'broadcast',
    errorPayloadRef,
    timeout:
      lower.includes('timeout') || lower.includes('timed out')
        ? {
            // A PLACEHOLDER, not a measurement: the executor reports no configured or elapsed
            // deadline, so 0 means "unknown" — never "the configured timeout was zero" nor
            // "it took zero time". `timeoutAt` is when this failure was recorded. GH#2940: a
            // typed pre-dispatch store rejection never reaches here (it is recorded above as a
            // non-timeout failure, which cannot carry timeout metadata at all).
            timeoutMs: 0,
            timeoutAt: now(),
            // Both carriers a timeout can land on here (`tx_submit_timeout` from 'broadcast',
            // `finality_timeout` from 'included') declare this same `timeoutHandling` in the
            // registry, which validates the value — so the state cannot change it.
            handling: 'check_chain_then_finalize_or_reset',
          }
        : undefined,
  });
}
