import { AsyncLocalStorage } from 'node:async_hooks';
export type { SyncPageFetchOptions } from './sync-page-fetch-options.js';
import { eligibleDurableBoundarySource, type VerifiedDurableBoundary } from '../durable-recovery-boundary-seed.js';
import {
  assertSyncWorkAdmission,
  composeSyncWorkAdmission,
  SyncWorkAdmissionExhaustedError,
  type SyncWorkAdmission,
} from '../work-admission.js';
import type { OperationContext } from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import {
  sendSyncRequest,
  type SingleUseSyncSender,
} from '../../p2p/sync-transport.js';
import {
  isKnownRetryableSyncTransportInterruption,
  isSyncBackoffWorthyError,
  isSyncTransportFailure,
  isSyncValidationRejection,
  toSyncFailedAfterAnswerError,
  toSyncPeerRespondedError,
} from '../error-tags.js';
import { syncPlaneFor } from '../attempt-telemetry.js';
import { appendInPlace } from '../append-in-place.js';
import type { SyncPhase } from '../auth/request-build.js';
import { exactAssetFilterKey } from '../exact-assets.js';
import { decodeNegotiatedExactSyncResponse, EXACT_SYNC_GZIP_ENCODING, resolveExactSyncGzipProfile } from '../wire-compression.js';
import {
  getSyncCheckpointKey,
  type DurableManifestDigest,
  type DurableManifestPrefixDigest,
  type SyncCheckpointScope,
  type SyncCheckpointStore,
} from '../checkpoint/state.js';
import {
  resolveManifestResumePlan,
  resolveResponderSessionLossCleanup,
} from './manifest-resume-policy.js';
import {
  createDurableDataSyncSessionId,
  createSyncResponderSessionId,
  DURABLE_DATA_SYNC_SESSION_TTL_MS,
} from '../durable-session.js';
import {
  createRequesterPhaseTelemetry,
  estimateQuadHeapBytes,
} from '../memory-telemetry.js';
import {
  SYNC_PAGE_SIZE,
  SYNC_PAGE_GROWTH_SUCCESS_THRESHOLD,
  SYNC_REQUEST_INITIAL_PAGE_SIZE,
  SYNC_REQUEST_SAFE_PAGE_SIZE,
} from '../../dkg-agent-constants.js';
import {
  sharedMemoryCompletionFields,
  type SharedMemoryCompletionFields,
  type SharedMemoryWorkOutcome,
} from '../shared-memory-completion.js';

const MAX_UNFINISHED_SYNC_RESPONDER_SESSIONS = 4096;
type UnfinishedSyncResponderSession = {
  syncSessionId: string;
  expiresAt: number;
  manifestDigest?: DurableManifestDigest;
  responderSessionOffset?: number;
};

const unfinishedSyncResponderSessions = new Map<string, UnfinishedSyncResponderSession>();

function getUnfinishedSyncResponderSession(
  checkpointKey: string,
  manifestDigest: DurableManifestDigest | undefined,
  now = Date.now(),
): UnfinishedSyncResponderSession | undefined {
  const session = unfinishedSyncResponderSessions.get(checkpointKey);
  if (!session) return undefined;
  if (session.expiresAt > now && session.manifestDigest === manifestDigest) return session;
  unfinishedSyncResponderSessions.delete(checkpointKey);
  return undefined;
}

function rememberUnfinishedSyncResponderSession(checkpointKey: string, session: UnfinishedSyncResponderSession, now = Date.now()): void {
  if (session.expiresAt <= now) {
    unfinishedSyncResponderSessions.delete(checkpointKey);
    return;
  }
  if (!unfinishedSyncResponderSessions.has(checkpointKey) && unfinishedSyncResponderSessions.size >= MAX_UNFINISHED_SYNC_RESPONDER_SESSIONS) {
    const oldest = unfinishedSyncResponderSessions.keys().next().value;
    if (oldest) unfinishedSyncResponderSessions.delete(oldest);
  }
  unfinishedSyncResponderSessions.set(checkpointKey, session);
}

function getPersistedSyncResponderSession(
  checkpoint: ReturnType<SyncCheckpointStore['get']>,
  manifestDigest: DurableManifestDigest | undefined,
  now = Date.now(),
): UnfinishedSyncResponderSession | undefined {
  if (
    !checkpoint?.responderSessionId
    || checkpoint.manifestDigest !== manifestDigest
    || !Number.isSafeInteger(checkpoint.responderSessionExpiresAtMs)
    || (checkpoint.responderSessionExpiresAtMs ?? 0) <= now
  ) return undefined;
  return {
    syncSessionId: checkpoint.responderSessionId,
    expiresAt: checkpoint.responderSessionExpiresAtMs!,
    ...(checkpoint.responderSessionOffset !== undefined
      ? { responderSessionOffset: checkpoint.responderSessionOffset }
      : {}),
    ...(checkpoint.manifestDigest ? { manifestDigest: checkpoint.manifestDigest } : {}),
  };
}

function persistUnfinishedSyncResponderSession(
  checkpointStore: SyncCheckpointStore,
  checkpointKey: string,
  session: UnfinishedSyncResponderSession,
  manifestDigest: DurableManifestDigest | undefined,
  manifestPrefixDigest: DurableManifestPrefixDigest | undefined,
  responderSessionOffset: number,
  now = Date.now(),
): void {
  rememberUnfinishedSyncResponderSession(checkpointKey, {
    ...session,
    responderSessionOffset,
    ...(manifestDigest ? { manifestDigest } : {}),
  }, now);
  checkpointStore.setResponderSession?.(
    checkpointKey,
    session.syncSessionId,
    session.expiresAt,
    now,
    manifestDigest,
    manifestPrefixDigest,
    responderSessionOffset,
  );
}

function forgetUnfinishedSyncResponderSession(
  checkpointStore: SyncCheckpointStore,
  checkpointKey: string,
): void {
  unfinishedSyncResponderSessions.delete(checkpointKey);
  checkpointStore.clearResponderSession?.(checkpointKey);
}

/**
 * Delete both halves of a requester checkpoint.
 *
 * The responder token has a process-local compatibility cache in addition to
 * the injected store. Callers that own final verification/storage therefore
 * use this helper when the paired offset is no longer resumable; deleting only
 * the store entry would strand a never-reused scoped token in that cache.
 */
export function deleteSyncPageCheckpoint(
  checkpointStore: SyncCheckpointStore,
  checkpointKey: string,
): void {
  unfinishedSyncResponderSessions.delete(checkpointKey);
  checkpointStore.delete(checkpointKey);
}

export function isSyncResponderSessionInvalidError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const message = err.message.toLowerCase();
  return message.includes('sync session') && (
    message.includes('superseded')
    || message.includes('expired')
  );
}

function usesResponderSession(includeSharedMemory: boolean, phase: SyncPhase): boolean {
  void includeSharedMemory;
  return phase !== 'snapshot';
}

function createResponderSessionId(includeSharedMemory: boolean, phase: SyncPhase): string {
  if (!includeSharedMemory && phase === 'data') return createDurableDataSyncSessionId();
  return createSyncResponderSessionId(`${includeSharedMemory ? 'swm' : 'durable'}-${phase}`);
}

interface SyncPageResultFields {
  quads: Quad[];
  /** Absolute raw responder row coordinate for every retained quad. */
  quadRawOffsets?: number[];
  bytesReceived: number;
  /** Actual inflated/plain body bytes used by cumulative admission, separate from wire telemetry. */
  decodedBytesReceived?: number;
  /** Verified manifest coordinate used by checkpoint/materialization logic. */
  resumedFromOffset: number;
  /** Raw responder-session coordinate used on the wire for this invocation. */
  rawResumedFromOffset?: number;
  /**
   * True only when this phase started without reusing a requester-side
   * responder snapshot token. Optional for rolling deep-import compatibility;
   * proof-sensitive callers must treat an omitted value as unknown.
   */
  responderSessionStartedFresh?: boolean;
  /** META generation actually used to authorize this DATA continuation. */
  manifestDigest?: DurableManifestDigest;
  nextOffset: number;
  /** Raw responder-session coordinate after the last accepted page. */
  rawNextOffset?: number;
  checkpointKey: string;
  /**
   * Retryable transport interruptions this fetch went through: page attempts
   * that were sent again, and the one that ended the fetch with an accepted
   * prefix. Omitted when there were none, so a fetch that ran into its
   * deadline on a quiet transport and one whose stream kept breaking differ.
   */
  transportInterruptions?: number;
}

/**
 * Page completion prevents a local scheduler yield from being paired with a
 * contradictory successful completion at construction time.
 */
export type SyncPageResult = SyncPageResultFields & SharedMemoryCompletionFields;

export interface SyncPageProgress {
  readonly resumedFromOffset: number;
  readonly nextOffset: number;
  readonly acceptedQuads: number; readonly acceptedHeapBytesEstimate: number;
  readonly pageQuads: readonly Quad[];
}

function acceptedIncompletePrefixResult(
  result: SyncPageResultFields,
): SyncPageResult {
  return {
    ...result,
    ...sharedMemoryCompletionFields('timed-out'),
  };
}

type SyncAdmissionTerminalOutcome = Extract<
  SharedMemoryWorkOutcome,
  'timed-out' | 'local-budget-yield'
>;

function syncAdmissionTerminalOutcome(
  error: unknown,
): SyncAdmissionTerminalOutcome | undefined {
  if (!(error instanceof SyncWorkAdmissionExhaustedError)) return undefined;
  return error.outcome === 'timed_out' ? 'timed-out' : 'local-budget-yield';
}

/** Canonical transport path identity for learned requester page sizing. */
export interface SyncPageSizeProfileScope {
  remotePeerId: string;
  contextGraphId: string;
  includeSharedMemory: boolean;
  phase: SyncPhase;
  /** Compression changes path capacity; keep its learned stalls separate. */
  responseEncoding?: typeof EXACT_SYNC_GZIP_ENCODING;
}

const DEFAULT_SYNC_PAGE_SIZE_PROFILE_TTL_MS = 10 * 60_000;
const DEFAULT_SYNC_PAGE_SIZE_PROFILE_MAX_ENTRIES = 4_096;

/** Bounded agent-local memory for path/CG/phase page-size learning. */
export class SyncPageSizeProfileCache {
  private readonly entries = new Map<
    string,
    { preferredPageSize: number; touchedAt: number }
  >();

  constructor(
    private readonly maxEntries = DEFAULT_SYNC_PAGE_SIZE_PROFILE_MAX_ENTRIES,
    private readonly ttlMs = DEFAULT_SYNC_PAGE_SIZE_PROFILE_TTL_MS,
  ) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('Sync page-size profile maxEntries must be a positive integer');
    }
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) {
      throw new RangeError('Sync page-size profile ttlMs must be a positive integer');
    }
  }

  preferred(scope: SyncPageSizeProfileScope, now = Date.now()): number | undefined {
    const key = this.key(scope);
    const existing = this.entries.get(key);
    if (!existing) return undefined;
    if (now - existing.touchedAt >= this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh insertion order as a small LRU; this also avoids scanning the
    // whole map on each access.
    this.entries.delete(key);
    existing.touchedAt = now;
    this.entries.set(key, existing);
    return existing.preferredPageSize;
  }

  remember(
    scope: SyncPageSizeProfileScope,
    preferredPageSize: number,
    now = Date.now(),
  ): void {
    if (!Number.isSafeInteger(preferredPageSize) || preferredPageSize < 1) {
      throw new RangeError('Sync page-size preference must be a positive integer');
    }
    const key = this.key(scope);
    // Writes are touches too: refresh TTL/LRU metadata at the same boundary
    // that validates and stores the learned preference.
    this.entries.delete(key);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { preferredPageSize, touchedAt: now });
  }

  private key(scope: SyncPageSizeProfileScope): string {
    // Keep this identity beside the requester policy it controls. This is
    // transport-capacity memory, so transfer identity (graph URI, snapshot,
    // delta watermark, recovery, exact assets, scope, and limits) is
    // intentionally excluded. The lifecycle wrapper owns only the bounded
    // agent-local cache, not these grouping rules.
    return JSON.stringify([
      scope.remotePeerId,
      scope.contextGraphId,
      scope.includeSharedMemory ? 'swm' : 'vm',
      scope.phase,
      scope.responseEncoding ?? null,
    ]);
  }
}

type PageSizeAdjustment = {
  previousPageSize: number;
  currentPageSize: number;
};

/** Owns the adaptive requester page-size state machine for one fetch. */
class AdaptiveSyncPageSizer {
  private readonly safePageSize: number;

  private activePageSize: number;

  private consecutiveSuccessfulPages = 0;

  constructor(
    private readonly syncPageSize: number,
    private readonly usesByteBudgetPagination: boolean,
    preferredPageSize?: number,
    private readonly rememberPreferredPageSize?: (pageSize: number) => void,
  ) {
    this.safePageSize = Math.min(syncPageSize, SYNC_REQUEST_SAFE_PAGE_SIZE);
    const initialPageSize = Math.min(syncPageSize, SYNC_REQUEST_INITIAL_PAGE_SIZE);
    this.activePageSize = Number.isSafeInteger(preferredPageSize)
      ? Math.max(this.safePageSize, Math.min(syncPageSize, preferredPageSize!))
      : Math.max(this.safePageSize, initialPageSize);
  }

  current(): number {
    return this.activePageSize;
  }

  onRetryFailure(error: unknown, signal?: AbortSignal): PageSizeAdjustment {
    const previousPageSize = this.activePageSize;
    if (this.canLearnFromFailure(error, signal)) {
      if (this.activePageSize > this.safePageSize) {
        // The transport has only three total attempts. Jump to the proven
        // frame-safe floor immediately; sustained success probes upward again.
        this.activePageSize = this.safePageSize;
      }
      this.rememberCurrentPageSize();
    }
    // Every failed retry breaks a success streak, even when it originated
    // locally and therefore cannot teach us anything about path capacity.
    this.consecutiveSuccessfulPages = 0;
    return { previousPageSize, currentPageSize: this.activePageSize };
  }

  onTerminalFailure(error: unknown, signal?: AbortSignal): PageSizeAdjustment {
    const previousPageSize = this.activePageSize;
    if (
      this.canLearnFromFailure(error, signal)
      && this.activePageSize > this.safePageSize
    ) {
      this.activePageSize = this.safePageSize;
      this.rememberCurrentPageSize();
    }
    return { previousPageSize, currentPageSize: this.activePageSize };
  }

  onPageSuccess(): void {
    this.rememberCurrentPageSize();
    if (this.usesByteBudgetPagination && this.activePageSize < this.syncPageSize) {
      this.consecutiveSuccessfulPages += 1;
      if (this.consecutiveSuccessfulPages >= SYNC_PAGE_GROWTH_SUCCESS_THRESHOLD) {
        this.activePageSize = Math.min(
          this.syncPageSize,
          this.activePageSize * 2,
        );
        this.rememberCurrentPageSize();
        this.consecutiveSuccessfulPages = 0;
      }
    } else {
      this.consecutiveSuccessfulPages = 0;
    }
  }

  private canLearnFromFailure(error: unknown, signal?: AbortSignal): boolean {
    return signal?.aborted !== true && shouldReducePageSize(error);
  }

  private rememberCurrentPageSize(): void {
    this.rememberPreferredPageSize?.(this.activePageSize);
  }
}


export class SyncPageAccumulationLimitError extends Error {
  readonly code = 'SYNC_PAGE_ACCUMULATION_LIMIT' as const;

  responderSessionStartedFresh?: boolean;

  constructor(
    readonly dimension: 'bytes' | 'quads' | 'heap-bytes',
    readonly actual: number,
    readonly limit: number,
  ) {
    super(`Sync phase ${dimension} accumulation ${actual} exceeds limit ${limit}`);
    this.name = 'SyncPageAccumulationLimitError';
  }
}

interface FetchSyncPagesParams {
  /** Compatibility entry point only; the stateful implementation requires this. */
  workAdmission?: SyncWorkAdmission;
  ctx: OperationContext;
  remotePeerId: string;
  contextGraphId: string;
  includeSharedMemory: boolean;
  phase: SyncPhase;
  graphUri: string;
  snapshotRef?: string;
  deadline: number;
  syncPageTimeoutMs: number;
  syncRouterAttempts: number;
  syncPageRetryAttempts: number;
  syncPageSize: number;
  syncDeniedResponse: string;
  signal?: AbortSignal;
  /**
   * Additional response-body sentinels that also mean "ACL denied". Exists so
   * this requester keeps recognising the legacy `#DKG-SYNC-ACCESS-DENIED`
   * marker emitted by older (pre-sync-refactor) responders while they are
   * still around during a rolling upgrade. Without this, a legacy denial
   * would be parsed as N-quads, yield 0 triples, and silently get classified
   * as "peer had nothing to send" instead of flipping `deniedPhases`. Empty
   * / unset means only `syncDeniedResponse` is treated as a denial. Callers
   * that don't care about legacy compatibility can omit this. (tier-4 G1)
   */
  extraDeniedResponses?: readonly string[];
  debugSyncProgress: boolean;
  protocolSync: string;
  checkpointStore: SyncCheckpointStore;
  /**
   * Discard both the saved offset and the requester-side responder-session
   * token before this fetch. A caller applying an authoritative snapshot uses
   * this to guarantee that offset zero carries a NEW syncSessionId, which
   * forces the responder to rebuild its cached row list instead of replaying
   * an unfinished session's stale offset-zero view.
   */
  forceFreshSession?: boolean;
  /** Enforces generation identity for durable DATA continuation state. */
  manifestDigest?: DurableManifestDigest;
  durableResumeBoundary?: VerifiedDurableBoundary;
  /** Allows a changed generation to retain a cryptographically identical prefix. */
  manifestPrefixDigestAtOffset?: (
    offset: number,
  ) => DurableManifestPrefixDigest | undefined;
  /**
   * R9/R10 — member SWM recovery marker. Forks BOTH the checkpoint namespace
   * (R10: distinct `|recovery` cursor + responder-session scope so it never
   * mutates the shared incremental-sync cursor) AND the request envelope (R9:
   * forwarded to `buildSyncRequest` so the responder gates it via the strict
   * members-only `isMemberRecoveryAuthorized`). Default false ⇒ normal sync.
   */
  recovery?: boolean;
  buildSyncRequest: (contextGraphId: string, offset: number, limit: number, includeSharedMemory: boolean, remotePeerId: string, phase?: SyncPhase, snapshotRef?: string, sinceBatchId?: string, syncSessionId?: string, recovery?: boolean, assetUals?: string[]) => Promise<Uint8Array>;
  /**
   * Phase C — optional, gap-safe delta-sync high-water mark. Forwarded to the
   * responder for the durable DATA phase so it returns only KAs with
   * `dkg:batchId > sinceBatchId`. MUST originate from a CONTIGUOUS watermark
   * (never local MAX, which would skip gaps). Omitted ⇒ full scan.
   */
  sinceBatchId?: string;
  /** Exact KAs requested by VM recovery. Undefined retains ordinary full sync. */
  assetUals?: string[];
  /** Explicit local negotiated profile; never inferred from an unsolicited response marker. */
  responseEncoding?: typeof EXACT_SYNC_GZIP_ENCODING;
  /** Selected-SWM-only policy for returning a validated incomplete prefix. */
  returnAcceptedPrefixOnRetryableTransportFailure?: boolean;
  /** Isolates an internal requester whose retained prefix is not shareable. */
  requesterScope?: SyncCheckpointScope;
  /** Delete both offset and responder-session state on every terminal path. */
  ephemeralRequesterState?: boolean;
  /** Optional cumulative ceilings for proof-sensitive narrow fetches. */
  maxAcceptedBytes?: number;
  maxAcceptedQuads?: number;
  /** Retained V8 heap estimate; checked before each parsed page is appended. */
  maxAcceptedHeapBytesEstimate?: number;
  /** Soft, progress-only page boundary; never interrupts an in-flight request. */
  shouldStopAfterPage?: (progress: SyncPageProgress) => boolean;
  /** Told the rows of each page as it is accepted; it cannot stop the fetch. */
  onRowsAccepted?: (rows: number) => void;
  /**
   * Told as the transport writes each attempt of a page request to a stream
   * to the peer; the call it returns is told when that attempt ends, answered
   * or not. Building a request, admitting, routing, dialing or queueing it
   * here, and the pause before a retry are this node's time, and are never told.
   */
  onRequestSent?: () => () => void;
  /** Optional bounded agent-local profiles keyed inside the requester. */
  pageSizeProfileCache?: SyncPageSizeProfileCache;
  parseAndFilter: (nquadsText: string, graphUri: string, contextGraphId: string) => Promise<{ quads: Quad[]; totalQuads: number }>;
  /**
   * Per-attempt send hook. `DKGAgent`'s production adapter sends raw
   * via `messenger.sendToPeer` (ProtocolRouter pass-through), not
   * `messenger.sendReliable`, because sync is intentionally off the
   * Universal Messenger substrate. `sendSyncRequest` still mints a
   * fresh `messageId` per retry attempt for transport-surface
   * stability and older test adapters that record it. Stable IDs were
   * explored on this PR (codex review #569 follow-ups #1, #4, #5,
   * #6, #7, #8) but every variant either defeated sender-side dedup OR
   * enabled silent replay of stale cached responses past sync's
   * app-layer freshness gate (`SYNC_AUTH_MAX_AGE_MS`). Fresh-per-
   * attempt is the only design that holds under all timing scenarios —
   * see jsdoc on `sendSyncRequest` for the full rationale. Production creates
   * this hook with `createSingleUseSyncSender`, which prevents lower layers
   * from replaying an envelope before the outer retry can rebuild it.
   */
  send: SingleUseSyncSender;
  logWarn: (ctx: OperationContext, message: string) => void;
  logInfo: (ctx: OperationContext, message: string) => void;
  logDebug: (ctx: OperationContext, message: string) => void;
}

function decodeSyncResponse(responseBytes: Uint8Array): string {
  return new TextDecoder().decode(responseBytes).trim();
}

// Compatibility-only: current responders must not emit this body on the
// unchanged sync protocol, but requesters may still meet A2 pre-fix peers
// during local/integration rolling tests. Treat it as retryable, not EOF.
const LEGACY_SYNC_BUSY_RESPONSE = '__DKG_SYNC_BUSY__';

function makeLegacySyncBusyError(remotePeerId: string, contextGraphId: string, phase: SyncPhase): Error {
  return new Error(`Legacy sync responder busy at ${remotePeerId} for "${contextGraphId}" (${phase})`);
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

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw asAbortError(signal.reason);
}

function shouldReducePageSize(error: unknown): boolean {
  // Request construction can fail before a byte leaves this node (wallet,
  // chain RPC, signing). Only a send failure or an explicit responder-capacity
  // rejection is evidence that a smaller page could help.
  return isSyncTransportFailure(error) || (
    isSyncValidationRejection(error) && isSyncBackoffWorthyError(error)
  );
}

function checkpointKeyForFetch(params: FetchSyncPagesParams): string {
  return getSyncCheckpointKey(
    params.remotePeerId,
    params.contextGraphId,
    params.includeSharedMemory,
    params.phase,
    params.snapshotRef,
    params.sinceBatchId,
    params.recovery,
    params.assetUals ? exactAssetFilterKey(params.assetUals) : undefined,
    params.requesterScope,
  );
}

export async function fetchSyncPages(params: FetchSyncPagesParams): Promise<SyncPageResult> {
  // This exported low-level entry point is the deadline-only compatibility
  // boundary. Every requester above it forwards one already-composed
  // capability, and the stateful implementation below requires it.
  const admittedParams: AdmittedFetchSyncPagesParams = {
    ...params,
    workAdmission: params.workAdmission ?? composeSyncWorkAdmission({
      deadline: params.deadline,
    }),
  };
  if (admittedParams.ephemeralRequesterState !== true) {
    return fetchSyncPagesWithState(admittedParams);
  }
  try {
    return await fetchSyncPagesWithState(admittedParams);
  } finally {
    deleteSyncPageCheckpoint(
      admittedParams.checkpointStore,
      checkpointKeyForFetch(admittedParams),
    );
  }
}

type AdmittedFetchSyncPagesParams = FetchSyncPagesParams & {
  workAdmission: SyncWorkAdmission;
};

async function fetchSyncPagesWithState(params: AdmittedFetchSyncPagesParams): Promise<SyncPageResult> {
  const {
    ctx,
    remotePeerId,
    contextGraphId,
    includeSharedMemory,
    phase,
    graphUri,
    snapshotRef,
    syncPageTimeoutMs,
    workAdmission,
    syncPageRetryAttempts,
    syncPageSize,
    syncDeniedResponse,
    signal,
    extraDeniedResponses,
    debugSyncProgress,
    protocolSync,
    checkpointStore,
    forceFreshSession,
    manifestDigest,
    manifestPrefixDigestAtOffset, durableResumeBoundary,
    recovery,
    buildSyncRequest,
    sinceBatchId,
    assetUals,
    responseEncoding,
    returnAcceptedPrefixOnRetryableTransportFailure,
    maxAcceptedBytes,
    maxAcceptedQuads,
    maxAcceptedHeapBytesEstimate,
    shouldStopAfterPage,
    onRowsAccepted,
    onRequestSent,
    pageSizeProfileCache,
    parseAndFilter,
    send,
    logWarn,
    logInfo,
    logDebug,
  } = params;

  const profile = resolveExactSyncGzipProfile({ responseEncoding, includeSharedMemory, phase, assetUals });
  const usesExactGzip = profile !== undefined;
  const admittedByteLimit = profile ? Math.min(maxAcceptedBytes ?? profile.maxInflatedBytes,
    profile.maxInflatedBytes) : maxAcceptedBytes;
  const admittedHeapLimit = profile ? Math.min(maxAcceptedHeapBytesEstimate ?? profile.maxHeapBytesEstimate,
    profile.maxHeapBytesEstimate) : maxAcceptedHeapBytesEstimate;

  const allQuads: Quad[] = [];
  const allQuadRawOffsets: number[] = [];
  // Only durable DATA uses row coordinates for a partial checkpoint.
  // Metadata and shared-memory fetches retain the phase cursor alone.
  let hasCompleteQuadRawOffsetMapping = !includeSharedMemory && phase === 'data';
  // Check for a pre-aborted signal BEFORE starting phase telemetry so a caller
  // that passes an already-aborted signal never records a phase_start without a
  // terminal outcome. Every started phase is guaranteed a finish() below.
  throwIfAborted(signal);
  const phaseTelemetry = createRequesterPhaseTelemetry({ includeSharedMemory, phase });
  const checkpointKey = checkpointKeyForFetch(params);
  const existingCheckpoint = checkpointStore.get(checkpointKey);
  const proposedCheckpoint = !forceFreshSession && !includeSharedMemory && phase === 'data' && assetUals === undefined
    ? eligibleDurableBoundarySource(checkpointStore, checkpointKey, durableResumeBoundary) : undefined;
  const usesPageSession = usesResponderSession(includeSharedMemory, phase);
  const sessionStartedAt = Date.now();
  // A cache-only token cannot resurrect a completed snapshot at offset zero.
  const existingSession = usesPageSession && existingCheckpoint
    ? getPersistedSyncResponderSession(existingCheckpoint, manifestDigest, sessionStartedAt)
      ?? getUnfinishedSyncResponderSession(checkpointKey, manifestDigest, sessionStartedAt)
    : undefined;
  const plan = resolveManifestResumePlan({ checkpoint: existingCheckpoint, proposedCheckpoint,
    manifestDigest, prefixDigestAtOffset: manifestPrefixDigestAtOffset,
    hasExactAssetFilter: assetUals !== undefined, usesPageSession, forceFreshSession,
    savedResponderSessionOffset: existingSession?.responderSessionOffset, nowMs: sessionStartedAt });
  // Apply the final binding exactly once. A proposed source never becomes an
  // intermediate persisted checkpoint, and cannot carry another peer's token.
  if (plan.checkpointAction === 'reset' || plan.checkpointAction === 'replace') {
    deleteSyncPageCheckpoint(checkpointStore, checkpointKey);
  }
  if (plan.checkpointAction === 'replace' || plan.checkpointAction === 'upgrade') {
    const update = plan.update;
    checkpointStore.setManifestBoundOffset(checkpointKey, update.offset, update.manifestDigest,
      update.nowMs, update.manifestPrefixDigest);
    if (existingCheckpoint?.manifestDigest !== update.manifestDigest) logInfo(ctx,
      `Reusing verified durable prefix for "${contextGraphId}" through offset ${update.offset} after META generation change`);
  }
  const checkpoint = checkpointStore.get(checkpointKey);
  if (!checkpoint) unfinishedSyncResponderSessions.delete(checkpointKey);
  // A kept session lets a transfer go on where it stopped. An asset selection
  // that starts at its first row has nothing to go on with, and the peer may
  // refuse that session until it ends, because its store has changed since.
  const startsSelectionAgain = !includeSharedMemory && phase === 'data' && assetUals !== undefined
    && plan.resume.kind === 'fresh';
  const savedResponderSession = plan.checkpointAction === 'reset' || plan.checkpointAction === 'replace'
    || startsSelectionAgain ? undefined : existingSession;
  const responderSessionStartedFresh = savedResponderSession === undefined;
  const responderResumeDecision = plan.resume;
  const verifiedOffset = responderResumeDecision.verifiedOffset;
  let offset = responderResumeDecision.rawOffset;
  const responderSessionNeedsPriming = responderResumeDecision.kind === 'prime';
  const resumedFromOffset = verifiedOffset;
  const rawResumedFromOffset = offset;
  const verifiedResumePrefixDigest = resumedFromOffset > 0
    ? manifestPrefixDigestAtOffset?.(resumedFromOffset)
    : undefined;
  const responderSessionLossCleanup = resolveResponderSessionLossCleanup({
    usesPageSession,
    hasExactAssetFilter: assetUals !== undefined,
    checkpoint,
    manifestDigest,
    verifiedOffset: resumedFromOffset,
    rawOffset: rawResumedFromOffset,
    prefixDigestAtOffset: verifiedResumePrefixDigest,
    supportsSessionClear: checkpointStore.clearResponderSession !== undefined,
  });
  let bytesReceived = 0;
  let decodedBytesReceived = 0;
  let decodedRowsReceived = 0;
  const decodePage = async (page: { bytes: Uint8Array; body: string }) => {
    const decoded = await decodeNegotiatedExactSyncResponse(page.bytes, { allowCompression: usesExactGzip, signal,
      maxInflatedBytes: usesExactGzip ? Math.max(0, admittedByteLimit! - decodedBytesReceived) : undefined });
    const nextDecodedBytes = decodedBytesReceived + decoded.bytes.byteLength;
    if (admittedByteLimit !== undefined && nextDecodedBytes > admittedByteLimit) {
      throw new SyncPageAccumulationLimitError('bytes', nextDecodedBytes, admittedByteLimit);
    }
    const nextDecodedRows = decodedRowsReceived + (decoded.rows ?? 0);
    if (profile && nextDecodedRows > profile.maxRows) {
      throw new SyncPageAccumulationLimitError('quads', nextDecodedRows, profile.maxRows);
    }
    decodedBytesReceived = nextDecodedBytes; decodedRowsReceived = nextDecodedRows;
    // The response validator already decoded these wire bytes (GH#1665). Reuse
    // that text unless the negotiated decode produced new bytes, which only an
    // inflated gzip frame does.
    return decoded.bytes === page.bytes ? page.body : decodeSyncResponse(decoded.bytes);
  };
  let acceptedHeapBytesEstimate = 0;
  let responsePages = 0;
  let transportInterruptions = 0;
  let admissionOutcome: SyncAdmissionTerminalOutcome | undefined;
  let yielded = false;
  // Ordinary unknown paths start conservatively; a bounded exact singleton
  // starts at its negotiated ceiling. Keep previously learned stalls within
  // that encoding profile and reduce
  // within the existing bounded retry budget if a response cannot traverse
  // the wire.
  // ProtocolRouter may surface an oversized response as a generic stream reset,
  // so the reduction intentionally applies to any retryable transport failure.
  // A transient failure merely makes the remainder of this phase conservative;
  // it never changes offsets or responder-session identity.
  // Byte-budget pagination: a SHORT page is NOT EOF — only an empty response is
  // (see the loop's EOF checks). This is a REQUESTER-SIDE default derived from
  // `syncPageSize > SYNC_PAGE_SIZE` (the fetch wrapper passes
  // a ceiling above SYNC_PAGE_SIZE for every phase), NOT a wire-negotiated
  // capability. Durable meta relies on it: since #1916 the responder byte-caps
  // durable-meta pages, so a page can be short for byte reasons; a requester
  // that treated "short = EOF" for meta could end the phase early. Every
  // testnet-canary+ requester uses a byte-budget ceiling here, so short≠EOF holds for meta and
  // data alike; a pre-canary requester using the 500-row cap is the only one
  // that would regress, and only on an oversized (>4 MiB) meta subject.
  const usesByteBudgetPagination = usesExactGzip || syncPageSize > SYNC_PAGE_SIZE;
  const pageSizeProfileScope = {
    remotePeerId,
    contextGraphId,
    includeSharedMemory,
    phase,
    responseEncoding: profile?.responseEncoding,
  } satisfies SyncPageSizeProfileScope;
  const adaptivePageSizer = new AdaptiveSyncPageSizer(
    syncPageSize,
    usesByteBudgetPagination,
    pageSizeProfileCache?.preferred(pageSizeProfileScope) ?? (usesExactGzip ? syncPageSize : undefined),
    pageSizeProfileCache
      ? (pageSize) => pageSizeProfileCache.remember(pageSizeProfileScope, pageSize)
      : undefined,
  );
  let successfulPageSize = adaptivePageSizer.current();
  const responderSession = usesPageSession
    ? {
      syncSessionId: savedResponderSession?.syncSessionId ?? createResponderSessionId(includeSharedMemory, phase),
      expiresAt: savedResponderSession?.expiresAt ?? sessionStartedAt + DURABLE_DATA_SYNC_SESSION_TTL_MS,
      responderSessionOffset: savedResponderSession?.responderSessionOffset ?? rawResumedFromOffset,
      ...(manifestDigest ? { manifestDigest } : {}),
    }
    : undefined;

  const retainResponderSession = () => {
    if (!responderSession) return;
    // Fetch owns the token's liveness, not durable progress. Keep its raw
    // coordinate paired with the verified starting boundary until settlement
    // commits a new boundary. Fetched progress belongs only to the result.
    persistUnfinishedSyncResponderSession(checkpointStore, checkpointKey, {
      ...responderSession,
      expiresAt: responsePages > 0
        ? Date.now() + DURABLE_DATA_SYNC_SESSION_TTL_MS : responderSession.expiresAt,
    }, manifestDigest, manifestPrefixDigestAtOffset?.(resumedFromOffset),
    !includeSharedMemory && phase === 'data' && manifestDigest !== undefined
      ? rawResumedFromOffset : offset);
  };

  // The transport calls this once per physical attempt, and tells it once it
  // writes the attempt's request to a stream to the peer: each attempt is told
  // on its own, from that write until its send settles, and nothing is told
  // while this node still admits, routes, dials or queues it, or after the send
  // settled.
  // A pooled write can run in the previous request's async context.
  const submitted = onRequestSent && AsyncLocalStorage.bind(onRequestSent);
  const sendTellingEachAttempt: SingleUseSyncSender = submitted
    ? async (peerId, protocolId, data, timeoutMs, messageId, signal) => {
      let attemptEnded: (() => void) | undefined;
      let settled = false;
      try {
        return await send(peerId, protocolId, data, timeoutMs, messageId, signal, {
          onSubmitted: () => { if (!settled) attemptEnded ??= submitted(); },
        });
      } finally {
        settled = true;
        attemptEnded?.();
      }
    }
    : send;

  const requestPage = async (
    requestOffset: number,
    selectPageSize: () => number,
    onRetry: (attempt: number, delay: number, error: unknown) => void,
  ): Promise<{ bytes: Uint8Array; body: string }> => {
    // Validation and parsing share this one decoded body. Keep it scoped to a
    // single page request so a rejected retry can never leak its sentinel or
    // payload into a later accepted attempt.
    let decodedBody: string | undefined;
    const bytes = await sendSyncRequest({
      remotePeerId,
      // Leave part of this round for a fresh request after a stalled attempt.
      // Recompute after authentication on every retry; transport admission then
      // applies the remaining monotonic private-job allowance.
      timeoutMs: syncPageTimeoutMs,
      attemptTimeoutMs: ({ remainingAttempts }) => Math.min(
        syncPageTimeoutMs,
        Math.max(1, Math.floor(Math.max(0, params.deadline - Date.now()) / remainingAttempts)),
      ),
      workAdmission,
      retryAttempts: syncPageRetryAttempts,
      signal,
      contextGraphId,
      offset: requestOffset,
      protocolId: protocolSync,
      plane: syncPlaneFor(includeSharedMemory),
      phase,
      requestFactory: async () => {
        throwIfAborted(signal);
        successfulPageSize = selectPageSize();
        const request = await buildSyncRequest(
          contextGraphId,
          requestOffset,
          successfulPageSize,
          includeSharedMemory,
          remotePeerId,
          phase,
          snapshotRef,
          sinceBatchId,
          responderSession?.syncSessionId,
          recovery,
          assetUals,
        );
        throwIfAborted(signal);
        return request;
      },
      send: sendTellingEachAttempt,
      validateResponse: (responseBytes) => {
        decodedBody = decodeSyncResponse(responseBytes);
        if (decodedBody === LEGACY_SYNC_BUSY_RESPONSE) {
          throw makeLegacySyncBusyError(remotePeerId, contextGraphId, phase);
        }
      },
      onRetry,
    });
    if (decodedBody === undefined) {
      throw new Error('Sync response validator did not decode the accepted page');
    }
    return { bytes, body: decodedBody };
  };

  try {
    if (
      responderSessionNeedsPriming
      && responderSession
      && resumedFromOffset > 0
    ) {
      // A responder session owns an immutable raw-row coordinate system and
      // refuses an unseen token at offset>0. Seed the new generation with one
      // ordinary offset-zero page, discard those already-verified rows, then
      // jump to the cryptographically identical manifest boundary. This costs
      // one bounded page instead of replaying the entire verified prefix.
      const primePageSize = Math.min(
        syncPageSize,
        Math.max(adaptivePageSizer.current(), SYNC_PAGE_SIZE + 1),
      );
      const primePage = await requestPage(
        0,
        () => primePageSize,
        (attempt, delay, err) => {
          logWarn(
            ctx,
            `Sync generation-prime retry ${attempt}/${syncPageRetryAttempts} for offset 0 `
            + `(delay ${Math.round(delay)}ms): ${err instanceof Error ? err.message : String(err)}`,
          );
        },
      );
      const primeBytes = primePage.bytes;
      throwIfAborted(signal);
      const nextBytesReceived = bytesReceived + primeBytes.byteLength;
      if (admittedByteLimit !== undefined && nextBytesReceived > admittedByteLimit) {
        throw toSyncPeerRespondedError(new SyncPageAccumulationLimitError(
          'bytes', nextBytesReceived, admittedByteLimit,
        ));
      }
      let primeBody: string;
      try {
        primeBody = await decodePage(primePage);
      } catch (error) {
        // The priming response crossed the wire too. A malformed compressed
        // body or resource refusal cannot be treated as a retryable transport
        // interruption merely because this page precedes the main parse loop.
        throw toSyncPeerRespondedError(error);
      }
      if (
        primeBody === syncDeniedResponse
        || (extraDeniedResponses && extraDeniedResponses.includes(primeBody))
      ) {
        const error = new Error(
          `Sync denied by ${remotePeerId} while priming the new responder generation for "${contextGraphId}" (${phase})`,
        );
        (error as Error & { syncDenied?: boolean }).syncDenied = true;
        throw error;
      }
      if (!primeBody) {
        throw new Error(
          `Durable sync session returned an empty generation-prime page for nonzero offset ${resumedFromOffset}`,
        );
      }
      bytesReceived = nextBytesReceived;
      responsePages += 1;
      phaseTelemetry.recordPage();
      adaptivePageSizer.onPageSuccess();
      logInfo(
        ctx,
        `Primed fresh durable responder generation for "${contextGraphId}" before reusing verified offset ${resumedFromOffset}`,
      );
    }

    while (true) {
      throwIfAborted(signal);
      assertSyncWorkAdmission(workAdmission);

      const curOffset = offset;
      const transportStartedAt = Date.now();
      // The shared request helper rebuilds auth material on every attempt and
      // is also used by generation priming, so both modes keep identical
      // transport/replay semantics.
      const responsePage = await requestPage(
        curOffset,
        () => adaptivePageSizer.current(),
        (attempt, delay, err) => {
          if (isKnownRetryableSyncTransportInterruption(err)) transportInterruptions += 1;
          if (responderSession && curOffset === 0 && isSyncResponderSessionInvalidError(err)) {
            responderSession.syncSessionId = createResponderSessionId(includeSharedMemory, phase);
          }
          const adjustment = adaptivePageSizer.onRetryFailure(err, signal);
          const pageSizeNote = adjustment.currentPageSize < adjustment.previousPageSize
            ? `; reducing page size ${adjustment.previousPageSize}->${adjustment.currentPageSize}`
            : '';
          logWarn(ctx, `Sync page retry ${attempt}/${syncPageRetryAttempts} for offset ${offset} (delay ${Math.round(delay)}ms${pageSizeNote}): ${err instanceof Error ? err.message : String(err)}`);
        },
      );
      const responseBytes = responsePage.bytes;
      const transportDurationMs = Date.now() - transportStartedAt;
      throwIfAborted(signal);
      responsePages += 1;
      phaseTelemetry.recordPage();

      const nextBytesReceived = bytesReceived + responseBytes.byteLength;
      // Bound physical traffic independently of inflation. Gzip permits zero
      // padding, so a tiny decoded page can still occupy a full wire frame.
      if (admittedByteLimit !== undefined && nextBytesReceived > admittedByteLimit) {
        throw toSyncPeerRespondedError(new SyncPageAccumulationLimitError(
          'bytes', nextBytesReceived, admittedByteLimit,
        ));
      }

      let parsed: { quads: Quad[]; totalQuads: number; sourceIndexes?: number[] };
      let decodeDurationMs = 0;
      let parseDurationMs = 0;
      try {
        const decodeStartedAt = Date.now();
        const nquadsText = await decodePage(responsePage);
        decodeDurationMs = Date.now() - decodeStartedAt;
        bytesReceived = nextBytesReceived;
        if (
          nquadsText === syncDeniedResponse ||
          (extraDeniedResponses && extraDeniedResponses.includes(nquadsText))
        ) {
          const error = new Error(`Sync denied by ${remotePeerId} for "${contextGraphId}" (${phase})`);
          (error as Error & { syncDenied?: boolean }).syncDenied = true;
          throw error;
        }
        if (!nquadsText) break;

        const parseStartedAt = Date.now();
        parsed = await parseAndFilter(nquadsText, graphUri, contextGraphId);
        throwIfAborted(signal);
        parseDurationMs = Date.now() - parseStartedAt;
        phaseTelemetry.recordQuads(parsed.quads);
        const nextAcceptedQuads = allQuads.length + parsed.quads.length;
        if (maxAcceptedQuads !== undefined && nextAcceptedQuads > maxAcceptedQuads) {
          throw new SyncPageAccumulationLimitError(
            'quads',
            nextAcceptedQuads,
            maxAcceptedQuads,
          );
        }
        const parsedHeapBytesEstimate = parsed.quads.reduce(
          (total, quad) => total + estimateQuadHeapBytes(quad),
          0,
        );
        const nextAcceptedHeapBytesEstimate =
          acceptedHeapBytesEstimate + parsedHeapBytesEstimate;
        if (
          admittedHeapLimit !== undefined
          && nextAcceptedHeapBytesEstimate > admittedHeapLimit
        ) {
          throw new SyncPageAccumulationLimitError(
            'heap-bytes',
            nextAcceptedHeapBytesEstimate,
            admittedHeapLimit,
          );
        }
        acceptedHeapBytesEstimate = nextAcceptedHeapBytesEstimate;
        if (hasCompleteQuadRawOffsetMapping) {
          const indexes = parsed.sourceIndexes;
          const dense = parsed.totalQuads === parsed.quads.length;
          const start = allQuadRawOffsets.length;
          for (let i = 0; i < parsed.quads.length; i++) {
            const index = dense ? i : indexes?.[i];
            if (index === undefined || (!dense && indexes?.length !== parsed.quads.length)
              || !Number.isSafeInteger(index) || index < 0 || index >= parsed.totalQuads
              || (i > 0 && index + curOffset <= allQuadRawOffsets[start + i - 1]!)) {
              // A later page cannot repair a missing raw coordinate.
              hasCompleteQuadRawOffsetMapping = false;
              allQuadRawOffsets.length = 0;
              break;
            }
            allQuadRawOffsets.push(curOffset + index);
          }
        }
      } catch (error) {
        throw toSyncPeerRespondedError(error);
      }

      const stepDurationMs = transportDurationMs + decodeDurationMs + parseDurationMs;
      if (stepDurationMs > 100) {
        logDebug(
          ctx,
          `Sync page timing for "${contextGraphId}" offset=${curOffset} phase=${phase}: transport=${transportDurationMs}ms decode=${decodeDurationMs}ms parse=${parseDurationMs}ms`,
        );
      }

      if (parsed.totalQuads === 0) {
        if (parsed.quads.length > 0) {
          appendInPlace(allQuads, parsed.quads);
          onRowsAccepted?.(parsed.quads.length);
        }
        break;
      }

      appendInPlace(allQuads, parsed.quads);
      offset += parsed.totalQuads;
      if (parsed.quads.length > 0) onRowsAccepted?.(parsed.quads.length);
      // Keep the size that actually crossed the path. The requester policy
      // probes upward only after sustained success, at most doubling each time.
      adaptivePageSizer.onPageSuccess();

      if (shouldStopAfterPage?.({ resumedFromOffset, nextOffset: offset, acceptedQuads: allQuads.length, acceptedHeapBytesEstimate, pageQuads: parsed.quads })) {
        yielded = true;
        break;
      }

      if (debugSyncProgress) {
        logInfo(
          ctx,
          `Sync progress for "${contextGraphId}" ${includeSharedMemory ? 'shared-memory' : 'durable'} ${phase}: transferred=${allQuads.length} bytes=${bytesReceived} offset=${offset}`,
        );
      }
      // A new responder may deliberately return a short prefix to stay inside
      // its byte budget, while an old responder returns at most its legacy
      // 500-row cap. Therefore short pages are not EOF in negotiated mode; an
      // explicit empty response is. Legacy pagination keeps the old shortcut.
      if (!usesByteBudgetPagination && parsed.totalQuads < successfulPageSize) break;
    }
  } catch (err) {
    const terminalOutcome = syncAdmissionTerminalOutcome(err);
    if (terminalOutcome !== undefined) {
      if (signal?.aborted) {
        phaseTelemetry.finish('error', allQuads.length);
        throw asAbortError(signal.reason);
      }
      admissionOutcome = terminalOutcome;
    } else {
    // The transport retry helper has no onRetry callback after its terminal
    // attempt. Persist one final backoff step so the next bounded continuation
    // does not repeat the same known-failing page size from scratch.
    adaptivePageSizer.onTerminalFailure(err, signal);
    if (err instanceof SyncPageAccumulationLimitError) {
      err.responderSessionStartedFresh = responderSessionStartedFresh;
    }
    const denied = (err as Error & { syncDenied?: boolean }).syncDenied === true;
    if (usesPageSession && err instanceof SyncPageAccumulationLimitError) {
      // The exact response proved that this responder ignored (or violated)
      // the requested narrow scope. Never resume that incompatible row list:
      // a later retry must mint a fresh session and start from offset zero.
      unfinishedSyncResponderSessions.delete(checkpointKey);
      checkpointStore.delete(checkpointKey);
    } else if (usesPageSession && isSyncResponderSessionInvalidError(err)) {
      // A responder-declared superseded/expired token can never make progress.
      // Rotate it immediately even at offset zero instead of re-saving the
      // terminal token until its requester-side TTL elapses. Some transports
      // still destroy a responder's text and expose a generic reset, which is
      // why the zero-accepted-page fallback below remains necessary.
      if (responderSessionLossCleanup === 'clear-session') {
        // The token is invalid, not the already verified local graph prefix.
        // Keep its generation-bound boundary, forget only the token, and let
        // the next bounded round prime a fresh responder generation at zero
        // before jumping back to this cryptographically proven offset.
        forgetUnfinishedSyncResponderSession(checkpointStore, checkpointKey);
      } else {
        unfinishedSyncResponderSessions.delete(checkpointKey);
        checkpointStore.delete(checkpointKey);
      }
    } else if (usesPageSession && responderSession && !recovery && !denied) {
      if (resumedFromOffset > 0 && responsePages === 0) {
        // R1 fix (2026-07-07 sync storm). This round RESUMED a saved session at
        // offset>0 and then aborted. The responder supersedes any resume whose
        // session token it no longer holds (a concurrent flow to the same
        // peer+CG+phase rotated it), throwing "session superseded" — but that
        // message never survives the router's stream.abort, so from here a
        // supersede is indistinguishable from a plain mid-stream transport
        // drop. Re-saving is a trap in BOTH readings: the retry resumes at
        // offset>0 with a session id the responder won't honour (offset>0 +
        // non-active token => it supersedes AGAIN), looping for the full
        // session TTL (~10 min) while peer backoff compounds. When the offset
        // is bound to a canonical verified-prefix digest, drop only the token:
        // the next retry mints a fresh id, primes it at offset zero, then jumps
        // back to the proven boundary. Legacy/custom stores without that proof
        // still drop both halves and restart at zero. A FRESH round
        // (resumedFromOffset === 0)
        // that merely advanced then blipped is NOT dropped: its resume is
        // likely valid, and a supersede there just costs one wasted resume
        // attempt before this branch catches it next round. Precise
        // per-supersede handling that never loses resume is the
        // in-band-sentinel follow-up. This inference is valid only when the
        // responder accepted ZERO pages in this round. Once at least one page
        // has succeeded, the responder demonstrably accepted this exact token;
        // a later stream/dial failure is therefore safe to retry from the last
        // previously certified checkpoint. At worst, a concurrent supersession
        // after that accepted page costs one extra retry: its zero-page failure
        // reaches this branch and then rotates the session safely.
        if (responderSessionLossCleanup === 'clear-session') {
          forgetUnfinishedSyncResponderSession(checkpointStore, checkpointKey);
        } else {
          unfinishedSyncResponderSessions.delete(checkpointKey);
          checkpointStore.delete(checkpointKey);
        }
      } else {
        // Fresh round, or a resumed round that demonstrably delivered at least
        // one page with this token: keep the session so a retry can resume from
        // the last certified checkpoint. Recovery never persists a responder
        // session to resume (see the timeout branch below + Codex #1173).
        retainResponderSession();
      }
    }
    if (
      returnAcceptedPrefixOnRetryableTransportFailure === true
      && signal?.aborted === true
    ) {
      // Cancellation is authoritative even when the transport reports a
      // separately retryable failure while unwinding. The selected owner must
      // receive an AbortError and discard both halves of its private prefix,
      // never mistake the accepted rows for a successful partial transfer.
      deleteSyncPageCheckpoint(checkpointStore, checkpointKey);
      phaseTelemetry.finish('error', allQuads.length);
      throw asAbortError(signal.reason);
    }

    // A durable data prefix that already crossed the wire is still useful when
    // a later page loses its stream. Return it through the same bounded,
    // incomplete-result contract as a deadline so the caller can verify whole
    // graph boundaries, materialize only exact KAs, and advance to the last
    // certified offset. Throwing here discarded every accepted page and made
    // an unstable relay replay the entire round forever. Keep this narrowly on
    // durable DATA transport failures: denials, parse/integrity failures,
    // responder-session invalidation, metadata, and recovery retain their
    // existing fail-closed error semantics.
    if (
      !includeSharedMemory
      && phase === 'data'
      && !recovery
      && responsePages > 0
      && allQuads.length > 0
      && signal?.aborted !== true
      && isSyncBackoffWorthyError(err)
    ) {
      logWarn(
        ctx,
        `Durable data transport interrupted after ${allQuads.length} accepted triples for "${contextGraphId}"; returning a verifiable prefix at raw offset ${offset}`,
      );
      phaseTelemetry.finish('timed_out', allQuads.length);
      return acceptedIncompletePrefixResult({
        quads: allQuads,
        ...(hasCompleteQuadRawOffsetMapping
          ? { quadRawOffsets: allQuadRawOffsets }
          : {}),
        bytesReceived,
        decodedBytesReceived,
        resumedFromOffset,
        rawResumedFromOffset,
        responderSessionStartedFresh,
        ...(manifestDigest ? { manifestDigest } : {}),
        nextOffset: offset,
        rawNextOffset: offset,
        checkpointKey,
      });
    }

    // Selected RFC-64 SWM metadata has a stricter all-or-nothing activation
    // boundary than its transfer boundary. Once at least one page from this
    // exact scoped responder session has passed decode/parse/accumulation
    // checks, a later retryable TRANSPORT exhaustion may return that validated
    // prefix to its single in-memory owner. The owner retains it with this
    // checkpoint/session and never exposes it to Blazegraph until the metadata
    // response completes and the ordinary SWM verification path runs.
    //
    // Keep this narrower than `isSyncBackoffWorthyError`: responder denials,
    // validation/integrity rejection, local request construction/signing, and
    // caller/node aborts all throw and force the owner to discard its prefix.
    if (
      phase === 'meta'
      && returnAcceptedPrefixOnRetryableTransportFailure === true
      && responsePages > 0
      && allQuads.length > 0
      && signal?.aborted !== true
      && isKnownRetryableSyncTransportInterruption(err)
    ) {
      logWarn(
        ctx,
        `Metadata transport interrupted after ${allQuads.length} accepted triples for "${contextGraphId}"; retaining an owner-private prefix at raw offset ${offset}`,
      );
      phaseTelemetry.finish('timed_out', allQuads.length);
      return acceptedIncompletePrefixResult({
        quads: allQuads,
        ...(hasCompleteQuadRawOffsetMapping
          ? { quadRawOffsets: allQuadRawOffsets }
          : {}),
        bytesReceived,
        decodedBytesReceived,
        resumedFromOffset,
        rawResumedFromOffset,
        responderSessionStartedFresh,
        ...(manifestDigest ? { manifestDigest } : {}),
        nextOffset: offset,
        rawNextOffset: offset,
        checkpointKey,
        // The attempts that were sent again, and this last one.
        transportInterruptions: transportInterruptions + 1,
      });
    }

    if (returnAcceptedPrefixOnRetryableTransportFailure === true) {
      // The selected transfer owner can retain only an explicitly returned
      // validated prefix. Every thrown boundary invalidates both pieces of its
      // resume tuple so aborts, denials and local/validation/integrity failures
      // cannot strand a session without its byte-identical in-memory prefix.
      deleteSyncPageCheckpoint(checkpointStore, checkpointKey);
    }

    phaseTelemetry.finish('error', allQuads.length);
    // A shared-memory phase whose transport broke off after the peer began to
    // answer it (a page accepted here, or this peer's responder session resumed
    // past its start) did not fail before its first page. Say so: the requester
    // then counts a failed phase of a peer that answered, not a peer it never
    // reached (`shared-memory-sync.ts`), and only the second may stand aside
    // from a catch-up's empty verdict. Durable phases keep the plain transport
    // tag, by which a sub-graph lookup asks a peer again.
    if (includeSharedMemory && (responsePages > 0 || rawResumedFromOffset > 0) && isSyncTransportFailure(err)) {
      throw toSyncPeerRespondedError(err);
    }
    // A durable phase keeps that plain tag and only notes that the responder had
    // answered a page of it, for exact recovery to tell an interrupted transfer
    // from a peer it never reached.
    if (!includeSharedMemory && responsePages > 0 && isSyncTransportFailure(err)) {
      throw toSyncFailedAfterAnswerError(err);
    }
    throw err;
    }
  }

  if (admissionOutcome === 'local-budget-yield') {
    deleteSyncPageCheckpoint(checkpointStore, checkpointKey);
  } else if (usesPageSession && responderSession) {
    // R10 recovery has its own responder-session scope and MUST rebuild the
    // COMPLETE state from offset 0 on every (re)try (see swm-recovery
    // `fetchPhaseFully`, which deletes the checkpoint on a partial abandon). It
    // must therefore NEVER persist a responder session to resume: reusing the
    // cached pre-timeout row list on a retry converges to a STALE snapshot (up to
    // the session TTL old) instead of current state, because the responder's
    // `refreshRowList` only fires on a NEW syncSessionId (Codex #1173). Drop the
    // session so the retry mints a fresh id and the responder re-reads.
    if (!recovery) {
      // Durable rootless verification may safely reclassify a transport-
      // complete response as an incomplete manifest prefix. Retain the token
      // until that higher layer deletes the checkpoint after a truly complete
      // verified/store commit, otherwise its safe offset cannot be resumed
      // even without a process restart. Persistent stores additionally write
      // the token through setResponderSession(); the process-local path keeps
      // older/custom checkpoint stores correct within one daemon lifetime.
      retainResponderSession();
    } else {
      forgetUnfinishedSyncResponderSession(checkpointStore, checkpointKey);
    }
  }

  if (admissionOutcome === 'timed-out') {
    const scope = includeSharedMemory ? 'shared-memory' : 'durable';
    logWarn(
      ctx,
      `Sync timeout for ${scope} ${phase} phase of "${contextGraphId}" (${allQuads.length} triples received so far for ${graphUri})`,
    );
  }

  phaseTelemetry.finish(
    admissionOutcome === 'timed-out'
      ? 'timed_out'
      : admissionOutcome === 'local-budget-yield'
        ? 'local_yield'
        : 'completed',
    allQuads.length,
  );

  return {
    quads: allQuads,
    ...(hasCompleteQuadRawOffsetMapping ? { quadRawOffsets: allQuadRawOffsets } : {}),
    bytesReceived,
    decodedBytesReceived,
    resumedFromOffset,
    rawResumedFromOffset,
    responderSessionStartedFresh,
    ...(manifestDigest ? { manifestDigest } : {}),
    nextOffset: offset,
    rawNextOffset: offset,
    checkpointKey,
    ...(transportInterruptions > 0 ? { transportInterruptions } : {}),
    ...sharedMemoryCompletionFields(
      admissionOutcome ?? (yielded ? 'incomplete' : 'completed'),
    ),
  };
}
