import { runSyncSendAttempt } from '../sync/send-attempt.js';
import { assertSyncWorkAdmission, SyncWorkAdmissionExhaustedError, UNRESTRICTED_SYNC_WORK, type SyncWorkAdmission } from '../sync/work-admission.js';
import { randomUUID } from 'node:crypto';
import {
  withRetryContext,
  withSpan,
  getMetrics,
  type RetryAttemptContext,
} from '@origintrail-official/dkg-core';
import { activeRpcRequestAbortSignal } from '@origintrail-official/dkg-chain';
import {
  isSyncLocalRequestFailure,
  readSyncNotServableReply,
  SyncNotSentError,
  toSyncLocalRequestFailureError,
  toSyncTransportFailureError,
} from '../sync/error-tags.js';
import {
  syncAttemptAttributes,
  type SyncAttemptPhase,
  type SyncAttemptPlane,
} from '../sync/attempt-telemetry.js';
import type { Messenger } from './messenger.js';

/**
 * Per-attempt sync sender. Production instances must be created with
 * {@link createSingleUseSyncSender} so the router never reuses authenticated
 * envelope bytes before this transport can rebuild them for an outer retry.
 * `hooks.onSubmitted` is told as the request is written to a stream to the
 * peer, past admission, the dial and any wait behind an earlier request to it.
 */
export type SingleUseSyncSender = (
  peerId: string,
  protocolId: string,
  data: Uint8Array,
  timeoutMs: number,
  messageId: string,
  signal?: AbortSignal,
  hooks?: SingleUseSyncSendHooks,
) => Promise<Uint8Array>;

export interface SingleUseSyncSendHooks {
  readonly onSubmitted?: () => void;
}

/**
 * Own the sync payload-reuse invariant at the sync transport boundary.
 * `messageId` remains part of the callback contract for test/telemetry
 * stability, but raw sync delivery does not use the reliable-message frame.
 */
export function createSingleUseSyncSender(
  messenger: Pick<Messenger, 'sendToPeer'>,
): SingleUseSyncSender {
  return (peerId, protocolId, data, timeoutMs, _messageId, signal, hooks) =>
    messenger.sendToPeer(peerId, protocolId, data, {
      timeoutMs,
      payloadReuse: 'single-use',
      signal,
      ...(hooks?.onSubmitted ? { onPayloadSubmitted: hooks.onSubmitted } : {}),
    });
}

/**
 * Sync-page transport. Wraps `withRetryContext` around a per-attempt
 * `requestFactory()` → `send()` chain, freshly minting both the
 * envelope bytes AND the substrate messageId on every attempt.
 *
 * ## Why fresh-per-attempt (rc.9 PR-E codex follow-up #8)
 *
 * Sync's authenticated envelope carries `issuedAtMs` + `requestId`
 * and the responder enforces a freshness TTL (`SYNC_AUTH_MAX_AGE_MS`
 * = 90s) plus per-`requestId` replay protection. Combined with the
 * substrate's 24h-default outbox-retry window, the only design that
 * is correct under all timing scenarios is "fresh envelope + fresh
 * messageId per attempt". The intermediate designs explored on this
 * PR (stable messageId, build-once payload) all had at least one
 * scenario where a stale envelope from one attempt got delivered
 * late, cached under the stable messageId at the receiver, and then
 * replayed onto a later attempt — silently corrupting the sync.
 *
 * Trade-off vs the original "stable messageId for dedup" codex
 * suggestion: we lose sender-side dedup of network-retry storms
 * within a single page-fetch call. In exchange the receiver may run
 * the same SPARQL page query up to `retryAttempts` times if all
 * attempts time out at the same receiver. Sync queries are
 * app-layer idempotent so this is purely a wasted-work concern, not
 * a correctness one — and it's bounded by `syncPageRetryAttempts`.
 *
 * The related concern of "orphaned outbox entries from failed
 * attempts hang around for 24h doing redundant work" is currently
 * unbounded for sync (codex follow-up #9). The `dkg-agent` send
 * adapter previously passed `maxAgeMs: SYNC_AUTH_MAX_AGE_MS -
 * 5_000` to `messenger.sendReliable`, but Codex correctly flagged
 * it as a no-op: `Messenger.sendReliable` does not currently read
 * `opts.maxAgeMs` on the enqueue-failure path, and the underlying
 * `ProtocolOutbox` carries only an instance-wide max-age. The
 * misleading option has since been dropped; the wasted-cycles
 * cost is bounded by `syncPageRetryAttempts` orphaned entries
 * per failed page and is tracked as an rc.10 follow-up to wire
 * per-call max-age end-to-end through the substrate (interface +
 * enqueue/dropExpired + SQLite schema migration). The correctness
 * story is unchanged: fresh-per-attempt messageIds prevent any
 * cached stale denial from replaying onto a later attempt.
 */
interface SyncSendParams {
  /**
   * Runs after authentication and before each physical attempt. A
   * {@link SyncNotSentError} from it ends the request without another attempt.
   */
  assertPageAvailable?: () => void;
  /** Legacy callers of this published helper may omit scoped work admission. */
  readonly workAdmission?: SyncWorkAdmission;
  remotePeerId: string;
  /**
   * Legacy fixed/resolver timeout. New retry-aware callers should use
   * `attemptTimeoutMs`, whose input comes directly from the retry engine.
   */
  timeoutMs: number | ((remainingAttempts: number) => number);
  /** Explicit per-attempt timeout policy driven by canonical retry state. */
  attemptTimeoutMs?: (attempt: RetryAttemptContext) => number;
  retryAttempts: number;
  signal?: AbortSignal;
  contextGraphId: string;
  offset: number;
  /**
   * Builds the envelope bytes for ONE attempt. Called once per
   * `withRetryContext` attempt so each attempt carries a fresh
   * `issuedAtMs`/`requestId` (private CGs) — the auth gate at the
   * responder enforces freshness, so re-sending the same envelope
   * past `SYNC_AUTH_MAX_AGE_MS` would be denied.
   */
  requestFactory: () => Promise<Uint8Array>;
  /**
   * Per-attempt single-use send hook. Receives a fresh `messageId` on every
   * attempt — see jsdoc on `sendSyncRequest` for the rationale. Production
   * callers construct it with `createSingleUseSyncSender`; this helper owns
   * rebuilding the authenticated request between outer retries.
   */
  send: SingleUseSyncSender;
  /**
   * Optional per-attempt response validator. Throwing here keeps the attempt
   * inside `withRetryContext`, which lets sync-level retry sentinels share the same
   * bounded backoff path as transport failures.
   */
  validateResponse?: (responseBytes: Uint8Array) => void | Promise<void>;
  /** Whether every further attempt would meet this failure again. The request then ends at once. */
  failsAgain?: (error: unknown) => boolean;
  protocolId: string;
  onRetry: (attempt: number, delay: number, err: unknown) => void;
  /**
   * W1 attempt labels. Both vary per call and are always locally known at the
   * page loop, so they are ordinary parameters — unlike the admission source,
   * which is a property of the enclosing operation and is read from the ambient
   * context (see `sync/attempt-telemetry.ts`). Never a Context Graph or peer id.
   */
  plane: SyncAttemptPlane;
  phase: SyncAttemptPhase;
}

export async function sendSyncRequest(params: SyncSendParams): Promise<Uint8Array> {
  const workAdmission = params.workAdmission ?? UNRESTRICTED_SYNC_WORK;
  return withSpan(
    'sync.request',
    async () => {
      try {
        const out = await withRetryContext(
    async (attempt) => {
      return runSyncSendAttempt({
        attributes: syncAttemptAttributes({ transport: 'legacy', plane: params.plane, phase: params.phase }),
        signal: params.signal,
        checkpoint: () => throwIfAborted(params.signal),
        request: async () => {
          assertSyncWorkAdmission(workAdmission);
          try { return await params.requestFactory(); }
          catch (error) { throw toSyncLocalRequestFailureError(error); }
        },
        admit: (requestBytes) => {
          const requestedTimeoutMs = params.attemptTimeoutMs?.(attempt)
            ?? (typeof params.timeoutMs === 'function' ? params.timeoutMs(attempt.remainingAttempts) : params.timeoutMs);
          const timeoutMs = workAdmission.admitTimeout(requestedTimeoutMs);
          const messageId = randomUUID();
          params.assertPageAvailable?.();
          return () => params.send(params.remotePeerId, params.protocolId, requestBytes, timeoutMs, messageId, params.signal);
        },
        mapSendFailure: toSyncTransportFailureError,
        response: 'validate', validate: params.validateResponse,
      });
    },
    {
      maxAttempts: params.retryAttempts,
      baseDelayMs: 1000,
      signal: params.signal,
      // A responder that says it cannot serve the request would say so again:
      // the same request is not sent a second time within this fetch. A request
      // that could not be built because the owner of its chain reads has ended
      // (a node shutting down) cannot be built on a retry either.
      isRetryable: (error) => params.signal?.aborted !== true
        && !(error instanceof SyncWorkAdmissionExhaustedError)
        && !(error instanceof SyncNotSentError)
        && readSyncNotServableReply(error) === null
        && params.failsAgain?.(error) !== true
        && !(isSyncLocalRequestFailure(error) && activeRpcRequestAbortSignal()?.aborted === true)
        && workAdmission.canAdmitWork(),
      onRetry: params.onRetry,
    },
        );
        getMetrics().syncRequestTotal.add(1, { outcome: 'ok', protocol_id: params.protocolId });
        return out;
      } catch (err) {
        getMetrics().syncRequestTotal.add(1, { outcome: 'error', protocol_id: params.protocolId });
        throw err;
      }
    },
    { attributes: { 'dkg.protocol_id': params.protocolId } },
  );
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw asAbortError(signal.reason);
}

function asAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    if (reason.name === 'AbortError') return reason;
    const err = new Error(reason.message || 'aborted');
    err.name = 'AbortError';
    (err as Error & { cause?: unknown }).cause = reason;
    return err;
  }
  const err = new Error(typeof reason === 'string' ? reason : 'aborted');
  err.name = 'AbortError';
  return err;
}
