import { preparedCacheFailureCause, createPreparedContentCache, resolvePreparedContentCacheConfig, type PreparedContentCacheConfig } from './prepared-content-cache.js';
import {
  createOperationContext,
  DEFAULT_MAX_READ_BYTES,
  ExactBatchResponderRefusal,
  QuietRetryableHandlerError,
  withSpan,
  getMetrics,
  type KeepsContextGraphId,
  type OperationContext,
} from '@origintrail-official/dkg-core';
import { supportsBoundedExactGraphExport, type TripleStore } from '@origintrail-official/dkg-storage';
import {
  serializeWorkspacePublicSnapshotQuads,
  type WorkspacePublicSnapshotStore,
} from '@origintrail-official/dkg-publisher';
import type { SyncRequestEnvelope } from '../auth/request-build.js';
import { DURABLE_DATA_SYNC_SESSION_TTL_MS } from '../durable-session.js';
import {
  createResponderGraphListMemo,
  createResponderExactGraphPagePlanMemo,
  createResponderPageOnlyExactDataSessionMemo,
  createResponderExactDataSessionMemo,
  createResponderFreshSwmDataGraphPlanMemo,
  createResponderFreshSwmMetaPlanMemo,
  createResponderSyncRowListMemo,
  createResponderSubGraphRegistrationMemo,
  createResponderSwmAdmissionMemo,
  DurableMetaPageFrameError,
  readCatalogPage,
  readDurableDataPageWithLease,
  readDurableMetaPage,
  readSwmDataPage,
  readSwmMetaPage,
  serializeResponderRows,
  SyncRowSnapshotLimitError,
} from './graph-plan.js';
import { observeChangedPlans } from './changed-plan.js';
import { exactAssetFilterKey } from '../exact-assets.js';
import { observeExactBatch } from '../exact-batch-observation.js';
import {
  createSyncResponderSnapshotBudget,
  SyncRowSnapshotBudgetError,
  type SyncResponderSnapshotBudgetOptions,
} from './snapshot-budget.js';
import {
  contextGraphPriority,
  syncPriorityClass,
  validateSyncResponderSnapshotLimitsConfig,
  type SyncContextGraphPriorityConfig,
  type SyncPriorityClass,
  type SyncSchedulerLane,
  type SyncResponderSnapshotLimitsConfig,
} from '../policy.js';
import {
  PriorityAdmissionQueue,
  type PriorityAdmission,
} from '../priority-admission-queue.js';
import { resolveSyncResponderRequestProfile } from './page-framing-policy.js';
import { createBoundedExactAssetExportCache, type ExactAssetExportLease, type ExactAssetExportCache } from './exact-asset-export-cache.js';
import { createResponderDurableMetaPlanMemo } from './durable-meta-plan.js';
import { encodeSyncRefusal, formatSyncNotServable } from '../not-servable.js';
import { createSyncResponderCooling, SyncCoolingFailure } from './serve-cooling.js';
import { ownSubGraphNameMemo } from '../owned-graphs.js';
import { createSnapshotMembership } from './snapshot-membership.js';
import { raceAgainstAbort, throwIfAborted } from './responder-row-page.js';
import { encodeResolvedExactSyncResponse } from '../wire-compression.js';

const MAX_SYNC_SESSION_TOKENS = 256;

type SyncSessionTokenEntry = {
  token: string;
  expiresAt: number;
};

type PreparedResponderSession = {
  rowListCacheKey: string;
  refreshRowList: boolean;
  refreshGeneration: string;
};

type PreparedResponderStage =
  | { kind: 'respond'; bytes: Uint8Array }
  | { kind: 'authorized'; authDurationMs: number };

export interface ExperimentalExactBatchResponderResources {
  readonly exportCache: ExactAssetExportCache;
  readonly snapshotBudget: import('./snapshot-budget.js').SyncResponderSnapshotBudget;
  /**
   * Both admissions share the limiter of every other sync response. When it
   * does not admit the stage (queue wait exceeded, queue full, displaced) they
   * reject with Core's `ExactBatchResponderRefusal('BUSY')`, which Core answers
   * with a refusal frame.
   */
  withPreAuthorizationAdmission<T>(peerId: string, signal: AbortSignal, work: () => Promise<T>): Promise<T>;
  withAuthorizedResponseAdmission<T>(peerId: string, contextGraphId: string, signal: AbortSignal, work: () => Promise<T>): Promise<T>;
}

interface RegisterSyncHandlerParams {
  /**
   * `register` callable. In production this is bound to the RAW
   * ProtocolRouter (via an adapter that re-exposes the string `peerId`),
   * not `Messenger.register`: sync runs outside the Universal Messenger
   * substrate as raw `/dkg/10.0.2/sync` so its large, never-reused page
   * responses are not cached in message_idempotency. The handler receives
   * the bare auth envelope `parseSyncRequest` expects and returns response
   * bytes for the router to send.
   */
  register: (
    protocolId: string,
    handler: (data: Uint8Array, peerId: string, options?: { signal?: AbortSignal }) => Promise<Uint8Array>,
  ) => void;
  protocolSync: string;
  syncDeniedResponse: string;
  syncPageSize: number;
  sharedMemoryTtlMs: number;
  store: TripleStore;
  publicSnapshotStore?: WorkspacePublicSnapshotStore;
  preparedContentCache?: PreparedContentCacheConfig;
  dataDir?: string;
  peerId: string;
  parseSyncRequest: (data: Uint8Array) => SyncRequestEnvelope;
  authorizeSyncRequest: (
    request: SyncRequestEnvelope,
    remotePeerId: string,
    options?: { signal?: AbortSignal },
  ) => Promise<boolean>;
  /** The ids this node keeps, and those of them inside another id, from memory: a kept graph's own names are served for it only. */
  keepsContextGraphId?: KeepsContextGraphId; keptIdsInside?: (contextGraphId: string) => readonly string[];
  /** Called for every shared-memory request this node authorized; the requester follows that graph. */
  onSharedMemoryRequestAuthorized?: (contextGraphId: string, remotePeerId: string) => void;
  /** Default absent. Experimental registrations reuse these exact owned resources. */
  onExperimentalExactBatchResources?: (resources: ExperimentalExactBatchResponderResources) => void;
  /**
   * Injected policy predicate (#1233): return `true` to WITHHOLD the durable
   * `_meta` snapshot for `contextGraphId` — the responder then replies with an
   * empty (completed) meta page instead of materializing/serving it. Kept as an
   * injected dependency so daemon config policy (the `DKG_SERVE_AGENTS_META`
   * kill-switch + the agents-registry-CG check) lives at the wiring site, NOT in
   * the sync responder. Omitted / returns falsy ⇒ serve normally (the pre-#1233
   * behaviour), so callers that don't wire it are unaffected. The production
   * caller reads `process.env` fresh per call, keeping the switch runtime-hot.
   */
  shouldWithholdDurableMeta?: (contextGraphId: string) => boolean;
  /** Awaited before the first page of a durable `_meta` snapshot is read (a Core refreshes a hosted graph's definition). Must not throw. */
  beforeServingDurableMeta?: (contextGraphId: string, signal?: AbortSignal) => Promise<void>;
  /**
   * Return `true` while `contextGraphId` must not be served in any phase yet
   * (production: `ontology` until the startup metadata relocation finishes).
   * The request is then refused like a busy responder, which requesters retry
   * later, rather than answered with an empty page they would read as the
   * graph's end.
   */
  servingWithheld?: (contextGraphId: string) => boolean;
  logWarn: (ctx: OperationContext, message: string) => void;
  /** One line per exact-batch stream request refused as busy. Omitted ⇒ `logDebug`. */
  logInfo?: (ctx: OperationContext, message: string) => void;
  logDebug: (ctx: OperationContext, message: string) => void;
  /** Primarily injectable for deterministic tests; production uses the bounded defaults below. */
  snapshotBudget?: SyncResponderSnapshotBudgetOptions;
  /** Local-only policy; consulted only after authorizeSyncRequest accepts the CG. */
  contextGraphPriorities?: Readonly<SyncContextGraphPriorityConfig>;
}

const SYNC_RESPONDER_GLOBAL_CONCURRENCY = 3;
const SYNC_RESPONDER_QUEUE_LIMIT = 64;
export const SYNC_RESPONDER_PER_PEER_QUEUE_LIMIT = 4;
const SYNC_RESPONDER_MAX_QUEUE_WAIT_MS = 10_000;
export const SYNC_RESPONDER_DURABLE_DATA_SNAPSHOT_LIMIT = 128;
export const SYNC_RESPONDER_DURABLE_META_SNAPSHOT_LIMIT = 64;
export const SYNC_RESPONDER_SHARED_MEMORY_SNAPSHOT_LIMIT = 64;
export const SYNC_RESPONDER_PER_SNAPSHOT_ROW_LIMIT = 250_000;
export const SYNC_RESPONDER_PER_SNAPSHOT_BYTES_ESTIMATE_LIMIT = 128 * 1024 * 1024;
// Keep enough retained capacity for every admitted responder computation. The
// budget pins active page sessions, so this avoids cross-peer eviction/thrash
// while preserving a finite process-wide ceiling.
export const SYNC_RESPONDER_GLOBAL_SNAPSHOT_ROW_LIMIT =
  SYNC_RESPONDER_PER_SNAPSHOT_ROW_LIMIT * SYNC_RESPONDER_GLOBAL_CONCURRENCY;
export const SYNC_RESPONDER_GLOBAL_SNAPSHOT_BYTES_ESTIMATE_LIMIT =
  SYNC_RESPONDER_PER_SNAPSHOT_BYTES_ESTIMATE_LIMIT * SYNC_RESPONDER_GLOBAL_CONCURRENCY;

const SNAPSHOT_BUDGET_ENV = {
  maxRows: 'DKG_SYNC_RESPONDER_GLOBAL_SNAPSHOT_ROW_LIMIT',
  maxBytesEstimate: 'DKG_SYNC_RESPONDER_GLOBAL_SNAPSHOT_BYTES_ESTIMATE_LIMIT',
  maxSnapshotRows: 'DKG_SYNC_RESPONDER_PER_SNAPSHOT_ROW_LIMIT',
  maxSnapshotBytesEstimate: 'DKG_SYNC_RESPONDER_PER_SNAPSHOT_BYTES_ESTIMATE_LIMIT',
} as const;

function positiveIntegerEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: number,
  warn: (message: string) => void,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  warn(`Ignoring invalid ${name}="${raw}"; expected a positive safe integer`);
  return fallback;
}

export interface ResolvedSyncResponderSnapshotPolicy {
  budget: SyncResponderSnapshotBudgetOptions;
  localRowsClamped: boolean;
  localBytesEstimateClamped: boolean;
}

/** Resolve each leaf independently: environment, then config, then the compatibility default. */
export function resolveSyncResponderSnapshotPolicy(
  config?: SyncResponderSnapshotLimitsConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
  onWarning: (message: string) => void = () => {},
): ResolvedSyncResponderSnapshotPolicy {
  validateSyncResponderSnapshotLimitsConfig(config);
  const warnings = new Set<string>();
  const warnOnce = (message: string) => {
    if (warnings.has(message)) return;
    warnings.add(message);
    onWarning(message);
  };
  const maxRows = positiveIntegerEnv(
    env,
    SNAPSHOT_BUDGET_ENV.maxRows,
    config?.global?.rows ?? SYNC_RESPONDER_GLOBAL_SNAPSHOT_ROW_LIMIT,
    warnOnce,
  );
  const maxBytesEstimate = positiveIntegerEnv(
    env,
    SNAPSHOT_BUDGET_ENV.maxBytesEstimate,
    config?.global?.bytesEstimate ?? SYNC_RESPONDER_GLOBAL_SNAPSHOT_BYTES_ESTIMATE_LIMIT,
    warnOnce,
  );
  const configuredMaxSnapshotRows = positiveIntegerEnv(
    env,
    SNAPSHOT_BUDGET_ENV.maxSnapshotRows,
    config?.local?.rows ?? SYNC_RESPONDER_PER_SNAPSHOT_ROW_LIMIT,
    warnOnce,
  );
  const configuredMaxSnapshotBytesEstimate = positiveIntegerEnv(
    env,
    SNAPSHOT_BUDGET_ENV.maxSnapshotBytesEstimate,
    config?.local?.bytesEstimate ?? SYNC_RESPONDER_PER_SNAPSHOT_BYTES_ESTIMATE_LIMIT,
    warnOnce,
  );
  const maxSnapshotRows = Math.min(configuredMaxSnapshotRows, maxRows);
  const maxSnapshotBytesEstimate = Math.min(configuredMaxSnapshotBytesEstimate, maxBytesEstimate);
  const localRowsClamped = maxSnapshotRows !== configuredMaxSnapshotRows;
  const localBytesEstimateClamped = maxSnapshotBytesEstimate !== configuredMaxSnapshotBytesEstimate;
  if (localRowsClamped) {
    warnOnce(
      `Clamped syncResponderSnapshotLimits.local.rows from ${configuredMaxSnapshotRows} to global.rows ${maxRows}`,
    );
  }
  if (localBytesEstimateClamped) {
    warnOnce(
      `Clamped syncResponderSnapshotLimits.local.bytesEstimate from ${configuredMaxSnapshotBytesEstimate} to global.bytesEstimate ${maxBytesEstimate}`,
    );
  }
  return {
    budget: {
      maxRows,
      maxBytesEstimate,
      maxSnapshotRows,
      maxSnapshotBytesEstimate,
    },
    localRowsClamped,
    localBytesEstimateClamped,
  };
}

/** Production snapshot limits, with explicit config and environment overrides in rows/bytes. */
export function resolveSyncResponderSnapshotBudgetOptions(
  config?: SyncResponderSnapshotLimitsConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
  onWarning?: (message: string) => void,
): SyncResponderSnapshotBudgetOptions {
  return resolveSyncResponderSnapshotPolicy(config, env, onWarning).budget;
}

class SyncResponderBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncResponderBusyError';
  }
}

type SyncResponderPlane = 'shared-memory' | 'durable';

interface SyncResponderQueuePayload {
  peerId: string;
  plane: SyncResponderPlane;
  contextGraphId?: string;
}

type SyncResponderScheduling = {
  plane: SyncResponderPlane;
  contextGraphId?: string;
  lane: Extract<SyncSchedulerLane, 'pre_authorization' | 'responder'>;
  priority: number;
  priorityClass: SyncPriorityClass;
};

function createSyncResponderLimiter() {
  const activePeerPlanes = new Set<string>();
  const peerPlaneKey = (peerId: string, plane: SyncResponderPlane) => `${peerId}\0${plane}`;
  const queue = new PriorityAdmissionQueue<SyncResponderQueuePayload>({
    canRun: (entry) => (
      activePeerPlanes.size < SYNC_RESPONDER_GLOBAL_CONCURRENCY
      && !activePeerPlanes.has(peerPlaneKey(entry.payload.peerId, entry.payload.plane))
    ),
    claim: (entry) => {
      const { peerId, plane } = entry.payload;
      const planeKey = peerPlaneKey(peerId, plane);
      activePeerPlanes.add(planeKey);
      return () => { activePeerPlanes.delete(planeKey); };
    },
  });

  const schedulingOptions = (
    peerId: string,
    scheduling: SyncResponderScheduling,
    signal?: AbortSignal,
  ) => ({
    payload: { peerId, plane: scheduling.plane, contextGraphId: scheduling.contextGraphId },
    lane: scheduling.lane,
    priority: scheduling.priority,
    priorityClass: scheduling.priorityClass,
    signal,
    timeoutMs: SYNC_RESPONDER_MAX_QUEUE_WAIT_MS,
    agingThresholdMs: SYNC_RESPONDER_MAX_QUEUE_WAIT_MS / 2,
    createBusyError: (reason: 'global_queue_full' | 'owner_queue_full') => new SyncResponderBusyError(
      reason === 'global_queue_full'
        ? 'sync responder queue full'
        : 'sync responder peer queue full',
    ),
    createDisplacedError: () => new SyncResponderBusyError(
      'sync responder queued request displaced',
    ),
    createTimeoutError: () => new SyncResponderBusyError(
      'sync responder queue wait exceeded',
    ),
  });

  const acquire = (
    peerId: string,
    scheduling: SyncResponderScheduling,
    signal?: AbortSignal,
    reserveForHandoff = false,
  ): PriorityAdmission<SyncResponderQueuePayload> => queue.acquire({
    ...schedulingOptions(peerId, scheduling, signal),
    ownerKey: peerId,
    queueLimit: SYNC_RESPONDER_QUEUE_LIMIT,
    ownerQueueLimit: SYNC_RESPONDER_PER_PEER_QUEUE_LIMIT,
    reserveForHandoff,
  });

  return {
    /** Responses running and requests waiting right now, for diagnostics only. */
    pressure: (): { running: number; queued: number } => ({ running: activePeerPlanes.size, queued: queue.length }),

    async run<T>(
      peerId: string,
      signal: AbortSignal | undefined,
      scheduling: SyncResponderScheduling,
      fn: () => Promise<T>,
    ): Promise<T> {
      const admission = acquire(peerId, scheduling, signal);
      const release = await admission.release;
      try {
        throwIfAborted(signal);
        return await fn();
      } finally {
        release();
      }
    },

    async runTwoStage<T, U>(
      peerId: string,
      signal: AbortSignal | undefined,
      firstScheduling: SyncResponderScheduling,
      first: () => Promise<T>,
      transition: (value: T) => {
        scheduling: SyncResponderScheduling;
        work: () => Promise<U>;
      } | undefined,
    ): Promise<T | U> {
      const firstAdmission = acquire(peerId, firstScheduling, signal, true);
      const releaseFirst = await firstAdmission.release;
      let value: T;
      try {
        throwIfAborted(signal);
        value = await first();
      } catch (error) {
        releaseFirst();
        throw error;
      }

      const next = transition(value);
      if (!next) {
        releaseFirst();
        return value;
      }

      let secondAdmission: PriorityAdmission<SyncResponderQueuePayload>;
      try {
        // The first stage reserved one bounded global + per-peer queue slot.
        // Consuming it here preserves the original arrival sequence without
        // temporarily or persistently exceeding either queue cap.
        if (!firstAdmission.handoff) {
          throw new Error('sync responder handoff reservation missing');
        }
        secondAdmission = firstAdmission.handoff(
          schedulingOptions(peerId, next.scheduling, signal),
        );
      } catch (error) {
        releaseFirst();
        throw error;
      }
      releaseFirst();

      const releaseSecond = await secondAdmission.release;
      try {
        throwIfAborted(signal);
        return await next.work();
      } finally {
        releaseSecond();
      }
    },
  };
}

export function registerSyncHandler(params: RegisterSyncHandlerParams): { closeAndDrain(): Promise<void> } {
  const {
    register,
    protocolSync,
    syncDeniedResponse,
    syncPageSize,
    sharedMemoryTtlMs,
    store,
    publicSnapshotStore,
    parseSyncRequest,
    authorizeSyncRequest,
    keepsContextGraphId, keptIdsInside,
    shouldWithholdDurableMeta, servingWithheld,
    logWarn, logDebug,
    snapshotBudget,
    contextGraphPriorities,
  } = params;
  observeChangedPlans(store, (message) => (params.logInfo ?? logDebug)(createOperationContext('sync'), message));
  const graphListMemo = createResponderGraphListMemo(store);
  const responderSnapshotBudget = createSyncResponderSnapshotBudget(snapshotBudget ?? {
    maxRows: SYNC_RESPONDER_GLOBAL_SNAPSHOT_ROW_LIMIT,
    maxBytesEstimate: SYNC_RESPONDER_GLOBAL_SNAPSHOT_BYTES_ESTIMATE_LIMIT,
    maxSnapshotRows: SYNC_RESPONDER_PER_SNAPSHOT_ROW_LIMIT,
    maxSnapshotBytesEstimate: SYNC_RESPONDER_PER_SNAPSHOT_BYTES_ESTIMATE_LIMIT,
  });
  const durableDataRowsMemo = createResponderSyncRowListMemo(
    DURABLE_DATA_SYNC_SESSION_TTL_MS,
    SYNC_RESPONDER_DURABLE_DATA_SNAPSHOT_LIMIT,
    { phase: 'durable_data', budget: responderSnapshotBudget },
  );
  const durableMetaRowsMemo = createResponderSyncRowListMemo(
    DURABLE_DATA_SYNC_SESSION_TTL_MS,
    SYNC_RESPONDER_DURABLE_META_SNAPSHOT_LIMIT,
    { phase: 'durable_meta', budget: responderSnapshotBudget },
  );
  const swmRowsMemo = createResponderSyncRowListMemo(
    DURABLE_DATA_SYNC_SESSION_TTL_MS,
    SYNC_RESPONDER_SHARED_MEMORY_SNAPSHOT_LIMIT,
    { phase: 'shared_memory', budget: responderSnapshotBudget },
  );
  const durableMetaPlanMemo = createResponderDurableMetaPlanMemo(
    DURABLE_DATA_SYNC_SESSION_TTL_MS, SYNC_RESPONDER_DURABLE_META_SNAPSHOT_LIMIT, responderSnapshotBudget,
  );
  const freshSwmDataGraphPlanMemo = createResponderFreshSwmDataGraphPlanMemo(
    DURABLE_DATA_SYNC_SESSION_TTL_MS,
    SYNC_RESPONDER_SHARED_MEMORY_SNAPSHOT_LIMIT,
  );
  const freshSwmMetaPlanMemo = createResponderFreshSwmMetaPlanMemo(
    DURABLE_DATA_SYNC_SESSION_TTL_MS,
    SYNC_RESPONDER_SHARED_MEMORY_SNAPSHOT_LIMIT,
    // #1847 review: retained TTL meta session plans are control-plane state and
    // must be charged to the same process-wide budget as retained snapshots —
    // peers cannot stack uncharged plans, and global pressure evicts idle ones.
    responderSnapshotBudget,
  );
  const durableDataExactSessionMemo = createResponderExactDataSessionMemo(
    DURABLE_DATA_SYNC_SESSION_TTL_MS,
    SYNC_RESPONDER_DURABLE_DATA_SNAPSHOT_LIMIT,
  );
  const pageOnlyExactDataSessionMemo = createResponderPageOnlyExactDataSessionMemo(
    DURABLE_DATA_SYNC_SESSION_TTL_MS,
    SYNC_RESPONDER_DURABLE_DATA_SNAPSHOT_LIMIT,
    responderSnapshotBudget,
  );
  const preparedOptions = resolvePreparedContentCacheConfig(params.preparedContentCache, params.dataDir);
  let cacheWarned = false;
  const preparedContentCache = preparedOptions ? createPreparedContentCache(preparedOptions, (error, operation) => {
    if (cacheWarned) return;
    cacheWarned = true;
    params.logWarn(createOperationContext('sync'), `Prepared content cache ${operation} failed (${preparedCacheFailureCause(error)}); using verified export`);
  }) : undefined;
  const exactAssetExportCache = createBoundedExactAssetExportCache({ store, keepsContextGraphId, budget: responderSnapshotBudget, preparedContentCache });
  const swmDataExactGraphPlanMemo = createResponderExactGraphPagePlanMemo(
    DURABLE_DATA_SYNC_SESSION_TTL_MS,
    SYNC_RESPONDER_SHARED_MEMORY_SNAPSHOT_LIMIT,
  );
  const syncSessionTokens = new Map<string, SyncSessionTokenEntry>();
  const subGraphRegistrationMemo = createResponderSubGraphRegistrationMemo(store);
  const swmAdmissionMemo = ownSubGraphNameMemo(createResponderSwmAdmissionMemo(store), keepsContextGraphId);
  const snapshotMembership = createSnapshotMembership(store);
  const limiter = createSyncResponderLimiter();
  const cooling = createSyncResponderCooling({
    logWarn: (message) => logWarn(createOperationContext('sync'), message),
  });
  // Preserve the original one-admission auth+serve path unless an operator
  // actually configures a non-zero priority. An empty/all-zero map is a true
  // compatibility no-op for responder scheduling.
  const prioritySchedulingEnabled = Object.values(contextGraphPriorities ?? {})
    .some((priority) => priority !== 0);
  // A page request the limiter does not admit fails with a retryable reply its
  // requester can read. The stream has no reply to put that in, and an abort
  // reads as a broken connection, so the same condition becomes a BUSY refusal.
  // It is counted and logged here, once, with nothing taken from the request.
  const admitExactBatchStage = async <T>(
    stage: 'pre-authorization' | 'response',
    remotePeerId: string,
    signal: AbortSignal,
    scheduling: SyncResponderScheduling,
    work: () => Promise<T>,
  ): Promise<T> => {
    try {
      return await limiter.run(remotePeerId, signal, scheduling, work);
    } catch (err) {
      if (!(err instanceof SyncResponderBusyError)) throw err;
      getMetrics().syncResponseTotal.add(1, { outcome: 'busy' });
      observeExactBatch(() => {
        const { running, queued } = limiter.pressure();
        (params.logInfo ?? logDebug)(
          createOperationContext('sync'),
          `Exact batch responder busy stage=${stage} peer=${remotePeerId.slice(-8)} `
            + `reason=${JSON.stringify(err.message)} running=${running} queued=${queued}`,
        );
      });
      throw new ExactBatchResponderRefusal('BUSY', { cause: err });
    }
  };
  // The opt-in batch profile uses two separately bounded stages. Unlike the
  // legacy runTwoStage path, it does not claim a reserved FIFO handoff between
  // authorization and response. No admission remains held across that gap.
  // Exact-batch exports are VM data, so both stages occupy the durable plane.
  // Advertising the export-only transport requires a pre-parse bounded reader.
  // Unsupported stores retain their existing ordinary bounded page handler.
  if (params.onExperimentalExactBatchResources && supportsBoundedExactGraphExport(store)) params.onExperimentalExactBatchResources({
    exportCache: exactAssetExportCache,
    snapshotBudget: responderSnapshotBudget,
    withPreAuthorizationAdmission: (remotePeerId, signal, work) => admitExactBatchStage(
      'pre-authorization', remotePeerId, signal,
      { plane: 'durable', lane: 'pre_authorization', priority: 0, priorityClass: 'default' }, work),
    withAuthorizedResponseAdmission: (remotePeerId, contextGraphId, signal, work) => {
      const priority = prioritySchedulingEnabled ? contextGraphPriority(contextGraphPriorities, contextGraphId) : 0;
      return admitExactBatchStage('response', remotePeerId, signal,
        { plane: 'durable', contextGraphId, lane: 'responder', priority, priorityClass: syncPriorityClass(priority) }, work);
    },
  });
  let warnedPreDispatchCancellation = false;

  const pruneSyncSessionTokens = (now = Date.now()) => {
    for (const [key, entry] of syncSessionTokens) {
      if (entry.expiresAt <= now) syncSessionTokens.delete(key);
    }
    while (syncSessionTokens.size > MAX_SYNC_SESSION_TOKENS) {
      const oldest = syncSessionTokens.keys().next().value;
      if (!oldest) break;
      syncSessionTokens.delete(oldest);
    }
  };

  const rememberSyncSessionToken = (key: string, token: string, now = Date.now()) => {
    pruneSyncSessionTokens(now);
    if (!syncSessionTokens.has(key) && syncSessionTokens.size >= MAX_SYNC_SESSION_TOKENS) {
      const oldest = syncSessionTokens.keys().next().value;
      if (oldest) syncSessionTokens.delete(oldest);
    }
    syncSessionTokens.set(key, {
      token,
      expiresAt: now + DURABLE_DATA_SYNC_SESSION_TTL_MS,
    });
  };

  const prepareResponderSession = (
    label: string,
    key: string,
    token: string | undefined,
    offset: number,
    now = Date.now(),
  ): PreparedResponderSession | undefined => {
    if (!token) return undefined;
    pruneSyncSessionTokens(now);
    const activeToken = syncSessionTokens.get(key)?.token;
    if (offset > 0 && activeToken !== token) {
      throw new Error(`${label} sync session was superseded before page completion`);
    }
    const refreshRowList = offset === 0 && activeToken !== token;
    rememberSyncSessionToken(key, token, now);
    return {
      rowListCacheKey: key,
      refreshRowList,
      // Include the server-derived row-list scope so two remote peers choosing
      // the same opaque token cannot make global prerequisite memos treat their
      // otherwise-independent sessions as one generation.
      refreshGeneration: `${key}\u0000${token}`,
    };
  };

  register(protocolSync, async (data, peerId, options) => withSpan('sync.response', async (span) => {
    span.setAttribute('dkg.protocol_id', protocolSync);
    const signal = options?.signal;
    const handlerStartedAt = Date.now();
    // The outer guard counts synchronous failures before admission.
    try {
    const request = parseSyncRequest(data);
    const exactExportLeases: ExactAssetExportLease[] = [];
    // Never clamp a valid cursor: that replays rows and breaks manifest integrity.
    // Exact-graph paging already rejects offsets beyond the plan with an empty
    // page, so accepting every non-negative safe integer remains bounded.
    const requestedOffset = Number(request.offset);
    const offset = Number.isSafeInteger(requestedOffset) && requestedOffset >= 0
      ? requestedOffset
      : 0;
    const limit = Math.max(1, Math.min(Number.isSafeInteger(Number(request.limit)) ? Number(request.limit) : syncPageSize, syncPageSize));
    const phase = request.phase ?? 'data';
    const isWorkspace = request.includeSharedMemory;
    const contextGraphId = request.contextGraphId;
    const assetUals = request.assetUals;
    const assetSelectionKey = assetUals === undefined
      ? 'full'
      : exactAssetFilterKey(assetUals);
    const requestProfile = resolveSyncResponderRequestProfile({
      legacyLimit: limit,
      includeSharedMemory: isWorkspace,
      phase,
      pageMode: request.pageMode,
      pageRowsHint: request.pageRowsHint,
      assetUals,
      responseEncoding: request.responseEncoding,
    });
    const pageFraming = requestProfile.framing;
    const usesByteBudgetPage = pageFraming.usesByteBudgetPage;
    const usesMetaByteBudget = phase === 'meta' && usesByteBudgetPage;
    const durableMetaLimit = pageFraming.limit;
    if (!contextGraphId || typeof contextGraphId !== 'string') {
      // Count this early return too — it short-circuits before limiter.run, so
      // without this it would never reach the syncResponseTotal{ok}/{error}
      // recording on the limiter promise below.
      getMetrics().syncResponseTotal.add(1, { outcome: 'invalid' });
      return new TextEncoder().encode('');
    }
    throwIfAborted(signal);

    // Phase C: validate the optional delta hint into a non-negative bigint.
    // Malformed values are ignored so older or buggy requesters fall back to a
    // full scan instead of making the responder fail closed.
    let sinceBatchId: bigint | null = null;
    if (request.sinceBatchId != null && /^\d+$/.test(String(request.sinceBatchId))) {
      try {
        sinceBatchId = BigInt(String(request.sinceBatchId));
      } catch {
        sinceBatchId = null;
      }
    }
    const nquads: string[] = [];
    // A durable/SWM snapshot can span thousands of page requests. Emitting the
    // same successful timing record for every page turned routine catch-up into
    // millions of SQLite dashboard rows on mainnet. Keep the policy at one lazy
    // logging boundary so every phase gets one representative diagnostic per
    // session without constructing strings for skipped pages. Slow total
    // responses are still logged below regardless of offset.
    const logFirstPageDetail = (message: () => string): void => {
      if (offset !== 0) return;
      logDebug(createOperationContext('sync'), message());
    };

    const prepareResponderStage = async (): Promise<PreparedResponderStage> => {
      throwIfAborted(signal);

      // Checked per request, before every phase and before authorization, so
      // no page of a withheld graph is read while the hold lasts.
      if (servingWithheld?.(contextGraphId)) {
        throw new SyncResponderBusyError(`sync responder busy: "${contextGraphId}" is not served yet`);
      }

      // facet open-serve. The public `_catalog` subgraph (a DCAT
      // dataset record) is served to ANYONE, with NO allowlist auth, BEFORE the
      // gate below. Bounded to exactly that one named graph (readCatalogPage), so
      // no gated quad can leak. This is how outsiders discover a private CG.
      if (phase === 'catalog') {
        const rows = await raceAgainstAbort(readCatalogPage({ store, contextGraphId, offset, limit }), signal);
        const serialized = serializeResponderRows(rows);
        logFirstPageDetail(() => `Sync responder catalog facet for "${contextGraphId}": rows=${rows.length}`);
        return { kind: 'respond', bytes: new TextEncoder().encode(serialized ?? '') };
      }

      const authStartedAt = Date.now();
      const authorized = await authorizeSyncRequest(request, peerId, { signal });
      const authDurationMs = Date.now() - authStartedAt;
      throwIfAborted(signal);
      if (!authorized) {
        logWarn(createOperationContext('sync'), `Denied sync request for "${contextGraphId}" from peer ${peerId} (phase=${phase})`);
        return { kind: 'respond', bytes: new TextEncoder().encode(syncDeniedResponse) };
      }
      if (isWorkspace) params.onSharedMemoryRequestAuthorized?.(contextGraphId, peerId);
      return { kind: 'authorized', authDurationMs };
    };

    const serveAuthorizedStage = async (
      authDurationMs: number, reportDetachedFailure?: (error: unknown) => void,
    ): Promise<Uint8Array> => {
      throwIfAborted(signal);

      if (store.queryCancellation === 'pre-dispatch' && !warnedPreDispatchCancellation) {
        warnedPreDispatchCancellation = true;
        logWarn(
          createOperationContext('sync'),
          'Sync responder is using a store backend whose query AbortSignal is pre-dispatch only; in-flight sync queries cannot release responder capacity until the synchronous store call returns. Use oxigraph-worker or an HTTP SPARQL backend for interruptible long-query cancellation.',
        );
      }
      if (isWorkspace) {
        const cutoff = sharedMemoryTtlMs > 0 ? new Date(Date.now() - sharedMemoryTtlMs).toISOString() : null;
        if (phase === 'snapshot') {
          const snapshotRef = request.snapshotRef?.trim();
          if (!snapshotRef || !publicSnapshotStore) {
            return new TextEncoder().encode('');
          }
          if (!await snapshotMembership.belongsTo(contextGraphId, snapshotRef, () => swmAdmissionMemo.get(contextGraphId, { signal }), signal)) return new TextEncoder().encode('');
          const page = publicSnapshotStore.getSnapshotPage
            ? await raceAgainstAbort(
              publicSnapshotStore.getSnapshotPage(snapshotRef, offset, limit, { signal }),
              signal,
            )
            : (await raceAgainstAbort(publicSnapshotStore.getSnapshot(snapshotRef), signal))
              ?.slice(offset, offset + limit);
          if (!page) return new TextEncoder().encode('');
          if (page.length === 0) {
            return new TextEncoder().encode('');
          }
          nquads.push(serializeWorkspacePublicSnapshotQuads(page).trimEnd());
          logFirstPageDetail(() => `Sync responder SWM snapshot for "${contextGraphId}" ref=${snapshotRef}: auth=${authDurationMs}ms quads=${page.length}`);
        } else if (phase === 'meta') {
          const queryStartedAt = Date.now();
          const session = prepareResponderSession(
            'Shared memory meta',
            `${peerId}:swm-meta:${contextGraphId}`,
            request.syncSessionId,
            offset,
          );
          const rows = await readSwmMetaPage({
            store,
            graphMembership: await graphListMemo.get({
              refresh: session?.refreshRowList ?? offset === 0,
              refreshGeneration: offset === 0 ? session?.refreshGeneration : undefined,
              signal,
            }),
            registeredSubGraphNames: await swmAdmissionMemo.get(
              contextGraphId,
              {
                refresh: session?.refreshRowList ?? offset === 0,
                refreshGeneration: offset === 0 ? session?.refreshGeneration : undefined,
                signal,
              },
            ),
            contextGraphId,
            cutoffIso: cutoff,
            offset,
            limit: durableMetaLimit,
            signal,
            rowListMemo: session ? swmRowsMemo : undefined,
            rowListCacheKey: session?.rowListCacheKey,
            refreshRowList: session?.refreshRowList,
            refreshGeneration: session?.refreshGeneration,
            freshMetaPlanMemo: freshSwmMetaPlanMemo,
            releaseCacheOnShortPage: !usesByteBudgetPage,
          });
          if (publicSnapshotStore) snapshotMembership.noteServedMetadata(contextGraphId, rows);
          const queryDurationMs = Date.now() - queryStartedAt;
          const serializeStartedAt = Date.now();
          const serialized = pageFraming.serialize(rows);
          if (serialized) nquads.push(serialized);
          const serializeDurationMs = Date.now() - serializeStartedAt;
          logFirstPageDetail(() => `Sync responder SWM meta for "${contextGraphId}": auth=${authDurationMs}ms query=${queryDurationMs}ms serialize=${serializeDurationMs}ms`);
        } else {
          const queryStartedAt = Date.now();
          const session = prepareResponderSession(
            'Shared memory data',
            `${peerId}:swm-data:${contextGraphId}`,
            request.syncSessionId,
            offset,
          );
          const rows = await readSwmDataPage({
            store,
            graphMembership: await graphListMemo.get({
              refresh: session?.refreshRowList ?? offset === 0,
              refreshGeneration: offset === 0 ? session?.refreshGeneration : undefined,
              signal,
            }),
            registeredSubGraphNames: await swmAdmissionMemo.get(
              contextGraphId,
              {
                refresh: session?.refreshRowList ?? offset === 0,
                refreshGeneration: offset === 0 ? session?.refreshGeneration : undefined,
                signal,
              },
            ),
            contextGraphId,
            cutoffIso: cutoff,
            offset,
            limit: pageFraming.limit, maxPageBytes: usesByteBudgetPage ? pageFraming.maxPageBytes : undefined,
            signal,
            rowListMemo: session ? swmRowsMemo : undefined,
            rowListCacheKey: session?.rowListCacheKey,
            refreshRowList: session?.refreshRowList,
            refreshGeneration: session?.refreshGeneration,
            freshGraphPlanMemo: freshSwmDataGraphPlanMemo,
            exactGraphPlanMemo: swmDataExactGraphPlanMemo,
            releaseCacheOnShortPage: !usesByteBudgetPage,
          });
          const queryDurationMs = Date.now() - queryStartedAt;
          const serializeStartedAt = Date.now();
          const serialized = pageFraming.serialize(rows);
          if (serialized) nquads.push(serialized);
          const serializeDurationMs = Date.now() - serializeStartedAt;
          logFirstPageDetail(() => `Sync responder SWM data for "${contextGraphId}": auth=${authDurationMs}ms query=${queryDurationMs}ms serialize=${serializeDurationMs}ms`);
        }

        if (nquads.length === 0) return new TextEncoder().encode('');
      } else if (phase === 'meta') {
        // Durable-meta serve-skip (#1233). When the injected policy predicate
        // says to withhold this CG's `_meta` (production: the agents registry
        // system CG, whose `_meta` is bloated per-heartbeat KA/KC records with NO
        // cross-node consumer — agent facts are served from the DATA phase — and
        // serving it just re-propagates the bloat across the mesh), skip
        // materializing/serializing it and leave `nquads` empty, which returns an
        // empty (completed) meta page. The requester tolerates this exactly like
        // a legitimately-empty meta graph — it treats an empty body as clean EOF
        // (page-fetch.ts: `if (!nquadsText) break`). Only THIS durable-meta
        // snapshot is withheld: the DATA phase, and any CG the predicate does not
        // flag, are untouched. The predicate reads the `DKG_SERVE_AGENTS_META`
        // kill-switch per call at the wiring site, so it is reversible at runtime.
        if (shouldWithholdDurableMeta?.(contextGraphId)) {
          logDebug(
            createOperationContext('sync'),
            `Sync responder withholding durable meta for "${contextGraphId}" (serve-skip policy)`,
          );
        } else {
          if (offset === 0 && assetUals === undefined) await params.beforeServingDurableMeta?.(contextGraphId, signal);
          const queryStartedAt = Date.now();
          const session = prepareResponderSession(
            'Durable meta',
            `${peerId}:durable-meta:${contextGraphId}:${assetSelectionKey}`,
            request.syncSessionId,
            offset,
          );
          const rows = await readDurableMetaPage({
            store,
            contextGraphId,
            registeredSubGraphNames: await subGraphRegistrationMemo.get(
              contextGraphId,
              {
                refresh: session?.refreshRowList ?? offset === 0,
                refreshGeneration: offset === 0 ? session?.refreshGeneration : undefined,
                signal,
              },
            ),
            offset, keptIdsInside: keptIdsInside?.(contextGraphId),
            limit: durableMetaLimit,
            signal,
            rowListMemo: session ? durableMetaRowsMemo : undefined,
            rowListCacheKey: session?.rowListCacheKey,
            refreshRowList: session?.refreshRowList,
            refreshGeneration: session?.refreshGeneration,
            metaPlanMemo: durableMetaPlanMemo,
            onSessionPlanFailure: reportDetachedFailure,
            assetUals,
            maxResponseBytes: pageFraming.maxPageBytes,
            // NON-NEGOTIATED legacy requesters (no wire `pageMode`) must fail
            // loud on an oversized `_meta` subject rather than receive a byte-fit
            // SHORT page they would read as EOF — silent metadata loss + a #1788
            // seal split. Negotiated (testnet-canary+) requesters keep the
            // verified byte-fit behavior (empty=EOF pagination, so short≠EOF).
            oversizedSubjectPolicy: usesMetaByteBudget ? 'byte-fit' : 'fail-loud',
          });
          const queryDurationMs = Date.now() - queryStartedAt;
          const serializeStartedAt = Date.now();
          // Byte-cap the durable-meta response (#1916) exactly like durable data:
          // the subject-atomic extend can return a whole (or oversized) subject,
          // so serialize within the frame budget rather than emitting unbounded
          // N-Quads. The extend keeps every valid seal well under the budget, so
          // this only ever truncates a pathological oversized subject.
          //
          // Pagination contract: durable meta uses byte-budget pagination where a
          // SHORT page is NOT EOF — only an empty page is. The requester's
          // short≠EOF handling is a requester-side default (page-fetch:
          // syncPageSize=8192 > SYNC_PAGE_SIZE), and since #1923 it is ALSO
          // negotiated on the wire via `pageMode` (usesMetaByteBudget). The
          // subject-atomic byte-fit in readDurableMetaPage already bounds every
          // page ≤ budget AND to whole subjects, so both the negotiated
          // (byte-budget serializer) and the non-negotiated (plain serializer)
          // branches are frame-safe and never split a subject; the gate here just
          // honours the explicit contract.
          const serialized = pageFraming.serialize(rows);
          if (serialized) nquads.push(serialized);
          const serializeDurationMs = Date.now() - serializeStartedAt;
          logFirstPageDetail(() => `Sync responder durable meta for "${contextGraphId}": auth=${authDurationMs}ms query=${queryDurationMs}ms serialize=${serializeDurationMs}ms`);
        }
      } else {
        const durableDataPolicy = requestProfile.durableData;
        const queryStartedAt = Date.now();
        const session = prepareResponderSession(
          'Durable data',
          `${peerId}:durable-data:${contextGraphId}:${assetUals === undefined
            ? (sinceBatchId == null ? 'full' : sinceBatchId.toString())
            : assetSelectionKey}`,
          request.syncSessionId,
          offset,
        );
        const page = await readDurableDataPageWithLease({
          store,
          graphMembership: await graphListMemo.get({
            refresh: session?.refreshRowList ?? offset === 0,
            refreshGeneration: offset === 0 ? session?.refreshGeneration : undefined,
            signal,
          }),
          contextGraphId,
          sinceBatchId,
          offset,
          limit: durableDataPolicy.limit,
          signal,
          rowListMemo: session && durableDataPolicy.cacheMode === 'session-snapshot'
            ? durableDataRowsMemo
            : undefined,
          rowListCacheScope: session && durableDataPolicy.cacheMode === 'session-snapshot'
            ? peerId
            : undefined,
          refreshRowList: session?.refreshRowList,
          refreshGeneration: session?.refreshGeneration,
          exactDataSessionMemo: durableDataPolicy.cacheMode === 'page-only'
            ? pageOnlyExactDataSessionMemo
            : durableDataExactSessionMemo,
          exactGraphPlanCacheKey: durableDataPolicy.cacheMode === 'page-only'
            ? session?.refreshGeneration
            : undefined,
          maxPageBytes: durableDataPolicy.cacheMode === 'page-only'
            ? durableDataPolicy.maxPageBytes
            : undefined,
          // A byte-bounded response may contain only a prefix of the row slice
          // loaded above. Do not release the immutable session snapshot merely
          // because that slice was short; the explicit empty request is EOF.
          releaseCacheOnShortPage: !usesByteBudgetPage,
          assetUals,
          exactGraphReadMode: durableDataPolicy.exactGraphReadMode,
          exactAssetExportCache: durableDataPolicy.usesExactAssetExport ? exactAssetExportCache : undefined,
          keepsContextGraphId,
        });
        const rows = page.rows;
        if (page.responseLease) exactExportLeases.push(page.responseLease);
        const queryDurationMs = Date.now() - queryStartedAt;
        const serializeStartedAt = Date.now();
        const serialized = pageFraming.serialize(rows);
        if (serialized) nquads.push(serialized);
        const serializeDurationMs = Date.now() - serializeStartedAt;
        logFirstPageDetail(() => `Sync responder durable data for "${contextGraphId}": auth=${authDurationMs}ms query=${queryDurationMs}ms serialize=${serializeDurationMs}ms`);
      }

      const totalDurationMs = Date.now() - handlerStartedAt;
      if (totalDurationMs > 100) {
        logDebug(createOperationContext('sync'), `Sync responder total for "${contextGraphId}" (phase=${phase}, workspace=${isWorkspace}): ${totalDurationMs}ms`);
      }
      const bytes = await encodeResolvedExactSyncResponse(new TextEncoder().encode(nquads.join('\n')), { profile: requestProfile.pageCompression, signal });
      for (const lease of exactExportLeases) await lease.assertCurrent();
      throwIfAborted(signal);
      return bytes;
    };

    const plane: SyncResponderPlane = isWorkspace ? 'shared-memory' : 'durable';
    const serveCooled = (authDurationMs: number) => cooling.run({
      contextGraphId, plane, phase,
      selection: assetUals !== undefined ? `exact:${assetSelectionKey}` : sinceBatchId == null ? 'full' : 'delta',
      stage: offset > 0 && request.syncSessionId ? 'continuation' : 'start',
    }, (reportDetachedFailure) => serveAuthorizedStage(authDurationMs, reportDetachedFailure));
    const preAuthorizationScheduling: SyncResponderScheduling = {
      plane,
      lane: 'pre_authorization',
      priority: 0,
      priorityClass: 'default',
    };
    const response: Promise<Uint8Array> = prioritySchedulingEnabled
      ? limiter.runTwoStage(
          peerId,
          signal,
          preAuthorizationScheduling,
          prepareResponderStage,
          (prepared) => {
            if (prepared.kind === 'respond') return undefined;
            const priority = contextGraphPriority(contextGraphPriorities, contextGraphId);
            return {
              scheduling: {
                plane,
                contextGraphId,
                lane: 'responder' as const,
                priority,
                priorityClass: syncPriorityClass(priority),
              },
              work: () => serveCooled(prepared.authDurationMs),
            };
          },
        ).then((result) => {
          if (result instanceof Uint8Array) return result;
          if (result.kind === 'respond') return result.bytes;
          throw new Error('sync responder authorized stage did not produce response bytes');
        })
      : limiter.run(
          peerId,
          signal,
          { plane, contextGraphId, lane: 'responder', priority: 0, priorityClass: 'default' },
          async () => {
            const prepared = await prepareResponderStage();
            return prepared.kind === 'respond'
              ? prepared.bytes
              : serveCooled(prepared.authDurationMs);
          },
        );

    const guardSyncResponseBytes = (bytes: Uint8Array): Uint8Array => {
      if (bytes.byteLength <= DEFAULT_MAX_READ_BYTES) return bytes;
      const message = `Sync responder refused ${bytes.byteLength}-byte response for `
        + `"${contextGraphId}" (phase=${phase}, workspace=${isWorkspace}): exceeds `
        + `${DEFAULT_MAX_READ_BYTES}-byte transport frame cap; response must be paginated below the transport ceiling`;
      logWarn(createOperationContext('sync'), message);
      throw new Error(message);
    };

    return response.then((res) => {
      const guarded = guardSyncResponseBytes(res);
      getMetrics().syncResponseTotal.add(1, { outcome: 'ok' });
      return guarded;
    }).catch((failure) => {
      const cooling = failure instanceof SyncCoolingFailure ? failure : undefined;
      const err = cooling?.kind === 'cooling'
        ? new SyncResponderBusyError(formatSyncNotServable(cooling.refusal.reason, cooling.refusal.retryAfterMs!))
        : cooling ? cooling.cause : failure;
      const outcome = err instanceof SyncResponderBusyError ? 'busy'
        : err instanceof SyncRowSnapshotLimitError || err instanceof SyncRowSnapshotBudgetError ? 'limit' : 'error';
      getMetrics().syncResponseTotal.add(1, { outcome });
      span.setAttribute('dkg.sync_response_outcome', outcome);
      const deliver = (legacy: unknown): Uint8Array => {
        if (request.refusalV1 === true && cooling) return encodeSyncRefusal(cooling.refusal);
        throw legacy;
      };
      if (err instanceof SyncResponderBusyError) {
        logDebug(createOperationContext('sync'), `Sync responder busy for "${contextGraphId}" from peer ${peerId} (phase=${phase}): ${err.message}`);
        return deliver(new QuietRetryableHandlerError(err.message));
      }
      if (err instanceof SyncRowSnapshotLimitError) {
        logWarn(
          createOperationContext('sync'),
          `Sync responder snapshot limit for "${contextGraphId}" from peer ${peerId} (phase=${phase}, workspace=${isWorkspace}): active=${err.activeEntries}/${err.maxEntries} cached=${err.cachedEntries} inflight=${err.inflightEntries} key=${err.key}`,
        );
        return deliver(new QuietRetryableHandlerError(
          `sync responder snapshot limit exceeded (active=${err.activeEntries}/${err.maxEntries})`,
        ));
      }
      if (err instanceof SyncRowSnapshotBudgetError) {
        logWarn(
          createOperationContext('sync'),
          `Sync responder snapshot memory budget for "${contextGraphId}" from peer ${peerId} ` +
          `(phase=${phase}, workspace=${isWorkspace}, reason=${err.reason}, rows=${err.rows}, ` +
          `bytesEstimate=${err.bytesEstimate}, key=${err.key})`,
        );
        return deliver(new QuietRetryableHandlerError(err.message));
      }
      if (err instanceof DurableMetaPageFrameError) {
        // Loud, non-retryable failure (#1788/#1916): an oversized `_meta` subject
        // cannot be served frame-safe to a non-negotiated legacy requester, and
        // byte-fitting it would be a silent short=EOF metadata loss. Retrying
        // cannot help — surface it as a hard error so the round fails visibly
        // rather than completing with partial metadata. Root fix: #1921.
        logWarn(
          createOperationContext('sync'),
          `Sync responder cannot serve durable meta frame-safe to a non-negotiated (legacy) `
          + `requester for "${contextGraphId}" from peer ${peerId}: ${err.message}`,
        );
        return deliver(err);
      }
      return deliver(err);
    }).finally(() => {
      for (const lease of exactExportLeases) lease.release();
    });
    } catch (preLimiterErr) {
      // Malformed/unparseable request or a pre-limiter validation/abort throw —
      // count it as an invalid outcome before preserving the throw (withSpan
      // still records the span ERROR + the stream reset behaviour is unchanged).
      getMetrics().syncResponseTotal.add(1, { outcome: 'invalid' });
      throw preLimiterErr;
    }
  }));
  return { closeAndDrain: () => preparedContentCache?.closeAndDrain() ?? Promise.resolve() };
}
