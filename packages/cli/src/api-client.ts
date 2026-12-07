import { createPublicCheckpointClient } from './public-checkpoint-client.js';
import { normalizeContextGraphIdOrUri } from './context-graph-identifiers.js';
import type { FinalizedAssertionPublishResponse, KnowledgeAssetPublishResponse } from './knowledge-asset-publish-response.js';
export type { KnowledgeAssetPublishResponse, ConfirmedCatalogObligationPendingResponseV1, ConfirmedCatalogTransactionResponseV1 } from './knowledge-asset-publish-response.js';
import type { QueryOptions } from './query-options.js';
import { shareJobPath, shareJobsPath, shareReconciliationPath, type ShareJobReference, type ShareJobsListOptions, type ShareJobsListResult } from './share-job-client-paths.js';
import { publisherJobsPath, type PublisherJobsPageOptions, type PublisherJobsResult } from './publisher-job-client-paths.js';
import { createEntityClient } from './entity-search/client.js';
import { createViewSemanticsClient } from './view-semantics-client.js';
import { createContextGraphPublishersClient } from './context-graph-publishers-client.js';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type {
  ContextGraphAssetFetchResult,
  ContextGraphReconcileResult,
  ContextGraphSyncMode,
  RandomSamplingDisabledReason,
} from '@origintrail-official/dkg-agent';
import type {
  ShareReconciliationInput, ShareReconciliationResult, AssertionPullFromOptions,
  AsyncLiftRetryOutcome,
  AsyncPreparedPublishPayload,
  JournalReadResult,
  LiftJobRetryProjection,
  PersistedLiftJob,
  PublicationPricingPolicy,
} from '@origintrail-official/dkg-publisher';
import { isSafeJobId, SAFE_JOB_ID_ERROR } from '@origintrail-official/dkg-publisher';
import { DkgHomeFiles, isProcessRunning } from './config.js';
import type { ContextGraphListOnChainView } from './context-graph-list-format.js';
import type { ContextGraphJoinResult } from './context-graph-join-result.js';
import {
  serializeAgentListOptions,
  type AgentListPageOptions,
} from '@origintrail-official/dkg-core';
import { loadApiClientToken } from './auth.js';
import type { KnowledgeAssetWritableQuad } from './knowledge-asset-write-contract.js';
import {
  finalizedPublishOptionsPayload,
  type KnowledgeAssetFinalizedPublishOptions,
} from './finalized-publish-options.js';
import { parseRegisterPcaAgentResult, type RegisterPcaAgentResult } from './pca-confirmation-wire.js';
import { CPU_PROFILE_PATH, cpuProfileRequestTimeoutMs, type CpuProfileResult } from './cpu-profile-wire.js';
import { DaemonOutcomeUnknownError } from './daemon-outcome-unknown-error.js';
import { longRequestDispatcher } from './daemon/local-agent-channel-fetch.js';
import { READ_GRAPHS_PATH, READ_GRAPHS_REQUEST_TIMEOUT_MS, readGraphsStatusPath, type ReadGraphsAction, type ReadGraphsRequest } from './read-graphs-wire.js';
import {
  serializeStatusQuery,
  type StatusQueryOptions,
  type StoreQuadsStatusFields,
  type StoreReachabilityFields,
} from './status-store-quads-wire.js';
import type { DaemonRuntimeStatusFields } from './status-runtime-wire.js';
import type {
  CatchupContextGraphIdentity,
  CatchupStatusResponse,
  CatchupStatusWireResponse,
  ContextGraphOnChainReferenceNote,
} from './catchup-status.js';
import type { QueryCatalogReadResponse } from '@origintrail-official/dkg-core/query-catalog';
import { REPEATS_ON_ANY_AUTHORITY_ANSWER, REPEATS_ON_OWN_AUTHORITY_ANSWER, authorityRetryWaitMs, type RequestDeadline } from './api-client-authority-retry.js';
import {
  resolveDaemonRequestDeadlines,
  type DaemonRequestDeadlines,
} from '@origintrail-official/dkg-core/daemon-request-deadlines';
import type { PublicQueryResult, ViewQuerySemantics } from '@origintrail-official/dkg-core';
export type { KnowledgeAssetFinalizedPublishOptions } from './finalized-publish-options.js';
export type { KnowledgeAssetWritableQuad } from './knowledge-asset-write-contract.js';
/**
 * `/api/verify` collects signatures for up to 30 minutes when the request names
 * no `timeoutMs` (the agent default in packages/agent/src/dkg-agent-endorse.ts).
 * Its deadline follows the request plus this margin, so the client never cuts
 * the collection short; Node's fetch still stops waiting for headers after
 * 300 s, as it did before this client had deadlines of its own.
 */
const VERIFY_DEFAULT_COLLECTION_TIMEOUT_MS = 30 * 60_000;
const REQUEST_CARRIED_TIMEOUT_MARGIN_MS = 30_000;

export { DaemonOutcomeUnknownError };

/**
 * Whether a failed request got no daemon answer: the client deadline expired,
 * or Node's fetch (undici) stopped waiting on its own after 300 s without
 * headers or body progress (a `fetch failed` / `terminated` TypeError with an
 * `UND_ERR_HEADERS_TIMEOUT` / `UND_ERR_BODY_TIMEOUT` cause). An HTTP error
 * answer never counts, even one that lands as the deadline expires.
 */
function isUnansweredRequest(err: unknown, signal: AbortSignal): boolean {
  const facts = classifyTransportError(err);
  if (facts.httpStatus !== undefined) return false;
  return signal.aborted
    || facts.codes.has('UND_ERR_HEADERS_TIMEOUT')
    || facts.codes.has('UND_ERR_BODY_TIMEOUT');
}

function knowledgeAssetHistoryHint(name: string, contextGraphId: string, subGraphName?: string): string {
  const subGraph = subGraphName ? ` --sub-graph-name ${subGraphName}` : '';
  return `Check \`dkg ka history ${name} --context-graph-id ${contextGraphId}${subGraph}\` before retrying.`;
}

function knowledgeAssetMutationDeadline(name: string, contextGraphId: string, subGraphName?: string): RequestDeadline {
  return { outcomeUnknownHint: knowledgeAssetHistoryHint(name, contextGraphId, subGraphName) };
}

/** An unanswered async admission may still have stored a job: point at the job list, not at a re-run. */
function asyncJobAdmissionDeadline(kind: 'share' | 'publish', name: string, contextGraphId: string): RequestDeadline {
  // Jobs are stored under the bare ID, and the share-job list compares its filter as given.
  const id = normalizeContextGraphIdOrUri(contextGraphId);
  const jobList = kind === 'share'
    ? `dkg ka share-jobs --context-graph-id ${id}`
    : `dkg publisher jobs --context-graph ${id}`;
  return { outcomeUnknownHint: `A ${kind} job for "${name}" may exist: look for it with \`${jobList}\` before retrying.` };
}

export interface PublisherJobResponse {
  job: PersistedLiftJob;
  retryState: LiftJobRetryProjection;
}

export interface PublisherJobPayloadResponse extends PublisherJobResponse {
  /** Named lifecycle publish jobs have no raw prepared payload; the route serves null there. */
  payload: AsyncPreparedPublishPayload | null;
}

type AssertFalse<T extends false> = T;
type _PublisherCompatibilityBroadcastRequiresExplicitGuard = AssertFalse<
  Extract<PublisherJobResponse['job'], { readonly status: 'broadcast' }> extends {
    readonly broadcast: { readonly txHash: `0x${string}` };
  } ? true : false
>;

export type ContextGraphJoinPolicyMode = 'manual' | 'open';

export interface ContextGraphJoinPolicyResponse {
  contextGraphId: string;
  mode: ContextGraphJoinPolicyMode;
  maxMembers?: number | null;
  maxApprovalsPerHour?: number | null;
  memberCount?: number;
  approvalsLastHour?: number;
  ownerAgentAddress?: string;
  updatedAt?: number | null;
  [key: string]: unknown;
}

export type ContextGraphJoinPolicyUpdate =
  | { mode: 'manual' }
  | {
      mode: 'open';
      maxMembers: number;
      maxApprovalsPerHour: number;
      acknowledgeOpenEnrollment: true;
    };

export type QueryResult =
  | PublicQueryResult<
      Record<string, string>,
      { subject: string; predicate: string; object: string; graph: string }
    >
  | { type?: undefined; [key: string]: unknown };

export interface PreSignedAuthorAttestationPayload {
  address: string;
  /**
   * OT-RFC-43 Section F2 -- the packed reservedKaId the author signed the
   * AuthorAttestation over, as a decimal string (uint256-safe over JSON).
   * Required: the digest binds it, so the daemon honours the author's
   * reserved slot rather than re-allocating.
   */
  reservedKaId: string;
  signature: { r: string; vs: string };
}

export interface KnowledgeAssetCreateOptions {
  subGraphName?: string;
  quads?: KnowledgeAssetWritableQuad[];
  /**
   * Seal the draft after writing `quads` (default true). `false` keeps an
   * editable WM draft and never touches the chain. Cannot be combined with
   * `alsoShareSwm`/`alsoPublishVm` (those require a sealed assertion).
   */
  finalize?: boolean;
  authorAgentAddress?: string;
  preSignedAuthorAttestation?: PreSignedAuthorAttestationPayload;
  schemeVersion?: number;
  alsoShareSwm?: boolean;
  alsoPublishVm?: boolean | KnowledgeAssetFinalizedPublishOptions;
  awaitCuratorAck?: boolean;
}

export interface KnowledgeAssetCreateResponse {
  name?: string;
  assertionUri?: string;
  status?: string;
  written?: number;
  merkleRoot?: string;
  shareOperationId?: string; catalogHandoff?: KnowledgeAssetShareResponse['catalogHandoff'];
  swmShared?: boolean;
  promotedCount?: number;
  publishReady?: boolean;
  /** Core peers whose StorageACKs backed a confirmed VM publish. */
  storageAckPeerIds?: string[];
  errors?: KnowledgeAssetLifecycleError[];
  [key: string]: unknown;
}

export interface KnowledgeAssetWriteResponse {
  written: number;
}

export interface KnowledgeAssetShareResponse {
  swmShared: boolean;
  promotedCount: number;
  sealed?: boolean;
  publishReady?: boolean;
  shareOperationId?: string; catalogHandoff?: { state: 'pending'; reason: string; recoveryJobId: string; recoveryStatusUrl: string };
  errors?: KnowledgeAssetLifecycleError[];
}

export interface KnowledgeAssetShareTargetOptions {
  subGraphName?: string;
  /** @deprecated New Knowledge Assets are atomic. Only `"all"` is accepted. */
  entities?: string[] | 'all';
}

export interface KnowledgeAssetShareOptions extends KnowledgeAssetShareTargetOptions {
  awaitCuratorAck?: boolean;
  /** @deprecated `true` is rejected; graph-scoped KAs are always seal-before-share. */
  skipSeal?: boolean;
}

export type KnowledgeAssetShareAsyncOptions = KnowledgeAssetShareTargetOptions;

export interface KnowledgeAssetLifecycleError {
  phase?: string;
  code?: string;
  message?: string;
  [key: string]: unknown;
}

export interface KnowledgeAssetPublishAsyncResponse {
  jobId: string;
  status: string;
  contextGraphId: string;
  name: string;
  subGraphName?: string;
  shareOperationId?: string;
  contentScopeVersion?: number;
  kaUal?: string;
  assertionVersion?: string;
  publicTripleCount?: number;
  privateTripleCount?: number;
  sealMerkleRoot?: string;
  intentKey?: string;
  /**
   * GH#1786 — the RESOLVED author this job will publish. Lets a caller verify which
   * author was selected before the job runs, and detect a daemon that ignored a
   * supplied `selectedAuthorAgentAddress` (older daemons omit it).
   */
  agentAddress?: string;
}

export type KnowledgeAssetShareJobState =
  | 'queued'
  | 'running'
  | 'failed'
  | 'failed_retrying'
  | 'succeeded';

export interface KnowledgeAssetShareJobView {
  jobId: string;
  state: KnowledgeAssetShareJobState;
  contextGraphId: string;
  assertionName: string;
  subGraphName?: string;
  entities: readonly string[] | 'all';
  enqueuedAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  entitiesPromoted?: number;
  /** The attempts counted against the job's budget: never more than `maxAttempts`. */
  attempts: number;
  maxAttempts: number;
  /** The attempts automatic recovery made after the budget was spent; absent when there were none. */
  recoveryAttempts?: number;
  nextRetryAt?: string;
  lastError?: {
    code: string;
    message: string;
    retryable: boolean;
  };
  reason?: string;
}

export interface AssertionCreateResponse extends Record<string, unknown> {
  assertionUri: string;
  written?: number;
  seal?: {
    merkleRoot: string;
    authorAddress: string;
    schemeVersion: number;
    chainId: string;
    kav10Address: string;
    eip712Digest: string;
  };
  promotedCount?: number;
  shareOperationId?: string;
}

function createAlsoPublishVmPayload(value: unknown): boolean | Record<string, unknown> {
  if (typeof value === 'boolean') return value;
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (Object.keys(value).length === 0) return {};
    const payload = finalizedPublishOptionsPayload(value as KnowledgeAssetFinalizedPublishOptions);
    if (payload) return payload;
    throw new Error(
      'alsoPublishVm options object must include at least one supported option; use true to publish with defaults',
    );
  }
  throw new Error('alsoPublishVm must be a boolean or publish-options object');
}

function hasOwnKey<K extends PropertyKey>(value: unknown, key: K): value is Record<K, unknown> {
  return value !== null
    && typeof value === 'object'
    && Object.prototype.hasOwnProperty.call(value, key);
}

function assertSupportedAsyncShareOptions(options: KnowledgeAssetShareAsyncOptions | undefined): void {
  assertAtomicKnowledgeAssetShare(options);
  if (hasOwnKey(options, 'skipSeal') && options.skipSeal !== undefined) {
    throw new Error('skipSeal is not supported; graph-scoped Knowledge Assets are always seal-before-share');
  }
  if (hasOwnKey(options, 'awaitCuratorAck') && options.awaitCuratorAck !== undefined) {
    throw new Error('awaitCuratorAck is not supported for async share; use knowledgeAssetShare() when curator acknowledgement must block');
  }
}

function assertAtomicKnowledgeAssetShare(options: KnowledgeAssetShareTargetOptions | undefined): void {
  if (Array.isArray(options?.entities)) {
    throw new Error(
      'entities selection is not supported; graph-scoped Knowledge Assets are shared atomically',
    );
  }
}

function assertionCreateResponse(result: KnowledgeAssetCreateResponse): AssertionCreateResponse {
  if (typeof result.assertionUri !== 'string' || result.assertionUri.length === 0) {
    throw new Error('Knowledge asset create response missing assertionUri for assertion compatibility');
  }
  return { ...result, assertionUri: result.assertionUri };
}

function assertExclusiveAuthorFields(args: {
  authorAgentAddress?: string;
  preSignedAuthorAttestation?: PreSignedAuthorAttestationPayload;
}): void {
  if (args.authorAgentAddress != null && args.preSignedAuthorAttestation != null) {
    throw new Error('authorAgentAddress and preSignedAuthorAttestation are mutually exclusive');
  }
}

function assertCreateFinalizeFieldsHaveQuads(args: {
  quads?: unknown[];
  finalize?: boolean;
  authorAgentAddress?: string;
  preSignedAuthorAttestation?: PreSignedAuthorAttestationPayload;
  schemeVersion?: number;
}): void {
  const hasFinalizeOnlyField =
    args.authorAgentAddress != null ||
    args.preSignedAuthorAttestation != null ||
    args.schemeVersion !== undefined;
  // These fields only take effect at finalize, so they require both non-empty
  // quads AND finalize !== false -- mirrors the daemon create-route guard.
  const willFinalize = Array.isArray(args.quads) && args.quads.length > 0 && args.finalize !== false;
  if (hasFinalizeOnlyField && !willFinalize) {
    throw new Error('authorAgentAddress, preSignedAuthorAttestation, and schemeVersion require non-empty quads and finalize !== false');
  }
}

/**
 * Response shape for `/api/random-sampling/status`. Mirrors
 * `RandomSamplingStatus` from `@origintrail-official/dkg-agent` but
 * lives here so the CLI doesn't take a runtime dep on the agent
 * package (only types). The `loop.lastOutcome` is intentionally
 * `unknown` -- the CLI prints it as JSON; the structured discrimination
 * is the prover's concern, not the CLI's. `disabledReason` distinguishes
 * identity, admission, adapter, and bind failures without a chain call.
 */
export interface RandomSamplingStatusResponse {
  enabled: boolean;
  role: 'core' | 'edge';
  identityId: string;
  /** Optional for compatibility with daemons that predate explicit status reasons. */
  disabledReason?: RandomSamplingDisabledReason | null;
  /** Optional for older daemons; true while disabled prover resources are draining. */
  retiring?: boolean;
  loop: null | {
    totalTicks: number;
    inflight: boolean;
    lastTickAt: string | null;
    lastOutcome: unknown;
    submittedCount: number;
    lastSubmittedTxHash: string | null;
    lastSubmittedAt: string | null;
    /**
     * Distinct challenges (proof periods) first seen in the daemon's trailing
     * 24-hour window; repeated ticks on one period count once. This and the
     * three health fields below are optional because older daemons omit them;
     * the CLI renders a missing counter as `n/a`, never as 0.
     */
    challengesReceived24h?: number;
    /** Of those periods, how many this daemon submitted a proof for. */
    proofsSubmitted24h?: number;
    /** Kind of the most recent failed tick (for example `kc-not-synced`), or null. */
    lastFailureClassification?: string | null;
    lastFailureAt?: string | null;
  };
}

export interface RelayStatusResponse {
  isCore: boolean;
  reservationsHeld: number;
  reservationCapacity: number | null;
  activeCircuits: number | null;
  bytesIn: string | null;
  bytesOut: string | null;
  natStatus: 'public' | 'private' | 'unknown';
  advertisedAddresses: string[];
  configuredAnnounceAddresses: string[];
}

export interface DaemonStatusResponse extends StoreQuadsStatusFields, StoreReachabilityFields, DaemonRuntimeStatusFields {
  name: string;
  peerId: string;
  nodeRole?: string;
  networkConfig?: string;
  networkId?: string;
  networkName?: string | null;
  uptimeMs: number;
  connectedPeers: number;
  relayConnected: boolean;
  multiaddrs: string[];
  relay: RelayStatusResponse;
  /**
   * RFC-64 scheduling input for explicitly requested Context Graphs. The
   * requested scope is not a public classification; runtime classification
   * still chooses the public or private synchronization lane.
   */
  rfc64SelectedPublicSync?: {
    defaultEnabled: boolean;
    /**
     * Requested scheduling scope; runtime classification still chooses the
     * lane. Without a node-operator token, only its catalog-backed graphs.
     */
    requestedContextGraphs: string[];
    /** Size of the whole requested scope. Absent on older daemons. */
    requestedContextGraphCount?: number;
    catalogBackedContextGraphs: string[];
  };
  /**
   * Subscriptions known only by their on-chain name hash (aggregate only;
   * the admin subscription list names them). Absent on older daemons.
   */
  contextGraphIdentity?: {
    nameHashOnly: number;
    /** Of those, blocked by a conflicting on-chain binding on this node. */
    bindingConflicts?: number;
    message?: string;
  };
  chain?: {
    chainId: string | null;
    configured: boolean;
    rpcEndpointCount: number;
    hubConfigured: boolean;
  } | null;
  // Triple-store backend fields (RFC 120). For local backends only
  // `storeBackend` is meaningful; external backends additionally surface
  // `storeUrl`, the cached quad count described by StoreQuadsStatusFields and,
  // when requested, StoreReachabilityFields (status-store-quads-wire.ts).
  storeBackend?: string;
  storeUrl?: string | null;
  // Concurrency admission control (PR #1209 limiter, surfaced by #1230):
  // inFlight = requests currently holding a slot, max = effective cap
  // (0 = disabled), rejectedTotal = cumulative 503-shed count since boot.
  // Optional: daemons predating #1230 omit it.
  admission?: {
    inFlight: number;
    max: number;
    rejectedTotal: number;
  };
  // Event-loop delay over the last complete window (ms; null before the first
  // sample). Null when the daemon runs no gauge; absent on older daemons.
  eventLoopDelay?: {
    p50Ms: number | null;
    p99Ms: number | null;
    maxMs: number | null;
    windowMs: number;
  } | null;
  // Auto-update status (surfaced by /api/status). Optional — daemons may omit.
  // `updateAvailable` is null until the first check completes;
  // `updateChannelTargetMissing` is true when a pinned auto-update channel has
  // no acceptable target (tag unpublished / prerelease rejected / non-semver).
  updateAvailable?: boolean | null;
  updateChannelTargetMissing?: boolean;
  latestVersion?: string | null;
  latestCommit?: string | null;
}

export interface ApiClientConnectOptions {
  allowConfigFallback?: boolean;
  /** Explicit connection inputs; omitted values retain environment defaults. 'home' ignores DKG_API_PORT. */
  connection?: { home?: string; token?: string; port?: number | 'home' };
}

function daemonNotRunningMessage(selectedHome: string): string {
  return `Daemon is not running at ${selectedHome}.\n`
    + 'DKG_HOME selects the node directory checked by this command.\n'
    + 'Start a daemon in that directory with: dkg start\n'
    + 'For an existing devnet, set DKG_HOME to its node directory (for example .devnet/node1), then rerun this command.';
}
const DEFAULT_NODE_NAME = 'dkg-node';

function controlPlaneWarning(missingFiles: string[]): string | undefined {
  if (missingFiles.length === 0) return undefined;
  return `Warning: selected DKG home is missing control-plane file(s): ${missingFiles.join(', ')}. Using configured API port fallback.`;
}

function isAmbiguousFallbackName(name: unknown): boolean {
  return typeof name !== 'string' || name.trim() === '' || name.trim() === DEFAULT_NODE_NAME;
}

function configuredApiBaseUrl(apiHost: unknown, port: number): string {
  const configuredHost = typeof apiHost === 'string' ? apiHost.trim() : '';
  const host = !configuredHost || configuredHost === '0.0.0.0'
    ? '127.0.0.1'
    : configuredHost === '::'
      ? '::1'
      : configuredHost;
  const authority = host.includes(':') ? `[${host}]` : host;
  return `http://${authority}:${port}`;
}

interface TransportErrorFacts {
  httpStatus?: number;
  names: Set<string>;
  codes: Set<string>;
  messages: string[];
}

const CONNECTION_FAILURE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
]);
const SHUTDOWN_RESPONSE_DISCONNECT_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'UND_ERR_SOCKET',
]);

function errorField(error: object, key: string): unknown {
  try {
    return (error as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** Normalize the structured facts once; callers retain operation-specific policy. */
function classifyTransportError(error: unknown): TransportErrorFacts {
  const facts: TransportErrorFacts = {
    names: new Set(),
    codes: new Set(),
    messages: [],
  };
  const visited = new Set<object>();
  let candidate = error;
  while (candidate && typeof candidate === 'object' && !visited.has(candidate)) {
    visited.add(candidate);
    const httpStatus = errorField(candidate, 'httpStatus');
    const name = errorField(candidate, 'name');
    const code = errorField(candidate, 'code');
    const message = errorField(candidate, 'message');
    if (facts.httpStatus === undefined && typeof httpStatus === 'number') {
      facts.httpStatus = httpStatus;
    }
    if (typeof name === 'string') facts.names.add(name);
    if (typeof code === 'string') facts.codes.add(code);
    if (typeof message === 'string') facts.messages.push(message);
    candidate = errorField(candidate, 'cause');
  }
  return facts;
}

function isConnectionFailure(err: unknown): boolean {
  const facts = classifyTransportError(err);
  if (facts.httpStatus !== undefined || !facts.names.has('TypeError')) return false;
  return [...facts.codes].some(code => CONNECTION_FAILURE_CODES.has(code))
    || facts.messages.some(message => /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|terminated/i.test(message));
}

function shutdownResponseMayHaveBeenInterrupted(error: unknown): boolean {
  const facts = classifyTransportError(error);
  if (facts.httpStatus !== undefined) return false;
  return [...facts.codes].some(code => SHUTDOWN_RESPONSE_DISCONNECT_CODES.has(code))
    || facts.messages.some(message => /connection reset|socket closed|socket hang up/i.test(message));
}

function isDaemonStatusResponse(value: unknown): value is DaemonStatusResponse {
  if (!value || typeof value !== 'object') return false;
  const status = value as Record<string, unknown>;
  return typeof status.name === 'string'
    && typeof status.peerId === 'string'
    && typeof status.uptimeMs === 'number'
    && Number.isFinite(status.uptimeMs)
    && typeof status.connectedPeers === 'number'
    && Number.isFinite(status.connectedPeers)
    && typeof status.relayConnected === 'boolean'
    && Array.isArray(status.multiaddrs)
    && status.multiaddrs.every(addr => typeof addr === 'string');
}

function requireDaemonStatusResponse(value: unknown, expectedName?: string): DaemonStatusResponse {
  if (!isDaemonStatusResponse(value)) {
    throw new Error('Configured API port did not return a DKG daemon status response.');
  }
  if (expectedName && value.name !== expectedName) {
    throw new Error(
      `Configured API port responded as DKG node "${value.name}", expected selected home node "${expectedName}".`,
    );
  }
  return value;
}

/**
 * GH#1786 — the author-selection coordinate shared by every public publish entry point.
 * Declared ONCE and reused, so `selectedAuthorAgentAddress` cannot drift between the two
 * lanes and the older `publishFromFinalizedAssertion` wrapper: the invariant is structural
 * rather than asserted after the fact.
 */
export interface KnowledgeAssetPublishAuthorSelection {
  subGraphName?: string;
  /**
   * The resident author to publish, for retrying an `AMBIGUOUS_ASSERTION_AUTHOR` 409.
   * Serialized at the TOP level of the body (never inside `options`, where
   * `parseHttpFinalizedPublishOptions` would silently ignore it and publish a different
   * author). Sent on PRESENCE, not truthiness, so a malformed value reaches the daemon's
   * 400 instead of being dropped client-side.
   */
  selectedAuthorAgentAddress?: string;
}

interface ConfigFallbackContext {
  readonly expectedStatusName: string;
  readonly selectedHome: string;
  readonly controlPlaneWarning: string | undefined;
}

export class ApiClient {
  readonly checkpoints = createPublicCheckpointClient({ get: (path, opts) => this.get(path, opts), post: (path, body) => this.post(path, body) });
  private baseUrl: string;
  private token?: string;
  private readonly configFallback?: Readonly<ConfigFallbackContext>;
  private readonly deadlines: DaemonRequestDeadlines;
  readonly controlPlaneWarning?: string;

  constructor(portOrBaseUrl: number | string, token?: string, opts?: {
    configFallback?: ConfigFallbackContext;
    /** Deadline in ms for GET reads (default `DKG_API_READ_TIMEOUT_MS`, else 30 000). */
    readTimeoutMs?: number;
    /**
     * Deadline in ms for every other request (default `DKG_API_LONG_TIMEOUT_MS`,
     * else 240 000; never below `readTimeoutMs`).
     */
    longTimeoutMs?: number;
  }) {
    this.baseUrl = typeof portOrBaseUrl === 'number'
      ? `http://127.0.0.1:${portOrBaseUrl}`
      : portOrBaseUrl.replace(/\/+$/, '');
    this.token = token;
    this.configFallback = opts?.configFallback && Object.freeze({ ...opts.configFallback });
    this.controlPlaneWarning = this.configFallback?.controlPlaneWarning;
    this.deadlines = resolveDaemonRequestDeadlines(opts);
  }

  static async connect(opts: ApiClientConnectOptions = {}): Promise<ApiClient> {
    const homeFiles = new DkgHomeFiles(opts.connection?.home);
    const selectedHome = homeFiles.home;
    const environmentToken = (opts.connection?.token ?? process.env.DKG_AUTH_TOKEN)?.trim();
    const selectedPort = opts.connection?.port ?? process.env.DKG_API_PORT;
    const hasEnvPort = selectedPort !== undefined && selectedPort !== '' && selectedPort !== 'home';
    const envPort = hasEnvPort ? parseInt(String(selectedPort), 10) : null;

    const filePort = hasEnvPort ? null : await homeFiles.readApiPort();
    let port = envPort ?? filePort;
    let configFallback: ConfigFallbackContext | undefined;
    let config: Awaited<ReturnType<DkgHomeFiles['loadConfig']>> | null = null;

    // A persisted api.port contains only the bound port. Pair it with the
    // configured bind host so CLI commands reach daemons bound to a specific
    // non-loopback address. Keep the port usable if config parsing fails.
    if (!hasEnvPort && filePort && homeFiles.configExists()) {
      config = await homeFiles.loadConfig().catch(() => null);
    }

    if (!port) {
      const pid = await homeFiles.readPid();
      if (opts.allowConfigFallback && !hasEnvPort && homeFiles.configExists()) {
        config = config ?? await homeFiles.loadConfig();
        const configuredPort = Number.isFinite(config.apiPort) && config.apiPort > 0 ? config.apiPort : null;
        if (configuredPort && !isAmbiguousFallbackName(config.name)) {
          const missingFiles = ['api.port', ...(pid ? [] : ['daemon.pid'])];
          port = configuredPort;
          configFallback = { expectedStatusName: config.name, selectedHome,
            controlPlaneWarning: controlPlaneWarning(missingFiles) };
        }
      }
    }

    if (!port) {
      const pid = await homeFiles.readPid();
      if (!pid || !isProcessRunning(pid)) {
        throw new Error(daemonNotRunningMessage(selectedHome));
      }
      throw new Error('Cannot read API port. Set DKG_API_PORT or restart: dkg stop && dkg start');
    }

    const homeToken = await loadApiClientToken(homeFiles);
    const token = environmentToken || homeToken;
    const portOrBaseUrl = !hasEnvPort && config
      ? configuredApiBaseUrl(config.apiHost, port)
      : port;
    return new ApiClient(portOrBaseUrl, token, { configFallback });
  }

  /**
   * Both options cost store work on the daemon ({@link StatusQueryOptions}):
   * set them only when that is actually needed, never for polling.
   */
  async status(options: StatusQueryOptions = {}): Promise<DaemonStatusResponse> {
    const query = serializeStatusQuery(options);
    const path = query ? `/api/status?${query}` : '/api/status';
    let status: unknown;
    try {
      status = await this.get<unknown>(path, { auth: false });
    } catch (err) {
      if (this.configFallback && isConnectionFailure(err)) {
        throw new Error(daemonNotRunningMessage(this.configFallback.selectedHome));
      }
      throw err;
    }
    return requireDaemonStatusResponse(status, this.configFallback?.expectedStatusName);
  }

  /**
   * List agents (GH#310). Options and their wire spellings come from the
   * shared contract in src/agents-list-wire.ts — the same module the daemon
   * route derives its parser vocabulary from, so client and server cannot
   * drift apart without a compile error.
   */
  async agents(options: AgentListPageOptions = {}): Promise<{
    agents: Array<{ agentUri: string; name: string; peerId: string; framework?: string; nodeRole?: string }>;
    nextCursor?: string;
  }> {
    const qs = serializeAgentListOptions(options);
    return this.get(`/api/agents${qs ? `?${qs}` : ''}`);
  }

  /**
   * Mint a fresh workspace encryption key for a custodial local agent and
   * re-publish the agent's profile so peers learn the new key. Pass
   * `retireOld: true` to also revoke the previous default key in the same
   * operation (use only after propagation has settled, or for urgent
   * compromise scenarios). Returns the new key URI plus, optionally, the
   * retired one.
   */
  async rotateAgentEncryptionKey(
    address: string,
    opts: { retireOld?: boolean } = {},
  ): Promise<{
    ok: true;
    newKeyId: string;
    retiredKeyId?: string;
    profilePublished: boolean;
    profilePublishError?: string;
  }> {
    return this.post(
      `/api/agent/${encodeURIComponent(address)}/rotate-encryption-key`,
      opts,
    );
  }

  /**
   * Wallet-sign and publish a revocation for a specific workspace encryption
   * key. Refuses to revoke the agent's last active key; rotate first in that
   * case. Idempotent for already-revoked keys.
   *
   * The response surfaces `profilePublished` + `profilePublishError`; callers
   * MUST treat `profilePublished: false` as a partial failure for revocation
   * (peers still encrypt to the supposedly retired key until profile sync).
   */
  async revokeAgentEncryptionKey(
    address: string,
    keyId: string,
  ): Promise<{
    ok: true;
    revokedKeyId: string;
    revokedAt: string;
    profilePublished: boolean;
    profilePublishError?: string;
  }> {
    return this.post(
      `/api/agent/${encodeURIComponent(address)}/revoke-encryption-key`,
      { keyId },
    );
  }

  /**
   * Re-publish the daemon's default agent profile. This is the retry
   * endpoint for the partial-failure path of rotate/revoke: when
   * local persistence succeeded but the implicit republish errored,
   * the caller fixes the underlying transport / chain issue and
   * retries here. Node-admin token only.
   */
  async publishAgentProfile(): Promise<{ ok: true; ual: string | null }> {
    return this.post('/api/agent/publish-profile', {});
  }

  /**
   * V10 Random Sampling prover snapshot. Cheap; safe to poll. Returns
   * `enabled: false` when the node is ineligible or binding failed
   * (edge node, no identity, awaiting sharding-table admission, etc.).
   * Read `disabledReason` for the exact state; `loop` is then `null`.
   */
  async randomSamplingStatus(): Promise<RandomSamplingStatusResponse> {
    return this.get('/api/random-sampling/status');
  }

  async peerInfo(peerId: string): Promise<{
    peerId: string;
    connected: boolean;
    connectionCount: number;
    transports: string[];
    directions: string[];
    remoteAddrs: Array<string | null>;
    protocols: string[];
    syncCapable: boolean;
    syncStatus?: {
      capable: boolean;
      capability?: 'supported' | 'unsupported' | 'unknown';
      lastSuccessfulSyncAt: number | null;
      stale: boolean;
      backoff: {
        failures: number;
        nextRetryAt: number;
        retryInMs: number;
      } | null;
    };
    lastSeen: number | null;
    latencyMs: number | null;
  }> {
    return this.get(`/api/peer-info?peerId=${encodeURIComponent(peerId)}`);
  }

  async skills(): Promise<{
    skills: Array<{
      agentName: string; skillType: string;
      pricePerCall?: number; currency?: string;
    }>;
  }> {
    return this.get('/api/skills');
  }

  async sendChat(
    to: string,
    text: string,
    opts?: { contextGraphId?: string },
  ): Promise<{ delivered: boolean; error?: string }> {
    return this.post('/api/chat', {
      to,
      text,
      ...(opts?.contextGraphId ? { contextGraphId: opts.contextGraphId } : {}),
    });
  }

  async messages(opts?: {
    peer?: string;
    since?: number;
    sinceId?: number;
    limit?: number;
    direction?: 'in' | 'out';
    order?: 'asc' | 'desc';
  }): Promise<{
    messages: Array<{
      id: number; ts: number; direction: 'in' | 'out';
      peer: string; peerName?: string; text: string;
    }>;
  }> {
    const params = new URLSearchParams();
    if (opts?.peer) params.set('peer', opts.peer);
    if (opts?.since) params.set('since', String(opts.since));
    if (typeof opts?.sinceId === 'number') params.set('sinceId', String(opts.sinceId));
    if (opts?.limit) params.set('limit', String(opts.limit));
    if (opts?.direction === 'in' || opts?.direction === 'out') {
      params.set('direction', opts.direction);
    }
    if (opts?.order === 'asc' || opts?.order === 'desc') {
      params.set('order', opts.order);
    }
    const qs = params.toString();
    return this.get(`/api/messages${qs ? '?' + qs : ''}`);
  }

  /**
   * Create an assertion in WM, optionally writing quads + finalizing +
   * promoting in the same call. Maps directly to the extended
   * `POST /api/knowledge-assets` body.
   *
   * RFC-001 Section 9.x -- the assertion lifecycle is the canonical entry
   * point for staging content for VM publish.
   */
  // -- OT-RFC-43 Section 10.5 -- GitHub-shaped Knowledge Asset SDK ------------------
  // Layer-explicit wrappers over /api/knowledge-assets/... (the clean product surface).

  /**
   * Create a KA + open a WM draft. Pass `quads` to write them atomically; by
   * default the draft is also sealed (finalized). Pass `finalize: false` to
   * write a draft WITHOUT sealing -- an editable WM-only assertion that never
   * touches the chain (the only lifecycle available to local-only /
   * on-chain-unregistered CGs).
   */
  async createKnowledgeAsset(
    contextGraphId: string,
    name: string,
    options?: KnowledgeAssetCreateOptions,
  ): Promise<KnowledgeAssetCreateResponse> {
    assertExclusiveAuthorFields(options ?? {});
    assertCreateFinalizeFieldsHaveQuads(options ?? {});
    const payload: Record<string, unknown> = { contextGraphId, name, ...(options ?? {}) };
    if (options?.alsoPublishVm !== undefined) {
      payload.alsoPublishVm = createAlsoPublishVmPayload(options.alsoPublishVm);
    }
    // A create that also shares or publishes runs that work inside this request.
    const sharesOrPublishes = payload.alsoShareSwm === true
      || (payload.alsoPublishVm !== undefined && payload.alsoPublishVm !== false);
    return this.post(
      '/api/knowledge-assets',
      payload,
      sharesOrPublishes ? knowledgeAssetMutationDeadline(name, contextGraphId, options?.subGraphName) : {},
    );
  }

  /** GET a KA's lifecycle state by name. */
  async getKnowledgeAsset(contextGraphId: string, name: string, subGraphName?: string, agentAddress?: string): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({
      contextGraphId,
      ...(subGraphName ? { subGraphName } : {}),
      ...(agentAddress ? { agentAddress } : {}),
    }).toString();
    return this.get(`/api/knowledge-assets/${encodeURIComponent(name)}?${qs}`);
  }

  /** Append quads to the KA's WM draft. */
  async knowledgeAssetWrite(
    contextGraphId: string,
    name: string,
    quads: KnowledgeAssetWritableQuad[],
    options?: { subGraphName?: string },
  ): Promise<KnowledgeAssetWriteResponse> {
    return this.post(`/api/knowledge-assets/${encodeURIComponent(name)}/wm/write`, { contextGraphId, quads, ...(options ?? {}) });
  }

  /** Seal the WM draft (git commit). */
  async knowledgeAssetFinalize(
    contextGraphId: string,
    name: string,
    options?: {
      subGraphName?: string;
      /** @deprecated Only WM finalization is supported. `swm` fails read-only. */
      layer?: 'wm' | 'swm';
      authorAgentAddress?: string;
      preSignedAuthorAttestation?: PreSignedAuthorAttestationPayload;
      schemeVersion?: number;
    },
  ): Promise<{ merkleRoot: string; eip712Digest: string }> {
    // Mirror the mcp-dkg / openclaw / node-ui clients: reject the
    // self-sign vs external-signer conflict client-side instead of relying on
    // the daemon, so every SDK surface enforces the same contract.
    assertExclusiveAuthorFields(options ?? {});
    if (options?.layer === 'swm') {
      throw Object.assign(
        new Error('Legacy root-scoped Knowledge Assets are read-only'),
        { code: 'LEGACY_KA_READ_ONLY' },
      );
    }
    const wireOptions = { ...(options ?? {}) };
    delete wireOptions.layer;
    return this.post(`/api/knowledge-assets/${encodeURIComponent(name)}/wm/finalize`, { contextGraphId, ...wireOptions });
  }

  /** Discard the WM draft. */
  async knowledgeAssetDiscard(contextGraphId: string, name: string, options?: { subGraphName?: string }): Promise<{ discarded: boolean }> {
    return this.post(`/api/knowledge-assets/${encodeURIComponent(name)}/wm/discard`, { contextGraphId, ...(options ?? {}) });
  }

  /** Seed a fresh WM draft from the file's SWM/VM state (git checkout). */
  async knowledgeAssetPullFrom(
    contextGraphId: string,
    name: string,
    layer: 'swm' | 'vm',
    options?: AssertionPullFromOptions,
  ): Promise<Record<string, unknown>> {
    return this.post(`/api/knowledge-assets/${encodeURIComponent(name)}/wm/pull-from`, { contextGraphId, layer, ...(options ?? {}) });
  }

  /** Advance the SWM pointer (WM -> SWM; git push origin <branch>). */
  async knowledgeAssetShare(
    contextGraphId: string,
    name: string,
    options?: KnowledgeAssetShareOptions,
  ): Promise<KnowledgeAssetShareResponse> {
    assertAtomicKnowledgeAssetShare(options);
    if (options?.skipSeal === true) {
      throw new Error('skipSeal is not supported; graph-scoped Knowledge Assets are always seal-before-share');
    }
    return this.post(
      `/api/knowledge-assets/${encodeURIComponent(name)}/swm/share`,
      { contextGraphId, ...(options ?? {}) },
      knowledgeAssetMutationDeadline(name, contextGraphId, options?.subGraphName),
    );
  }

  async knowledgeAssetShareAsync(
    contextGraphId: string,
    name: string,
    options?: KnowledgeAssetShareAsyncOptions,
  ): Promise<{ jobId: string; state: 'queued' }> {
    assertSupportedAsyncShareOptions(options);
    return this.post(
      `/api/knowledge-assets/${encodeURIComponent(name)}/swm/share-async`,
      { contextGraphId, ...(options ?? {}) },
      asyncJobAdmissionDeadline('share', name, contextGraphId),
    );
  }

  async knowledgeAssetShareJobs(options?: ShareJobsListOptions): Promise<ShareJobsListResult> {
    return this.get(shareJobsPath(options));
  }

  /** Read retained execution evidence; never infer retry permission from an unproven result. */
  async knowledgeAssetReconcileShare(input: ShareReconciliationInput): Promise<ShareReconciliationResult> {
    return this.get(shareReconciliationPath(input));
  }

  async knowledgeAssetShareJob(jobId: ShareJobReference, options?: { timeoutMs?: number }): Promise<KnowledgeAssetShareJobView> {
    return this.send(shareJobPath(jobId), { headers: this.authHeaders() }, options);
  }

  async knowledgeAssetCancelShareJob(jobId: string): Promise<{ jobId: string; state: KnowledgeAssetShareJobState }> {
    return this.del(`/api/knowledge-assets/swm/share-jobs/${encodeURIComponent(jobId)}`);
  }

  async knowledgeAssetRecoverShareJob(jobId: string): Promise<{ jobId: string; state: KnowledgeAssetShareJobState }> {
    return this.post(`/api/knowledge-assets/swm/share-jobs/${encodeURIComponent(jobId)}/recover`, {});
  }

  // #1837 — atomic by-exact-jobId TERMINAL record removal (idempotent). Distinct from
  // knowledgeAssetCancelShareJob (DELETE = queued cancellation that retains the row).
  // cleared / already_absent resolve normally (200); rejected throws via post().
  async knowledgeAssetClearShareJob(jobId: string): Promise<{ outcome: 'cleared' | 'already_absent'; jobId: string }> {
    return this.post(`/api/knowledge-assets/swm/share-jobs/${encodeURIComponent(jobId)}/clear`, {});
  }

  /** Publish to VM (mint or update on chain; git push origin main). */
  async knowledgeAssetPublish(
    contextGraphId: string,
    name: string,
    options?: KnowledgeAssetPublishAuthorSelection
      & KnowledgeAssetFinalizedPublishOptions,
  ): Promise<KnowledgeAssetPublishResponse> {
    // GH#1786 — `selectedAuthorAgentAddress` is destructured out alongside
    // `subGraphName` for two reasons: the daemon reads it at the TOP level of the
    // body, and `finalizedPublishOptionsPayload` throws on any key outside its
    // allowlist, so leaving it in would break every publish that supplies it.
    const { subGraphName, selectedAuthorAgentAddress, ...finalizedOptions } = options ?? {};
    const publishOptions = finalizedPublishOptionsPayload(finalizedOptions);
    return this.post(`/api/knowledge-assets/${encodeURIComponent(name)}/vm/publish`, {
      contextGraphId,
      ...(subGraphName ? { subGraphName } : {}),
      // Presence, NOT truthiness: an explicitly empty/malformed selector must reach
      // the daemon so it is rejected 400, rather than being silently omitted here and
      // letting normal author resolution publish a different author.
      ...(selectedAuthorAgentAddress !== undefined ? { selectedAuthorAgentAddress } : {}),
      ...(publishOptions ? { options: publishOptions } : {}),
    }, { ...knowledgeAssetMutationDeadline(name, contextGraphId, subGraphName), repeatOn: REPEATS_ON_OWN_AUTHORITY_ANSWER });
  }

  async knowledgeAssetPublishAsync(
    contextGraphId: string,
    name: string,
    options?: KnowledgeAssetPublishAuthorSelection
      & KnowledgeAssetFinalizedPublishOptions,
  ): Promise<KnowledgeAssetPublishAsyncResponse> {
    const { subGraphName, selectedAuthorAgentAddress, ...finalizedOptions } = options ?? {};
    const publishOptions = finalizedPublishOptionsPayload(finalizedOptions);
    return this.post(`/api/knowledge-assets/${encodeURIComponent(name)}/vm/publish-async`, {
      contextGraphId,
      ...(subGraphName ? { subGraphName } : {}),
      // Presence, NOT truthiness: an explicitly empty/malformed selector must reach
      // the daemon so it is rejected 400, rather than being silently omitted here and
      // letting normal author resolution publish a different author.
      ...(selectedAuthorAgentAddress !== undefined ? { selectedAuthorAgentAddress } : {}),
      ...(publishOptions ? { options: publishOptions } : {}),
    }, asyncJobAdmissionDeadline('publish', name, contextGraphId));
  }

  async createAssertion(
    contextGraphId: string,
    name: string,
    options?: {
      subGraphName?: string;
      quads?: Array<{ subject: string; predicate: string; object: string; graph: string }>;
      finalize?: boolean;
      alsoShareSwm?: boolean;
      authorAgentAddress?: string;
      preSignedAuthorAttestation?: PreSignedAuthorAttestationPayload;
      schemeVersion?: number;
    },
  ): Promise<AssertionCreateResponse> {
    const result = await this.createKnowledgeAsset(
      contextGraphId,
      name,
      options,
    );
    return assertionCreateResponse(result);
  }

  /**
   * Append quads to an existing WM assertion. Wraps
   * `POST /api/knowledge-assets/:name/wm/write`. Used by batched ingest paths
   * (e.g. `dkg index`) that materialize a single named assertion
   * across many round-trips before finalize.
   */
  async appendToAssertion(
    contextGraphId: string,
    name: string,
    quads: Array<{ subject: string; predicate: string; object: string; graph: string }>,
    options?: { subGraphName?: string },
  ): Promise<{ written: number }> {
    return this.post(`/api/knowledge-assets/${encodeURIComponent(name)}/wm/write`, {
      contextGraphId,
      quads,
      ...(options?.subGraphName ? { subGraphName: options.subGraphName } : {}),
    });
  }

  /**
   * Finalize a previously-created assertion. RFC-001 Section 9.x -- computes
   * the canonical merkleRoot, builds the EIP-712 AuthorAttestation,
   * signs (custodial / pre-signed / publisher fallback), and stamps
   * the seal triples to `_meta`.
   */
  async finalizeAssertion(
    contextGraphId: string,
    name: string,
    options?: {
      subGraphName?: string;
      authorAgentAddress?: string;
      preSignedAuthorAttestation?: PreSignedAuthorAttestationPayload;
      schemeVersion?: number;
    },
  ): Promise<{
    assertionUri: string;
    merkleRoot: string;
    authorAddress: string;
    schemeVersion: number;
    chainId: string;
    kav10Address: string;
    eip712Digest: string;
    /** The KA the draft belongs to (absent from a daemon that predates GH#2958). */
    kaUal?: string;
    /** The number the draft will be published as: one above the KA's confirmed version (absent from a daemon that predates GH#2958). */
    assertionVersion?: string;
  }> {
    return this.post(
      `/api/knowledge-assets/${encodeURIComponent(name)}/wm/finalize`,
      {
        contextGraphId,
        ...(options?.subGraphName ? { subGraphName: options.subGraphName } : {}),
        ...(options?.authorAgentAddress
          ? { authorAgentAddress: options.authorAgentAddress }
          : {}),
        ...(options?.preSignedAuthorAttestation
          ? { preSignedAuthorAttestation: options.preSignedAuthorAttestation }
          : {}),
        ...(options?.schemeVersion !== undefined
          ? { schemeVersion: options.schemeVersion }
          : {}),
      },
    );
  }

  /**
   * Publish a previously-finalized assertion to the verifiable-memory
   * chain. The seal in `_meta` (written by `finalizeAssertion`)
   * supplies the AuthorAttestation; the publisher forwards it
   * verbatim and never re-signs.
   *
   * Pre-condition: the assertion must be both finalized AND promoted
   * to SWM. The high-level `publishAssertion` helper handles the
   * whole sequence in one call.
   *
   * Routes to the canonical per-KA publish `POST
   * /api/knowledge-assets/:name/vm/publish` (the URL name selects the
   * assertion). Kept as a thin wrapper over `knowledgeAssetPublish` so
   * lifecycle callers (`dkg publisher publish-async`, `dkg index`,
   * `publishAssertion`) keep a narrow typed return.
   */
  async publishFromFinalizedAssertion(
    contextGraphId: string,
    assertionName: string,
    // The selector comes from the SHARED contract — a typed SDK caller holding only this
    // older wrapper must be able to pass the field the 409 tells it to retry with. The
    // finalized-option subset stays deliberately narrower than the standalone lanes'.
    options?: KnowledgeAssetPublishAuthorSelection & {
      clearAfter?: boolean;
      publishEpochs?: number;
      pricingPolicy?: PublicationPricingPolicy;
      publisherNodeIdentityIdOverride?: bigint;
    },
  ): Promise<FinalizedAssertionPublishResponse> {
    return this.knowledgeAssetPublish(contextGraphId, assertionName, options) as Promise<FinalizedAssertionPublishResponse>;

  }

  /**
   * High-level convenience: create -> write -> finalize -> promote ->
   * publish, all in two HTTP round-trips. The composite mirrors what
   * a typical OpenClaw/Hermes client does -- stage content, commit it,
   * push it on-chain. Use this unless you need fine-grained control
   * over the individual steps.
   */
  async publishAssertion(
    contextGraphId: string,
    name: string,
    quads: Array<{ subject: string; predicate: string; object: string; graph: string }>,
    options?: {
      subGraphName?: string;
      authorAgentAddress?: string;
      preSignedAuthorAttestation?: PreSignedAuthorAttestationPayload;
      schemeVersion?: number;
      clearAfter?: boolean;
      publishEpochs?: number;
      pricingPolicy?: PublicationPricingPolicy;
      publisherNodeIdentityIdOverride?: bigint;
    },
  ): Promise<FinalizedAssertionPublishResponse> {
    const created = await this.createAssertion(contextGraphId, name, {
      ...(options?.subGraphName ? { subGraphName: options.subGraphName } : {}),
      quads,
      finalize: true,
      alsoShareSwm: true,
      ...(options?.authorAgentAddress
        ? { authorAgentAddress: options.authorAgentAddress }
        : {}),
      ...(options?.preSignedAuthorAttestation
        ? { preSignedAuthorAttestation: options.preSignedAuthorAttestation }
        : {}),
      ...(options?.schemeVersion !== undefined
        ? { schemeVersion: options.schemeVersion }
        : {}),
    });
    const published = await this.publishFromFinalizedAssertion(
      contextGraphId,
      name,
      {
        ...(options?.subGraphName ? { subGraphName: options.subGraphName } : {}),
        ...(options?.clearAfter !== undefined
          ? { clearAfter: options.clearAfter }
          : {}),
        ...(options?.publishEpochs !== undefined
          ? { publishEpochs: options.publishEpochs }
          : {}),
        ...(options?.pricingPolicy !== undefined
          ? { pricingPolicy: options.pricingPolicy }
          : {}),
        ...(options?.publisherNodeIdentityIdOverride !== undefined
          ? { publisherNodeIdentityIdOverride: options.publisherNodeIdentityIdOverride }
          : {}),
      },
    );
    if (published.catalogObligationPending) return published;
    return {
      assertionUri: created.assertionUri,
      kaId: published.kaId,
      status: published.status,
      authorAddress: published.authorAddress,
      merkleRoot: published.merkleRoot,
      kas: published.kas,
      ...(published.txHash !== undefined ? { txHash: published.txHash } : {}),
      ...(published.blockNumber !== undefined
        ? { blockNumber: published.blockNumber }
        : {}),
    };
  }

  // --- Publishing Conviction Account (PCA) ----------------------------

  async createPca(request: {
    tokens: string;
    // OT-RFC-51: the node identityId this PCA's committed TRAC funds. Required
    // -- a PCA created with no node seeds publishing allocation to nobody.
    primaryNode: string;
  }): Promise<{
    accountId: string;
    txHash: string;
    blockNumber: number;
    committedTokens: string;
  }> {
    return this.post('/api/pca', request);
  }

  async deregisterPcaAgent(accountId: string, agent: string): Promise<{
    accountId: string;
    agent: string;
    deregistered: boolean;
    txHash: string;
    blockNumber: number;
  }> {
    return this.del(
      `/api/pca/${encodeURIComponent(accountId)}/agent/${encodeURIComponent(agent)}`,
    );
  }

  async settlePca(accountId: string): Promise<{
    accountId: string;
    settled: boolean;
    txHash: string;
    blockNumber: number;
  }> {
    return this.post(`/api/pca/${encodeURIComponent(accountId)}/settle`, {});
  }

  async addPcaFunds(accountId: string, tokens: string): Promise<{
    accountId: string;
    addedTokens: string;
    txHash: string;
    blockNumber: number;
  }> {
    return this.post(`/api/pca/${encodeURIComponent(accountId)}/funds`, { tokens });
  }

  // The client is the version-skew boundary: it posts, then PARSES + normalizes
  // the raw JSON (validated at runtime, not just cast) into a stable
  // `{ registered, advisory }` result — so callers render directly and a
  // malformed/incoherent wire shape fails loudly here rather than mis-rendering.
  async registerPcaAgent(accountId: string, agent: string): Promise<RegisterPcaAgentResult> {
    const raw = await this.post<unknown>(`/api/pca/${encodeURIComponent(accountId)}/agent`, { agent });
    return parseRegisterPcaAgentResult(raw);
  }

  async getPcaInfo(accountId: string, probeKey?: string): Promise<{
    accountId: string;
    owner: string;
    committedTRAC: string;
    committedTRACTrac: string;
    baseEpochAllowance: string;
    topUpBuffer: string;
    topUpBufferTrac: string;
    createdAtEpoch: number;
    expiresAtEpoch: number;
    createdAtTimestamp: number;
    expiresAtTimestamp: number;
    discountBps: number;
    agentCount: number;
    lastSettledWindow: number;
    fullySwept: boolean;
    // OT-RFC-51 node association (string uint72; '0' = unset).
    primaryNode?: string;
    probedKey?: { key: string; registered: boolean; adapterSupported?: boolean; error?: string };
  }> {
    const qs = probeKey ? `?key=${encodeURIComponent(probeKey)}` : '';
    return this.get(`/api/pca/${encodeURIComponent(accountId)}${qs}`);
  }

  /**
   * List the PCAs owned by this node's operational wallet, each annotated with
   * its OT-RFC-51 `primaryNode` association and whether it funds this node.
   */
  async listPcas(): Promise<{
    accounts: Array<{
      accountId: string;
      owner: string;
      committedTRAC: string;
      committedTRACTrac: string;
      baseEpochAllowance: string;
      topUpBuffer: string;
      topUpBufferTrac: string;
      createdAtEpoch: number;
      expiresAtEpoch: number;
      createdAtTimestamp: number;
      expiresAtTimestamp: number;
      discountBps: number;
      agentCount: number;
      lastSettledWindow: number;
      fullySwept: boolean;
      primaryNode?: string;
      fundsThisNode?: boolean;
    }>;
  }> {
    return this.get('/api/pca');
  }

  /** OT-RFC-51 owner-gated re-designation of the node a PCA funds. */
  async setPcaPrimaryNode(accountId: string, node: string): Promise<{
    accountId: string;
    primaryNode: string;
    txHash: string;
    blockNumber: number;
  }> {
    return this.post(`/api/pca/${encodeURIComponent(accountId)}/primary-node`, { node });
  }

  async marketplace<T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body: unknown = {}): Promise<T> {
    const route = `/api/marketplace${path}`;
    return { GET: () => this.get<T>(route), DELETE: () => this.del<T>(route), PUT: () => this.put<T>(route, body), POST: () => this.post<T>(route, body) }[method]();
  }

  // ─── Node operational wallets (Identity operational keys) ────────────

  /** List the node's local operational wallets (addresses only) + on-chain status. */
  async listOperationalWallets(): Promise<{
    identityId: string;
    hasProfile: boolean;
    adminKeyConfigured: boolean;
    canManage: boolean;
    wallets: Array<{
      address: string;
      isAdmin: boolean;
      isPrimary: boolean;
      registered: boolean | null;
    }>;
  }> {
    return this.get('/api/operational-wallets');
  }

  /** Authorize an address as an operational key on the node identity (admin-signed). */
  async addOperationalWallet(address: string): Promise<{
    address: string;
    added: boolean;
    txHash: string;
    blockNumber: number;
  }> {
    return this.post('/api/operational-wallets', { address });
  }

  /** De-authorize an operational key (admin-signed); refuses the primary wallet. */
  async removeOperationalWallet(address: string): Promise<{
    address: string;
    removed: boolean;
    txHash: string;
    blockNumber: number;
  }> {
    return this.del(`/api/operational-wallets/${encodeURIComponent(address)}`);
  }

  /** List a local agent's workspace encryption keys (public fields only). */
  async getAgentEncryptionKeys(address: string): Promise<{
    agentAddress: string;
    agentDid: string;
    keys: Array<{
      encryptionKeyId: string;
      encryptionKeyAlgorithm: string;
      publicEncryptionKey: string;
      encryptionKeyProof: string;
      createdAt: string;
      revokedAt: string | null;
      status: 'active' | 'revoked';
    }>;
  }> {
    return this.get(`/api/agent/${encodeURIComponent(address)}/encryption-keys`);
  }

  async publisherJobs(status?: string, contextGraphId?: string, page?: PublisherJobsPageOptions): Promise<PublisherJobsResult> {
    return this.get(publisherJobsPath(status, contextGraphId, page));
  }

  // GH#2270 — `retryState` is the daemon's DERIVED answer to "will this node retry this
  // job by itself?", served beside the untouched `job`. `job` and `payload` carry the
  // publisher's own exported types rather than `any`: these two routes serialize the queue's
  // persisted job and prepared-payload shapes verbatim, so a drift there should break the
  // build here instead of surfacing as an undefined field at runtime.
  async publisherJob(jobId: string): Promise<PublisherJobResponse> {
    return this.get(`/api/publisher/job?id=${encodeURIComponent(jobId)}`);
  }

  async publisherJobPayload(
    jobId: string,
  ): Promise<PublisherJobPayloadResponse> {
    return this.get(`/api/publisher/job-payload?id=${encodeURIComponent(jobId)}`);
  }

  // #1828 — durable-admission recovery: look a VM-publish job up by the lifecycle
  // facts the client retains (contextGraphId + name required). Read-only.
  async publisherJobByIntent(facts: {
    contextGraphId: string;
    name: string;
    subGraphName?: string;
    agentAddress?: string;
    intentKey?: string;
  }): Promise<{
    result: 'none' | 'active' | 'superseded' | 'conflict';
    job?: any;
    superseded?: any[];
    jobs?: any[];
    exactIntentMatch?: boolean;
  }> {
    const qs = new URLSearchParams({ contextGraphId: facts.contextGraphId, name: facts.name });
    if (facts.subGraphName !== undefined) qs.set('subGraphName', facts.subGraphName);
    if (facts.agentAddress !== undefined) qs.set('agentAddress', facts.agentAddress);
    if (facts.intentKey !== undefined) qs.set('intentKey', facts.intentKey);
    return this.get(`/api/publisher/job-by-intent?${qs.toString()}`);
  }

  // #1829 — read-only append-only journal. By jobId, or facts-pure by lifecycle
  // identity. txHashes are ATTEMPTED submissions — verify against chain, never treat
  // as sent.
  async publisherJournal(query: {
    jobId?: string;
    contextGraphId?: string;
    name?: string;
    subGraphName?: string;
    agentAddress?: string;
    intentKey?: string;
  }): Promise<JournalReadResult> {
    const qs = new URLSearchParams();
    if (query.jobId !== undefined) qs.set('jobId', query.jobId);
    if (query.contextGraphId !== undefined) qs.set('contextGraphId', query.contextGraphId);
    if (query.name !== undefined) qs.set('name', query.name);
    if (query.subGraphName !== undefined) qs.set('subGraphName', query.subGraphName);
    if (query.agentAddress !== undefined) qs.set('agentAddress', query.agentAddress);
    if (query.intentKey !== undefined) qs.set('intentKey', query.intentKey);
    return this.get(`/api/publisher/journal?${qs.toString()}`);
  }

  async publisherStats(): Promise<Record<string, number>> {
    return this.get('/api/publisher/stats');
  }

  async publisherCancel(jobId: string): Promise<{ cancelled: string }> {
    return this.post('/api/publisher/cancel', { jobId });
  }

  // GH#2270 — `retried` keeps its pre-#2270 meaning; the other two counts explain the
  // failed jobs the pass left alone (see AsyncLiftRetryOutcome).
  async publisherRetry(status: 'failed' = 'failed'): Promise<AsyncLiftRetryOutcome> {
    return this.post('/api/publisher/retry', { status });
  }

  async publisherRetryJob(jobId: string): Promise<AsyncLiftRetryOutcome> {
    if (!isSafeJobId(jobId)) throw new Error(SAFE_JOB_ID_ERROR);
    return this.post('/api/publisher/retry', { status: 'failed', jobId });
  }

  async publisherClear(status: 'failed' | 'finalized'): Promise<{ cleared: number; status: 'failed' | 'finalized' }> {
    return this.post('/api/publisher/clear', { status });
  }

  // #1837 — atomic by-exact-jobId TERMINAL clear (distinct from publisherCancel and the
  // status-scoped publisherClear). cleared / already_absent resolve normally (200);
  // rejected (nonterminal/pending_transaction/unknown → 409, malformed → 400) throws via the post() helper
  // carrying { outcome:'rejected', reason } in the response body.
  //
  // GH#2270 follow-up (🔴 3824098486) — `allowPendingTransaction` opts in to clearing a job whose
  // transaction may still land, which is the ONLY way to remove a held record that recovery has no
  // automatic exit for. It defaults to false, so an ordinary clear is unchanged, and the daemon
  // grants it only to a caller that owns the job.
  async publisherClearJob(
    jobId: string,
    options: { allowPendingTransaction?: boolean } = {},
  ): Promise<{ outcome: 'cleared' | 'already_absent'; jobId: string }> {
    return this.post('/api/publisher/clear-job', {
      jobId,
      ...(options.allowPendingTransaction === true ? { allowPendingTransaction: true } : {}),
    });
  }

  // ------------------------- EPCIS -------------------------------------

  async captureEpcis(request: {
    epcisDocument: unknown;
    contextGraphId?: string;
    subGraphName?: string;
    publishOptions?: {
      accessPolicy?: 'public' | 'ownerOnly' | 'allowList';
      allowedPeers?: string[];
    };
  }): Promise<{
    captureID: string;
    receivedAt: string;
    eventCount: number;
    status: 'accepted';
  }> {
    return this.post('/api/epcis/capture', request);
  }

  async getEpcisCapture(captureID: string): Promise<{
    captureID: string;
    state: 'accepted' | 'claimed' | 'validated' | 'broadcast' | 'included' | 'finalized' | 'failed';
    receivedAt: string;
    finalizedAt: string | null;
    error: string | null;
  }> {
    return this.get(`/api/epcis/capture/${encodeURIComponent(captureID)}`);
  }

  async queryEpcisEvents(params: {
    contextGraphId?: string;
    subGraphName?: string;
    finalized?: boolean;
    epc?: string;
    bizStep?: string;
    bizLocation?: string;
    from?: string;
    to?: string;
    eventID?: string;
    eventType?: string;
    action?: string;
    disposition?: string;
    readPoint?: string;
    parentID?: string;
    childEPC?: string;
    inputEPC?: string;
    outputEPC?: string;
    anyEPC?: string;
    configurationId?: string;
    shipmentId?: string;
    perPage?: number;
    nextPageToken?: string;
  } = {}): Promise<{
    body: unknown;
    nextPageUrl: string | null;
  }> {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue;
      search.set(key, String(value));
    }
    const qs = search.toString();
    return this.queryEpcisEventsByPath(`/api/epcis/events${qs ? `?${qs}` : ''}`);
  }

  async queryEpcisEventsByPath(path: string): Promise<{
    body: unknown;
    nextPageUrl: string | null;
  }> {
    return this.withDeadline('GET', path, {}, async (signal, remainingMs) => {
      const res = await this.fetchOk(path, { headers: this.authHeaders() }, REPEATS_ON_ANY_AUTHORITY_ANSWER, signal, remainingMs);
      const body = (await res.json()) as unknown;
      const linkHeader = res.headers.get('Link') ?? res.headers.get('link');
      const nextPageUrl = parseNextLink(linkHeader);
      return { body, nextPageUrl };
    });
  }

  /**
   * Run SPARQL via the daemon. `opts` covers the full /api/query surface --
   * memory-layer routing (`view`, `graphSuffix`, `verifiedGraph`,
   * `subGraphName`, `includeSharedMemory`, `includeContextGraphPartitions`,
   * `agentAddress`, `assertionName`), and P-13's `minTrust` (only meaningful
   * on `view: "verifiable-memory"`; ignored elsewhere). `contextGraphId` stays
   * in the 2nd positional slot for backwards compatibility.
   */
  async query(
    sparql: string,
    contextGraphId?: string,
    opts?: QueryOptions,
  ): Promise<{ result: QueryResult; semantics?: ViewQuerySemantics }> {
    return this.post('/api/query', {
      sparql,
      contextGraphId,
      graphSuffix: opts?.graphSuffix,
      includeSharedMemory: opts?.includeSharedMemory,
      includeContextGraphPartitions: opts?.includeContextGraphPartitions,
      includeSharedMemoryMeta: opts?.includeSharedMemoryMeta,
      view: opts?.view, semantics: opts?.semantics,
      agentAddress: opts?.agentAddress,
      assertionName: opts?.assertionName,
      subGraphName: opts?.subGraphName,
      verifiedGraph: opts?.verifiedGraph,
      minTrust: opts?.minTrust,
    }, { repeatOn: REPEATS_ON_ANY_AUTHORITY_ANSWER });
  }

  async readQueryCatalog(contextGraphId: string): Promise<QueryCatalogReadResponse> {
    return this.post('/api/profile/query-catalog/read', { contextGraphId }, { repeatOn: REPEATS_ON_ANY_AUTHORITY_ANSWER });
  }

  async queryRemote(peerId: string, request: {
    lookupType: string;
    contextGraphId?: string;
    ual?: string;
    entityUri?: string;
    rdfType?: string;
    sparql?: string;
    limit?: number;
    timeout?: number;
  }): Promise<{
    operationId: string;
    status: string;
    ntriples?: string;
    bindings?: string;
    entityUris?: string[];
    truncated: boolean;
    resultCount: number;
    gasConsumed?: number;
    error?: string;
  }> {
    return this.post('/api/query-remote', { peerId, ...request }, { repeatOn: REPEATS_ON_ANY_AUTHORITY_ANSWER });
  }

  async subscribeToContextGraph(contextGraphId: string, options?: {
    includeSharedMemory?: boolean;
    syncMode?: ContextGraphSyncMode;
    /** Reconcile even when persisted readiness already says this graph is complete. */
    forceCatchup?: boolean;
  }): Promise<{
    subscribed: string;
    syncMode: ContextGraphSyncMode;
    catchup?:
      | {
        connectedPeers: number;
        totalPeers?: number;
        selectedPeers?: number;
        syncCapablePeers: number;
        peersTried: number;
        peersResponded: number;
        peersSucceeded: number;
        /** Sync-capable peers skipped because an earlier wave already proved every requested plane. */
        peersNotAttempted?: number;
        deferredBackpressure: number;
        dataSynced: number;
        sharedMemorySynced: number;
        denied: boolean;
        deniedPeers: number;
        diagnostics?: {
          noProtocolPeers: number;
          durable: {
            fetchedMetaTriples: number;
            fetchedDataTriples: number;
            insertedMetaTriples: number;
            insertedDataTriples: number;
            bytesReceived: number;
            resumedPhases: number;
            timedOutPhases: number;
            completedPhases: number;
            checkpointAdvances: number;
            emptyResponses: number;
            metaOnlyResponses: number;
            verifiedPrivateOnlyResponses?: number;
            dataRejectedMissingMeta: number;
            rejectedKcs: number;
            failedPeers: number;
            failedPhases: number;
            deferredBackpressure: number;
          };
          sharedMemory: {
            fetchedMetaTriples: number;
            fetchedDataTriples: number;
            insertedMetaTriples: number;
            insertedDataTriples: number;
            bytesReceived: number;
            resumedPhases: number;
            timedOutPhases: number;
            completedPhases: number;
            checkpointAdvances: number;
            emptyResponses: number;
            droppedDataTriples: number;
            failedPeers: number;
            failedPhases: number;
            deferredBackpressure: number;
          };
        };
      }
      | {
        status: 'queued';
        includeWorkspace: boolean;
        jobId: string;
      };
    /** Present when the requested id is (or was) known only by its on-chain name hash. */
    identity?: CatchupContextGraphIdentity;
    /** Present when the request named an on-chain id (`32`, `#32`): what it resolved to. */
    onChainReference?: ContextGraphOnChainReferenceNote;
  }> {
    return this.post('/api/context-graph/subscribe', {
      contextGraphId,
      includeWorkspace: options?.includeSharedMemory,
      syncMode: options?.syncMode ?? 'always-on',
      forceCatchup: options?.forceCatchup,
    }, { repeatOn: REPEATS_ON_ANY_AUTHORITY_ANSWER });
  }

  /**
   * Reconcile one context graph against its on-chain registration watermark.
   * A current graph returns without starting VM-slice or peer catch-up work.
   */
  async reconcileContextGraph(contextGraphId: string): Promise<ContextGraphReconcileResult> {
    return this.post('/api/context-graph/reconcile', { contextGraphId });
  }

  /**
   * Fetch 1-10 exact RFC64 Knowledge Assets without scanning or replacing the
   * complete Context Graph. The optional peer list is tried in order.
   */
  async fetchContextGraphAssets(
    contextGraphId: string,
    uals: string[],
    options: { peerIds?: string[] } = {},
  ): Promise<ContextGraphAssetFetchResult> {
    return this.post('/api/context-graph/fetch-assets', {
      contextGraphId,
      uals,
      peerIds: options.peerIds,
    });
  }

  /** @deprecated Use subscribeToContextGraph */
  async subscribe(contextGraphId: string, options?: { includeWorkspace?: boolean }): Promise<{
    subscribed: string;
    syncMode: ContextGraphSyncMode;
    catchup?:
      | {
        connectedPeers: number;
        totalPeers?: number;
        selectedPeers?: number;
        syncCapablePeers: number;
        peersTried: number;
        peersResponded: number;
        peersSucceeded: number;
        /** Sync-capable peers skipped because an earlier wave already proved every requested plane. */
        peersNotAttempted?: number;
        deferredBackpressure: number;
        dataSynced: number;
        sharedMemorySynced: number;
        denied: boolean;
        deniedPeers: number;
        diagnostics?: {
          noProtocolPeers: number;
          durable: {
            fetchedMetaTriples: number;
            fetchedDataTriples: number;
            insertedMetaTriples: number;
            insertedDataTriples: number;
            bytesReceived: number;
            resumedPhases: number;
            timedOutPhases: number;
            completedPhases: number;
            checkpointAdvances: number;
            emptyResponses: number;
            metaOnlyResponses: number;
            verifiedPrivateOnlyResponses?: number;
            dataRejectedMissingMeta: number;
            rejectedKcs: number;
            failedPeers: number;
            failedPhases: number;
            deferredBackpressure: number;
          };
          sharedMemory: {
            fetchedMetaTriples: number;
            fetchedDataTriples: number;
            insertedMetaTriples: number;
            insertedDataTriples: number;
            bytesReceived: number;
            resumedPhases: number;
            timedOutPhases: number;
            completedPhases: number;
            checkpointAdvances: number;
            emptyResponses: number;
            droppedDataTriples: number;
            failedPeers: number;
            failedPhases: number;
            deferredBackpressure: number;
          };
        };
      }
      | {
        status: 'queued';
        includeWorkspace: boolean;
        jobId: string;
      };
  }> {
    return this.subscribeToContextGraph(contextGraphId, {
      includeSharedMemory: options?.includeWorkspace,
      syncMode: 'always-on',
    });
  }

  async catchupStatus(contextGraphId: string): Promise<CatchupStatusResponse> {
    const raw = await this.get<CatchupStatusWireResponse>(
      `/api/sync/catchup-status?contextGraphId=${encodeURIComponent(contextGraphId)}`,
    );
    const normalized: CatchupStatusResponse = {
      ...raw,
      /** Normalize the pre-alias workspace flag at the API boundary. */
      includeSharedMemory: raw.includeSharedMemory ?? raw.includeWorkspace,
      /** Normalize pre-field daemon responses at the API boundary. */
      jobStatus: raw.jobStatus ?? raw.status,
    };
    return normalized;
  }

  async connect(multiaddr: string): Promise<{ connected: boolean }> {
    return this.post('/api/connect', { multiaddr });
  }

  /**
   * V10 DHT-based dial: hand the daemon a peer id, and it resolves the
   * peer's current multiaddrs via libp2p Kademlia
   * (`peerRouting.findPeer`) before dialling. Used by invites that carry
   * only a peer id so they survive relay rotations.
   */
  async connectByPeerId(peerId: string): Promise<{ connected: boolean }> {
    return this.post('/api/connect', { peerId });
  }

  async createContextGraph(id: string, name: string, description?: string, options?: {
    private?: boolean;
    accessPolicy?: number;
    allowedAgents?: string[];
    participantAgents?: string[];
    /**
     * Atomic combined-flow flag. When `true`, the daemon registers the
     * CG on-chain in the same call after the local create step
     * succeeds. Required when `pcaAccountId` is supplied (a standalone
     * `createContextGraph` does NOT persist PCA ids -- Codex PR #502
     * round-3).
     */
    register?: boolean;
    /**
     * Publish policy override forwarded to `registerContextGraph` in
     * the combined-flow path. Only meaningful together with
     * `register: true`. The agent otherwise defaults
     * `publishPolicy = curated (0)` for curated/private CGs and
     * `publishPolicy = open (1)` for public CGs -- which makes the
     * valid `{ accessPolicy: 0 (public), publishPolicy: 0 (curated),
     * pcaAccountId }` combo unreachable unless the caller can pin
     * `publishPolicy` explicitly. Codex PR #502 round-10 (raised by
     * @branarakic).
     */
    publishPolicy?: number;
    /**
     * Publishing Conviction Account id for PCA-curated registration.
     * Only meaningful together with `register: true`. The daemon
     * rejects the create-only-with-pcaAccountId combo with a 400
     * (Codex PR #502 round-5). For a two-step flow, use
     * {@link registerContextGraph} instead.
     */
    pcaAccountId?: string | number | bigint;
    /** OT-RFC-76 (ContextGraphs >= 10.1.0): the curated graph's publisher list. Needs `register: true`. */
    publishers?: string[];
  }, allowedPeers?: string[]): Promise<{
    created: string;
    uri: string;
    /** Present only when caller passed `register: true`. */
    registered?: boolean;
    onChainId?: string;
    /** Present when `register: true` was requested but the register leg failed. */
    registerError?: string;
    hint?: string;
  }> {
    return this.post('/api/context-graph/create', {
      id,
      name,
      description,
      ...(allowedPeers?.length ? { allowedPeers } : {}),
      ...(options?.accessPolicy != null ? { accessPolicy: options.accessPolicy } : {}),
      ...(options?.allowedAgents?.length ? { allowedAgents: options.allowedAgents } : {}),
      ...(options?.participantAgents?.length ? { participantAgents: options.participantAgents } : {}),
      ...(options?.private ? { private: true } : {}),
      ...(options?.register === true ? { register: true } : {}),
      ...(options?.publishPolicy != null ? { publishPolicy: options.publishPolicy } : {}),
      ...(options?.pcaAccountId != null ? { pcaAccountId: options.pcaAccountId.toString() } : {}),
      ...(options?.publishers ? { publishers: options.publishers } : {}),
    });
  }

  async createSubGraph(contextGraphId: string, subGraphName: string): Promise<{
    created: string;
    contextGraphId: string;
  }> {
    return this.post('/api/sub-graph/create', { contextGraphId, subGraphName });
  }

  async registerContextGraph(id: string, opts?: {
    /** @deprecated V10 ContextGraphs registration ignores metadata reveal. */
    revealOnChain?: boolean;
    accessPolicy?: number;
    publishPolicy?: number;
    pcaAccountId?: string | number | bigint;
    publishers?: string[];
  }): Promise<{
    registered: string;
    onChainId: string;
    hint?: string;
  }> {
    return this.post('/api/context-graph/register', {
      id,
      ...(opts?.accessPolicy != null ? { accessPolicy: opts.accessPolicy } : {}),
      ...(opts?.publishPolicy != null ? { publishPolicy: opts.publishPolicy } : {}),
      ...(opts?.pcaAccountId != null ? { pcaAccountId: opts.pcaAccountId.toString() } : {}),
      ...(opts?.publishers ? { publishers: opts.publishers } : {}),
    });
  }

  /** @deprecated Use addAgent instead. */
  async inviteToContextGraph(contextGraphId: string, peerId: string): Promise<{
    invited: string;
    contextGraphId: string;
  }> {
    return this.post('/api/context-graph/invite', { contextGraphId, peerId });
  }

  async addAgent(contextGraphId: string, agentAddress: string): Promise<{
    ok: boolean;
    contextGraphId: string;
    agentAddress: string;
  }> {
    return this.post(`/api/context-graph/${encodeURIComponent(contextGraphId)}/add-participant`, { agentAddress });
  }

  async removeAgent(contextGraphId: string, agentAddress: string): Promise<{
    ok: boolean;
    contextGraphId: string;
    agentAddress: string;
  }> {
    return this.post(`/api/context-graph/${encodeURIComponent(contextGraphId)}/remove-participant`, { agentAddress });
  }

  async listAgents(contextGraphId: string): Promise<{
    contextGraphId: string;
    allowedAgents: string[];
  }> {
    return this.get(`/api/context-graph/${encodeURIComponent(contextGraphId)}/participants`);
  }

  /**
   * Sign-only join request. Returns the `SignedAgentDelegation` that
   * the local agent produced; does NOT forward over P2P. To deliver it
   * to the curator, follow up with `requestJoin(...)` and the
   * `curatorPeerId` from the V10 invite. PR #448 split sign vs forward
   * to fix a duplicate-forward bug -- see daemon route comment.
   *
   * The `delegation` shape mirrors `SignedAgentDelegation` from
   * `@dkg/agent`: `version` is part of the digest grammar (see
   * `computeDelegationDigest`), not the on-the-wire payload, so it is
   * intentionally absent here. Verifiers re-derive the digest from the
   * fields below.
   */
  async signJoinRequest(contextGraphId: string): Promise<{
    ok: boolean;
    contextGraphId: string;
    delegation: {
      agentAddress: string;
      scope: string;
      issuedAtMs: number;
      expiresAtMs: number;
      delegateePeerId?: string;
      delegateeOpKey?: string;
      signature: string;
    };
    agentAddress: string;
  }> {
    return this.post(`/api/context-graph/${encodeURIComponent(contextGraphId)}/sign-join`, {});
  }

  /**
   * Forward a previously-signed join delegation to the curator over P2P (the daemon dials
   * `curatorPeerId` directly). Returns the delivery count so callers can detect "no curator
   * reachable"; `reRequest` sends a request even while an approval's member list is pending.
   */
  async requestJoin(
    contextGraphId: string,
    delegation: unknown,
    curatorPeerId: string,
    agentName?: string,
    options: { reRequest?: boolean } = {},
  ): Promise<ContextGraphJoinResult> {
    return this.post(
      `/api/context-graph/${encodeURIComponent(contextGraphId)}/request-join`,
      { delegation, curatorPeerId, ...(agentName ? { agentName } : {}), ...(options.reRequest ? { reRequest: true } : {}) },
    );
  }

  async approveJoin(contextGraphId: string, agentAddress: string): Promise<{
    ok: boolean;
    status: string;
    agentAddress: string;
  }> {
    return this.post(`/api/context-graph/${encodeURIComponent(contextGraphId)}/approve-join`, { agentAddress });
  }

  async rejectJoin(contextGraphId: string, agentAddress: string): Promise<{
    ok: boolean;
    status: string;
    agentAddress: string;
  }> {
    return this.post(`/api/context-graph/${encodeURIComponent(contextGraphId)}/reject-join`, { agentAddress });
  }

  async listJoinRequests(contextGraphId: string): Promise<{
    contextGraphId: string;
    requests: Array<{
      agentAddress: string;
      status: string;
      timestamp?: string;
      agentName?: string;
    }>;
  }> {
    return this.get(`/api/context-graph/${encodeURIComponent(contextGraphId)}/join-requests`);
  }

  async getContextGraphJoinPolicy(contextGraphId: string): Promise<ContextGraphJoinPolicyResponse> {
    return this.get(`/api/context-graph/${encodeURIComponent(contextGraphId)}/join-policy`);
  }

  async setContextGraphJoinPolicy(
    contextGraphId: string,
    update: ContextGraphJoinPolicyUpdate,
  ): Promise<ContextGraphJoinPolicyResponse> {
    return this.put(`/api/context-graph/${encodeURIComponent(contextGraphId)}/join-policy`, update);
  }

  async getAgentIdentity(): Promise<{
    agentAddress: string;
    agentDid: string;
    name: string;
    peerId: string;
  }> {
    return this.get('/api/agent/identity');
  }

  async listContextGraphs(): Promise<{
    contextGraphs: Array<{
      id: string;
      uri: string;
      name: string;
      description?: string;
      creator?: string;
      createdAt?: string;
      isSystem: boolean;
      subscribed?: boolean;
      synced?: boolean;
      curator?: string;
      accessPolicy?: string;
      callerInvolved?: boolean;
      onChainId?: string;
      /** `false` when the node knows the graph only by its on-chain name hash. */
      nameKnown?: boolean;
      /** Chain-public ContextGraphStorage facts (additive; absent on older daemons). */
      onChain?: ContextGraphListOnChainView;
    }>;
  }> {
    return this.get('/api/context-graph/list');
  }

  async contextGraphExists(id: string): Promise<{ id: string; exists: boolean }> {
    return this.get(`/api/context-graph/exists?id=${encodeURIComponent(id)}`);
  }

  async verify(request: {
    contextGraphId: string;
    verifiableMemoryId: string;
    batchId: string;
    timeoutMs?: number;
    requiredSignatures?: number;
  }): Promise<{
    txHash?: string;
    blockNumber?: number;
    verifiableMemoryId: string;
    signers: string[];
    status?: 'verified' | 'partial' | 'no_quorum';
    trustLevel?: number;
  }> {
    const collectionMs = request.timeoutMs ?? VERIFY_DEFAULT_COLLECTION_TIMEOUT_MS;
    return this.post('/api/verify', request, {
      timeoutMs: Math.max(
        this.deadlines.longTimeoutMs,
        collectionMs + REQUEST_CARRIED_TIMEOUT_MARGIN_MS,
      ),
    });
  }

  async endorse(request: {
    contextGraphId: string;
    ual: string;
    /**
     * Optional. If supplied it MUST match the address resolved from
     * the bearer token; the daemon rejects any mismatch with 403.
     * Prefer omitting and relying on the token -- see A-12 review on
     * /api/endorse for the provenance-forgery rationale.
     */
    agentAddress?: string;
  }): Promise<{ endorsed: boolean; endorserAddress: string }> {
    return this.post('/api/endorse', request);
  }

  async importAssertionFile(name: string, request: {
    filePath: string;
    contextGraphId: string;
    contentType?: string;
    ontologyRef?: string;
    subGraphName?: string;
  }): Promise<{
    assertionUri: string;
    fileHash: string;
    detectedContentType?: string;
    extraction?: {
      status: string;
      tripleCount?: number;
      pipelineUsed?: string;
      mdIntermediateHash?: string;
      error?: string;
    };
  }> {
    const fileBytes = await readFile(request.filePath);
    const form = new FormData();
    const contentType = request.contentType ?? inferUploadContentType(request.filePath);
    const file = contentType
      ? new Blob([fileBytes], { type: contentType })
      : new Blob([fileBytes]);

    form.append('file', file, basename(request.filePath));
    form.append('contextGraphId', request.contextGraphId);
    if (request.contentType) form.append('contentType', request.contentType);
    if (request.ontologyRef) form.append('ontologyRef', request.ontologyRef);
    if (request.subGraphName) form.append('subGraphName', request.subGraphName);

    return this.postForm(
      `/api/knowledge-assets/${encodeURIComponent(name)}/wm/import-file`,
      form,
      knowledgeAssetMutationDeadline(name, request.contextGraphId, request.subGraphName),
    );
  }

  async assertionExtractionStatus(name: string, contextGraphId: string, subGraphName?: string): Promise<{
    assertionUri?: string;
    fileHash?: string;
    status?: string;
    tripleCount?: number;
    pipelineUsed?: string;
    mdIntermediateHash?: string;
    error?: string;
  }> {
    const params = new URLSearchParams({ contextGraphId });
    if (subGraphName) params.set('subGraphName', subGraphName);
    return this.get(
      `/api/knowledge-assets/${encodeURIComponent(name)}/wm/extraction-status?${params.toString()}`,
    );
  }

  async promoteAssertion(name: string, request: {
    contextGraphId: string;
    entities?: 'all' | string[];
    subGraphName?: string;
  }): Promise<{
    promoted?: boolean;
    swmShared?: boolean;
    promotedCount?: number;
    contextGraphId?: string;
    count?: number;
    sharedMemoryGraph?: string;
    rootEntities?: string[];
  }> {
    return this.post(
      `/api/knowledge-assets/${encodeURIComponent(name)}/swm/share`,
      request,
      knowledgeAssetMutationDeadline(name, request.contextGraphId, request.subGraphName),
    );
  }

  async queryAssertion(name: string, request: {
    contextGraphId: string;
    subGraphName?: string;
  }): Promise<{
    quads: Array<{ subject: string; predicate: string; object: string; graph: string }>;
    count: number;
  }> {
    const params = new URLSearchParams({ contextGraphId: request.contextGraphId });
    if (request.subGraphName) params.set('subGraphName', request.subGraphName);
    return this.get(`/api/knowledge-assets/${encodeURIComponent(name)}/wm/quads?${params.toString()}`);
  }

  async publishCclPolicy(request: {
    contextGraphId: string;
    name: string;
    version: string;
    content: string;
    description?: string;
    contextType?: string;
    language?: string;
    format?: string;
  }): Promise<{ policyUri: string; hash: string; status: 'proposed' }> {
    return this.post('/api/ccl/policy/publish', request);
  }

  async approveCclPolicy(request: {
    contextGraphId: string;
    policyUri: string;
    contextType?: string;
  }): Promise<{ policyUri: string; bindingUri: string; contextType?: string; approvedAt: string }> {
    return this.post('/api/ccl/policy/approve', request);
  }

  async revokeCclPolicy(request: {
    contextGraphId: string;
    policyUri: string;
    contextType?: string;
  }): Promise<{ policyUri: string; bindingUri: string; contextType?: string; revokedAt: string; status: 'revoked' }> {
    return this.post('/api/ccl/policy/revoke', request);
  }

  async listCclPolicies(opts: {
    contextGraphId?: string;
    name?: string;
    contextType?: string;
    status?: string;
    includeBody?: boolean;
  } = {}): Promise<{ policies: any[] }> {
    const params = new URLSearchParams();
    if (opts.contextGraphId) params.set('contextGraphId', opts.contextGraphId);
    if (opts.name) params.set('name', opts.name);
    if (opts.contextType) params.set('contextType', opts.contextType);
    if (opts.status) params.set('status', opts.status);
    if (opts.includeBody) params.set('includeBody', 'true');
    const qs = params.toString();
    return this.get(`/api/ccl/policy/list${qs ? `?${qs}` : ''}`);
  }

  async resolveCclPolicy(opts: {
    contextGraphId: string;
    name: string;
    contextType?: string;
    includeBody?: boolean;
  }): Promise<{ policy: any | null }> {
    const params = new URLSearchParams({ contextGraphId: opts.contextGraphId, name: opts.name });
    if (opts.contextType) params.set('contextType', opts.contextType);
    if (opts.includeBody) params.set('includeBody', 'true');
    return this.get(`/api/ccl/policy/resolve?${params.toString()}`);
  }

  async evaluateCclPolicy(request: {
    contextGraphId: string;
    name: string;
    facts?: Array<[string, ...unknown[]]>;
    contextType?: string;
    view?: string;
    snapshotId?: string;
    scopeUal?: string;
    publishResult?: boolean;
  }): Promise<{
    policy: any;
    context: any;
    factSetHash: string;
    factQueryHash: string;
    factResolverVersion: string;
    factResolutionMode: 'manual' | 'snapshot-resolved';
    result: any;
  }> {
    return this.post('/api/ccl/eval', request);
  }

  async listCclEvaluations(opts: {
    contextGraphId: string;
    policyUri?: string;
    snapshotId?: string;
    view?: string;
    contextType?: string;
    resultKind?: 'derived' | 'decision';
    resultName?: string;
  }): Promise<{ evaluations: any[] }> {
    const params = new URLSearchParams({ contextGraphId: opts.contextGraphId });
    if (opts.policyUri) params.set('policyUri', opts.policyUri);
    if (opts.snapshotId) params.set('snapshotId', opts.snapshotId);
    if (opts.view) params.set('view', opts.view);
    if (opts.contextType) params.set('contextType', opts.contextType);
    if (opts.resultKind) params.set('resultKind', opts.resultKind);
    if (opts.resultName) params.set('resultName', opts.resultName);
    return this.get(`/api/ccl/results?${params.toString()}`);
  }

  /**
   * Node-admin token only. The node records a CPU profile of its main thread
   * for `seconds` (its default when absent; clamped to 1-60 s), writes it on
   * its own host and answers with the file's path.
   */
  async recordCpuProfile(seconds?: number): Promise<CpuProfileResult> {
    return this.post(CPU_PROFILE_PATH, seconds === undefined ? {} : { seconds },
      { timeoutMs: cpuProfileRequestTimeoutMs(seconds) });
  }

  /**
   * Node-admin token only: the node's read graphs (`dkg store read-graphs`).
   * `status` lists them; `check`, `rebuild` and `drop` act on them.
   */
  async readGraphs<T>(action: ReadGraphsAction, request: ReadGraphsRequest = {}): Promise<T> {
    if (action === 'status') return this.get<T>(readGraphsStatusPath(request));
    const timeoutMs = READ_GRAPHS_REQUEST_TIMEOUT_MS;
    return this.post<T>(`${READ_GRAPHS_PATH}/${action}`, request, { timeoutMs, dispatcher: longRequestDispatcher(timeoutMs) });
  }

  async shutdown(): Promise<void> {
    try {
      await this.post('/api/shutdown', {});
    } catch (error) {
      // The daemon may exit after accepting the request but before its response
      // reaches this process. Definite HTTP and pre-request failures must remain
      // visible so callers do not enter the full shutdown wait on a rejected stop.
      if (!shutdownResponseMayHaveBeenInterrupted(error)) throw error;
    }
  }

  private authHeaders(): Record<string, string> {
    return this.token ? { Authorization: `Bearer ${this.token}` } : {};
  }

  private async get<T>(path: string, opts: { auth?: boolean } = {}): Promise<T> { return this.send<T>(path, { headers: opts.auth === false ? {} : this.authHeaders() }); }

  readonly entities = createEntityClient((path, body, deadline) => this.post(path, body, deadline));
  readonly viewSemantics = createViewSemanticsClient(<T>(path: string) => this.get<T>(path));
  readonly publishers = createContextGraphPublishersClient(<T>(path: string) => this.get<T>(path), (path, body) => this.post(path, body));

  private async post<T>(path: string, body: unknown, deadline: RequestDeadline = {}): Promise<T> {
    return this.send<T>(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.authHeaders() },
      body: JSON.stringify(body),
    }, deadline);
  }

  private async put<T>(path: string, body: unknown): Promise<T> {
    return this.send<T>(path, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...this.authHeaders() },
      body: JSON.stringify(body),
    });
  }

  private async del<T>(path: string): Promise<T> {
    return this.send<T>(path, { method: 'DELETE', headers: this.authHeaders() });
  }

  private async postForm<T>(path: string, body: FormData, deadline: RequestDeadline = {}): Promise<T> {
    return this.send<T>(path, { method: 'POST', headers: this.authHeaders(), body }, deadline);
  }

  private async send<T>(path: string, init: RequestInit, deadline: RequestDeadline = {}): Promise<T> {
    const method = init.method ?? 'GET';
    const repeatOn = deadline.repeatOn ?? (method === 'GET' ? REPEATS_ON_ANY_AUTHORITY_ANSWER : []);
    return this.withDeadline(method, path, deadline, async (signal, remainingMs) => {
      const res = await this.fetchOk(path, { ...init, ...(deadline.dispatcher ? { dispatcher: deadline.dispatcher } : {}) }, repeatOn, signal, remainingMs);
      return (await res.json()) as T;
    });
  }

  /** The request's first answer that is not an error, repeating an answer in `repeatOn` within its bound. */
  private async fetchOk(
    path: string,
    init: RequestInit,
    repeatOn: readonly string[],
    signal: AbortSignal,
    remainingMs: () => number,
  ): Promise<Response> {
    for (let retry = 0; ; retry += 1) {
      const res = await fetch(`${this.baseUrl}${path}`, { ...init, signal });
      if (res.ok) return res;
      const data = await res.json().catch(() => ({ error: res.statusText }));
      const waitMs = authorityRetryWaitMs(res, data, retry, repeatOn, remainingMs());
      if (waitMs === null) throw ApiClient.httpError(res.status, ApiClient.errorMessageFromBody(data, res.statusText), data);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  /**
   * Run one daemon round-trip under its deadline: the shared daemon policy's
   * deadline for the method and path, unless the route overrides it. The
   * deadline also covers reading the body. A long Knowledge Asset mutation
   * that times out throws {@link DaemonOutcomeUnknownError}; other timeouts
   * keep fetch's TimeoutError.
   */
  private async withDeadline<T>(
    method: string,
    path: string,
    deadline: RequestDeadline,
    run: (signal: AbortSignal, remainingMs: () => number) => Promise<T>,
  ): Promise<T> {
    const timeoutMs = deadline.timeoutMs ?? this.deadlines.timeoutMsFor({ method, path });
    const signal = AbortSignal.timeout(timeoutMs);
    const expiresAt = Date.now() + timeoutMs;
    try {
      return await run(signal, () => expiresAt - Date.now());
    } catch (err) {
      if (deadline.outcomeUnknownHint !== undefined && isUnansweredRequest(err, signal)) {
        throw new DaemonOutcomeUnknownError(method, path, timeoutMs, deadline.outcomeUnknownHint);
      }
      throw err;
    }
  }

  /** Create an Error with an `httpStatus` property so callers can distinguish
   *  application-level responses from connection failures. */
  static httpError(status: number, message?: string, responseBody?: unknown): Error & { httpStatus: number; responseBody?: unknown } {
    const err = new Error(message ?? `HTTP ${status}`) as Error & { httpStatus: number; responseBody?: unknown };
    err.httpStatus = status;
    if (responseBody !== undefined) err.responseBody = responseBody;
    return err;
  }

  private static errorMessageFromBody(body: unknown, fallback?: string): string | undefined {
    if (!body || typeof body !== 'object') return fallback;
    const record = body as Record<string, unknown>;
    const extraction = record.extraction;
    if (extraction && typeof extraction === 'object') {
      const extractionError = (extraction as Record<string, unknown>).error;
      if (typeof extractionError === 'string' && extractionError.length > 0) {
        return extractionError;
      }
    }
    if (typeof record.error === 'string' && record.error.length > 0) {
      return record.error;
    }
    return fallback;
  }
}

function parseNextLink(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  const segments = linkHeader.split(',');
  for (const segment of segments) {
    const match = segment.match(/<([^>]+)>\s*;\s*rel\s*=\s*"?next"?/i);
    if (!match) continue;
    const target = match[1];
    if (!target) continue;
    if (target.startsWith('http://') || target.startsWith('https://')) {
      try {
        const url = new URL(target);
        return `${url.pathname}${url.search}`;
      } catch {
        return null;
      }
    }
    return target;
  }
  return null;
}

// NOTE: mirrored in `packages/adapter-openclaw/src/DkgNodePlugin.ts`
// (`UPLOAD_CONTENT_TYPES` there). `adapter-openclaw` can't import this
// directly (circular workspace dep), so update both tables together when
// adding a new format until a shared upload module lives in `dkg-core`.
const UPLOAD_CONTENT_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xml': 'application/xml',
  '.epub': 'application/epub+zip',
};

function inferUploadContentType(filePath: string): string | undefined {
  const lower = filePath.toLowerCase();
  for (const [ext, ct] of Object.entries(UPLOAD_CONTENT_TYPES)) {
    if (lower.endsWith(ext)) return ct;
  }
  return undefined;
}
