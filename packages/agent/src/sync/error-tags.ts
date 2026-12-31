import {
  isOversizedRdfLiteralError,
  isRecoverableSendError,
} from '@origintrail-official/dkg-core';
import { isChainRpcTransportError } from '@origintrail-official/dkg-chain';

import { SyncRefusalResponse, readSyncNotServable, type SyncNotServable } from './not-servable.js';

/**
 * A not-servable reply that came back from the peer: the failure of a request
 * that was sent. The same words in a failure of this node's own making (building
 * a request can read the local store) say nothing about the peer.
 */
export function readSyncNotServableReply(error: unknown): SyncNotServable | null {
  if (error instanceof SyncRefusalResponse) return error.details;
  return isSyncTransportFailure(error) ? readSyncNotServable(error) : null;
}

type SyncErrorTag =
  | 'syncPeerResponded'
  | 'syncFailedAfterAnswer'
  | 'syncTransportFailure'
  | 'syncValidationRejected'
  | 'syncLocalRequestFailure';

type TaggedSyncThrowable = object;

const syncErrorTagSideChannels: Record<SyncErrorTag, WeakSet<object>> = {
  syncPeerResponded: new WeakSet(),
  syncFailedAfterAnswer: new WeakSet(),
  syncTransportFailure: new WeakSet(),
  syncValidationRejected: new WeakSet(),
  syncLocalRequestFailure: new WeakSet(),
};

function isTaggableThrowable(error: unknown): error is object {
  return error !== null && (typeof error === 'object' || typeof error === 'function');
}

function toTaggedSyncError(error: unknown, tag: SyncErrorTag): TaggedSyncThrowable {
  // JavaScript permits throwing primitives. Normalize only those values so a
  // catch-and-rethrow boundary can carry authoritative classification without
  // changing the identity, class or stack of ordinary Error/object throwables.
  const taggedError = isTaggableThrowable(error)
    ? error
    : new Error(String(error), { cause: error });
  syncErrorTagSideChannels[tag].add(taggedError);
  try {
    Object.defineProperty(taggedError, tag, {
      configurable: true,
      enumerable: false,
      value: true,
    });
  } catch {
    try {
      (taggedError as Record<string, unknown>)[tag] = true;
    } catch {
      // Frozen/non-extensible values remain tagged by the WeakSet side-channel.
    }
  }
  return taggedError;
}

function hasSyncErrorTag(error: unknown, tag: SyncErrorTag): boolean {
  if (!isTaggableThrowable(error)) return false;
  if (syncErrorTagSideChannels[tag].has(error)) return true;
  try {
    return Boolean((error as Record<string, unknown>)[tag]);
  } catch {
    return false;
  }
}

export function toSyncPeerRespondedError<T extends object>(error: T): T;
export function toSyncPeerRespondedError(error: unknown): TaggedSyncThrowable;
export function toSyncPeerRespondedError(error: unknown): TaggedSyncThrowable {
  return toTaggedSyncError(error, 'syncPeerResponded');
}

export function toSyncTransportFailureError<T extends object>(error: T): T;
export function toSyncTransportFailureError(error: unknown): TaggedSyncThrowable;
export function toSyncTransportFailureError(error: unknown): TaggedSyncThrowable {
  return toTaggedSyncError(error, 'syncTransportFailure');
}

export function toSyncLocalRequestFailureError<T extends object>(error: T): T;
export function toSyncLocalRequestFailureError(error: unknown): TaggedSyncThrowable;
export function toSyncLocalRequestFailureError(error: unknown): TaggedSyncThrowable {
  return toTaggedSyncError(error, 'syncLocalRequestFailure');
}

/**
 * The peer's response ARRIVED and the in-transport validator then rejected it
 * (W1 attempt outcome `validation_rejected`, whose received bytes still count).
 *
 * Object throwables are tagged without replacement: `makeLegacySyncBusyError`'s
 * message is matched by {@link isSyncBackoffWorthyError}, so minting a substitute
 * error would silently change peer backoff, the durable-data verifiable-prefix
 * return and `failedPhases` accounting — a behaviour change dressed as
 * telemetry. Primitive throwables are normalized once at the catch/rethrow
 * boundary because they cannot carry either a property or WeakSet identity.
 *
 * There is no message fallback for this marker. A rejection that reaches the
 * record site untagged is classified by its terminal state, never guessed from
 * text: the deadline/cancel/reset surfaces are indistinguishable by message.
 */
export function toSyncValidationRejectionError<T extends object>(error: T): T;
export function toSyncValidationRejectionError(error: unknown): TaggedSyncThrowable;
export function toSyncValidationRejectionError(error: unknown): TaggedSyncThrowable {
  return toTaggedSyncError(error, 'syncValidationRejected');
}

export function isSyncValidationRejection(error: unknown): boolean {
  return hasSyncErrorTag(error, 'syncValidationRejected');
}

/** The peer answered that it doesn't serve this graph to this node. */
function isSyncDenied(error: unknown): boolean {
  try {
    return Boolean(isTaggableThrowable(error) && (error as { syncDenied?: boolean }).syncDenied);
  } catch {
    return false;
  }
}

export function didSyncPeerRespond(error: unknown): boolean {
  return hasSyncErrorTag(error, 'syncPeerResponded') || isSyncDenied(error);
}

/**
 * A durable phase whose transport failed after the responder had answered at
 * least one page of it. Unlike {@link toSyncPeerRespondedError} this changes no
 * classification: the error stays a plain transport failure, so backoff,
 * failure accounting and a sub-graph lookup's retry are unchanged. Exact
 * recovery reads it to tell an interrupted transfer from a peer it never reached.
 */
export function toSyncFailedAfterAnswerError<T extends object>(error: T): T;
export function toSyncFailedAfterAnswerError(error: unknown): TaggedSyncThrowable;
export function toSyncFailedAfterAnswerError(error: unknown): TaggedSyncThrowable {
  return toTaggedSyncError(error, 'syncFailedAfterAnswer');
}

export function didSyncFailAfterAnswer(error: unknown): boolean {
  return hasSyncErrorTag(error, 'syncFailedAfterAnswer');
}

export function isSyncTransportFailure(error: unknown): boolean {
  return hasSyncErrorTag(error, 'syncTransportFailure');
}

export function isSyncLocalRequestFailure(error: unknown): boolean {
  return hasSyncErrorTag(error, 'syncLocalRequestFailure');
}

function syncErrorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message.toLowerCase()
    : String(error).toLowerCase();
}

/**
 * A retryable interruption of the DKG peer transport itself.
 *
 * The explicit tag is authoritative. Untagged errors delegate to Core's
 * canonical recoverable-send classifier so Messenger, ProtocolRouter and sync
 * cannot drift onto separate libp2p/router message lists. Negative evidence
 * wins: a response-side rejection, chain RPC/local request construction
 * failure, or caller abort must never be reclassified by message.
 */
export function isKnownRetryableSyncTransportInterruption(error: unknown): boolean {
  if (
    readSyncNotServableReply(error) !== null
    || isSyncResponderPlanChangedError(error)
    || isSyncValidationRejection(error)
    || didSyncPeerRespond(error)
    || error instanceof SyncNotSentError
    || isChainRpcTransportError(error)
    || isSyncLocalRequestFailure(error)
  ) return false;

  // The transport boundary is authoritative even when its deadline surfaces
  // as AbortError. Caller/node cancellation is rejected separately by the
  // requester's live signal before this classifier is consulted.
  if (isSyncTransportFailure(error)) return true;

  // Never infer an untagged AbortError from message text: the same shape is
  // used for caller cancellation and transport deadlines.
  if (error instanceof Error && error.name === 'AbortError') return false;

  return isRecoverableSendError(error);
}

/**
 * PERMANENT ingest rejection (OT-RFC-56): retrying can never succeed — the
 * content itself violates a protocol invariant (today: the RDF-literal size
 * limit; `OversizedRdfLiteralError` from the store adapters). The sync
 * seams' oversize guard (sync/oversize-filter.ts) should make this
 * unreachable on the ingest paths; when a runner's catch still sees one, a
 * seam was missed — log loudly, never count it toward peer backoff, and
 * expect the same page to fail identically on every retry until the seam is
 * fixed.
 */
export function isSyncPermanentRejection(error: unknown): boolean {
  return isOversizedRdfLiteralError(error);
}

/**
 * Work for a Context Graph id that another local id has superseded: a
 * name-hash id whose graph this node adopted under its verified cleartext id.
 * It is a cancellation, not a peer or transport fault: an untagged AbortError
 * is never backoff-worthy, and callers log it quietly.
 */
export class SyncTargetSupersededError extends Error {
  readonly code = 'SYNC_TARGET_SUPERSEDED';

  constructor(readonly contextGraphId: string, readonly supersededBy: string) {
    super(`Context Graph ${contextGraphId} was superseded by cleartext adoption of "${supersededBy}"`);
    this.name = 'AbortError';
  }
}

export function isSyncTargetSupersededError(error: unknown): error is SyncTargetSupersededError {
  return error instanceof SyncTargetSupersededError;
}

/**
 * The peer answered that its plan of this read differs from its store: rows
 * were written or removed since it counted them. That holds the one graph for
 * a moment. It says nothing about the peer, the transport or the page size.
 */
export function isSyncResponderPlanChangedError(error: unknown): boolean {
  return error instanceof Error && /\bsync (?:exact-graph )?(?:plan|cursor) changed\b/i.test(error.message);
}

/** This node decided not to send the request; it says nothing about the peer or the transport. */
export class SyncNotSentError extends Error {}

export function isSyncBackoffWorthyError(error: unknown): boolean {
  // Decided before any text is matched: the message of a refusal, or of a
  // request we held back, names the graph, and a graph can be called
  // "closed-beta" or "presets".
  if (isSyncDenied(error) || error instanceof SyncNotSentError) return false;
  // The peer answered: it cannot serve this one request now. That holds the graph, not the peer.
  if (readSyncNotServableReply(error) !== null || isSyncResponderPlanChangedError(error)) return false;

  if (
    isSyncTransportFailure(error)
    || isChainRpcTransportError(error)
    || isRecoverableSendError(error)
  ) return true;

  const message = syncErrorMessage(error);

  return (
    message.includes('too many active durable data sync session snapshots') ||
    (message.includes('sync responder') && (
      message.includes('queue full') ||
      message.includes('queue wait exceeded') ||
      message.includes('snapshot limit exceeded') ||
      message.includes('busy')
    ))
  );
}
