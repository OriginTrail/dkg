import { createPublisherStartupLifecycle } from '../publisher-startup-lifecycle.js';
import { migrateLegacyContextGraphReadiness } from '../context-graph-readiness-migration.js';
import { getBoundListenMultiaddrs } from './bound-listen-addresses.js';
import { PublicCheckpointStartup } from './public-checkpoint-startup.js';
import { apiBindRefusal } from './api-bind-guard.js';
import { checkDaemonCheckpointEligibility, bindCheckpointNetwork } from './public-checkpoint-config.js';
import { buildCoreChainCacheConfig } from './core-chain-cache-config.js';
// daemon/lifecycle.ts
//
// Owns daemon boot, agent configuration, HTTP serving and shutdown.
//
// The router (`handleRequest`) is in `./handle-request.ts` and
// imported here purely so `createServer` can wire it up.

import { resolveDaemonPromoteQueueConfig } from './promote-queue-config.js';
import { createServer, type IncomingMessage } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import {
  buildContextGraphDeclarationsSparql,
  contextGraphIdsFromDeclarationBindings,
  contextGraphIdsFromLocalRootMetaGraphs,
  contextGraphIdsFromMetricSubscriptionCandidates,
  countContextGraphsFromGraphUris,
  createStoreCountMetrics,
  shadowContextGraphIdsFromMetricSubscriptionCandidates,
} from "./metrics-queries.js";
import { createMetricsPresence } from "./metrics-presence.js";
import {
  chmod,
  copyFile,
  mkdir,
  rename,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import { execSync, exec, execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, dirname, resolve } from 'node:path';
import { existsSync, readdirSync, readFileSync, openSync, closeSync, writeFileSync as fsWriteFileSync, unlinkSync } from 'node:fs';
// Namespace import: our Phase-8 install-context builder (~line 290) calls
// `osModule.homedir()`, and the later agent-identity probe (~line 6851)
// uses `osModule.hostname()` + `osModule.userInfo()`. v10-rc's new
// OpenClaw config helper (~line 2535) uses a bare `homedir()` — aliased
// below so both sites coexist without a duplicate-module import.
import * as osModule from 'node:os';
import type { NetworkInterfaceInfo } from 'node:os';
import { formatAuthorityIndexStartupLine } from './authority-index-startup-line.js';
import { resolveDaemonEvmSigning, type DaemonEvmSigning } from './evm-signing.js';
import { checkCoreRelayPrereqs } from './core-prereq-check.js';
import {
  describeDaemonLogRotation,
  rotateDaemonLogIfNeeded,
  startDaemonLogRotationChecks,
} from './log-rotation.js';
import { startResourceUsageLog } from './resource-usage-log.js';
import { startSyncProgressLog } from './sync-progress-log.js';
import { readAsyncQueueDepth, startAsyncAdmissionUsageLog } from './async-admission-usage-log.js';
import { resolveUpdateTelemetryVersionStatus } from './update-telemetry-status.js';
const { homedir } = osModule;
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { ethers } from 'ethers';

// Lazy resolver used by the manifest-install flow: find the
// @origintrail-official/dkg-mcp package via Node's own resolution
// algorithm, so the daemon can write workspace-level configs that
// point at a valid MCP server install regardless of whether it's
// running from a monorepo checkout, an npm-global `dkg`, or a
// `pnpm dlx` tarball.
const daemonRequire = createRequire(import.meta.url);

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
import {
  buildEvmDeploymentId,
  MockChainAdapter,
  snapshotProcessRpcUsage,
} from '@origintrail-official/dkg-chain';
import {
  DKGAgent,
  describeContextGraphOnChainIdResolution,
  refusesPrivateContextGraphByOnChainId,
  KaNumberAllocator,
  planAuthorityIndexBootstrap,
  resolveAuthorityIndexConfig,
  resolveSyncAgentsMeta,
  type ContextGraphOnChainIdResolution,
  type DKGAgentConfig,
} from '@origintrail-official/dkg-agent';
import { configureStoreControlPath, isExternalBackend, logStoreControlPathGeometry } from '@origintrail-official/dkg-storage';
import { daemonRelayEnabled, relayStatsForNode } from './relay-service.js';
import { BackpressureMonitor, computeNetworkId, createOperationContext, createLogRedactor, DKGEvent, Logger, GET_VIEWS, TrustLevel, validateSubGraphName, validateAssertionName, validateContextGraphId, isSafeIri, assertSafeIri, sparqlIri, contextGraphSharedMemoryUri, contextGraphAssertionUri, contextGraphMetaUri, pickNetworkTunables, isKaPublishLifecycleDebugLoggingEnabled, setKaPublishLifecycleDebugLoggingEnabled, SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';
import {
  DEFAULT_REQUIRED_ACKS,
  findReservedSubjectPrefix,
  isSkolemizedUri,
  selectACKCandidatePeers,
  type AsyncKnowledgeAssetVmPublishExecutionInput,
  type AsyncKnowledgeAssetVmPublishRecoveryInput,
  type AsyncLiftPublisherConfig,
} from '@origintrail-official/dkg-publisher';
import {
  DashboardDB,
  MetricsCollector,
  OperationTracker,
  handleNodeUIRequest,
  ChatMemoryManager,
  LogPushWorker,
  OtlpLogWorker,
  initTelemetry,
  shutdownTelemetry,
  flushTelemetry,
  LlmClient,
  type MetricsSource,
} from "@origintrail-official/dkg-node-ui";
import {
  loadConfig,
  assertAuthorityIndexConfigPlacement,
  saveConfig,
  loadNetworkConfig,
  loadResolvedNetworkConfig,
  resolveChainConfig,
  resolveOtherNetworkRelays,
  resolveNetworkPeerIsolationEnabled,
  dkgDir,
  writeApiPort,
  removeApiPort,
  logPath,
  ensureDkgDir,
  TELEMETRY_ENDPOINTS,
  type DkgConfig,
  type NetworkConfig,
  type AutoUpdateConfig,
  type LocalAgentIntegrationCapabilities,
  type LocalAgentIntegrationConfig,
  type LocalAgentIntegrationManifest,
  type LocalAgentIntegrationRuntime,
  type LocalAgentIntegrationStatus,
  type LocalAgentIntegrationTransport,
  resolveContextGraphs,
  resolveContextGraphSubscriptionRehydrationEnabled,
  approvalPolicyMigrationWarning,
  resolveNetworkDefaultContextGraphs,
  isPublisherRuntimeEnabled,
  resolvePublisherRetryTuning,
  resolveRfc64CatalogActivations,
  resolveRfc64PublicCatalogActivationChainIdentityV1,
  resolveSharedMemoryTtlMs,
  resolveStorageAckTiming,
  repoDir,
  releasesDir,
  activeSlot,
  inactiveSlot,
  swapSlot,
  gitCommandEnv,
  gitCommandArgs,
  isStandaloneInstall,
  slotEntryPoint,
  CLI_NPM_PACKAGE,
  exitOnStoreConfigErrors,
  validateNetworkConfigReadiness,
} from '../config.js';
import { createDaemonRpcRuntime } from './rpc-runtime.js';
import {
  resolveOtlpLogEndpoint,
  type ActiveLogExporterMode,
} from '../telemetry-config.js';
import {
  formatMetricsCollectorStartupLog,
  resolveMetricsCollectorConfig,
} from '../metrics-collector-config.js';
import { startDaemonSemanticRuntime } from '../semantic-runtime.js';
import {
  registerSemanticRuntimeInboxSkill,
  SEMANTIC_RUNTIME_INBOX_SKILL_IRI,
} from '../semantic-runtime-inbox.js';
import { assertNodeRuntimeSupported } from '../node-runtime-preflight.js';
import { refuseBrotliOnDaemonFetch } from './outbound-brotli-refusal.js';
import { startDashboardLogVolumePruner } from './dashboard-log-volume-pruner.js';
import { startDashboardRetentionPruner } from './dashboard-retention-pruner.js';
import {
  exitAfterFatalLogDrain,
  startDaemonLogController,
  type DaemonLogExporterStartResult,
  startupFailureCleanup,
} from './log-lifecycle.js';
import { startDaemonLogFileWriter } from './daemon-log-file-writer.js';
import {
  CHAIN_DISCOVERY_SCAN_INTERVAL_MS,
  CHAIN_DISCOVERY_SCAN_PAGE_BUDGET,
  createChainDiscoveryScanRunner,
} from './chain-discovery-scan.js';
// The scan policy lived here until GH#2323; the implementation moved to its
// own module, but the public import path stays valid for existing consumers.
export {
  CHAIN_DISCOVERY_SCAN_INTERVAL_MS,
  CHAIN_DISCOVERY_SCAN_PAGE_BUDGET,
  CHAIN_FULL_SCAN_EVERY,
  CHAIN_REPAIR_AUDIT_EVERY_TICKS,
  chainDiscoveryScanOptions,
  createChainDiscoveryScanRunner,
} from './chain-discovery-scan.js';
import { createDaemonLocalLlmService } from './local-llm-service.js';
import { buyerGrantsFile } from '@origintrail-official/dkg-marketplace';
import { startMarketplace } from './marketplace-buyer.js';
import { appendBoundedDaemonLogDiagnostic } from './daemon-log-diagnostics.js';
import {
  createTelemetrySettings,
  createTelemetryRuntime,
} from './telemetry-runtime.js';
import { createDaemonTelemetryLifecycle } from './telemetry-lifecycle.js';
import { createDaemonRpcTelemetrySource, startRpcUsageTelemetry } from './rpc-usage-log.js';
import { handleRpcUsageSnapshotRequest } from './rpc-usage-snapshot-route.js';
import { handleSharedMemoryTtlSettingsRequest } from './shared-memory-ttl-route.js';
import { nodeUiTokenForRequest } from './node-ui-access.js';
import { SqliteSnapshotPageIndexStore } from './snapshot-page-index-store.js';
import { createProtocolStores } from './protocol-persistence.js';
import { createContextGraphJoinPolicyStore } from './join-policy-store.js';

import { createAdmissionRecoveryCapabilityProbe, createInitialPublisherState, createPublicSnapshotStore, createPublisherControlFromStore, startPublisherRuntimeWithOutcome } from '../publisher-runner.js';
import { backfillVmPublishIntentIndexOnBoot } from './vm-publish-intent-backfill.js';
import { createCatchupRunner, type CatchupJobResult, type CatchupRunner } from '../catchup-runner.js';
import {
  reconcileConfiguredContextGraphMetadata,
  registerProjectSyncedReadinessPersistence,
  writeContextGraphReadiness,
  type ContextGraphReadinessStore,
} from '../context-graph-readiness.js';
import { registerJoinMetadataEmptyVmSettlement } from '../context-graph-empty-vm-readiness.js';
import { startBackgroundContextGraphCatchups } from './context-graph-background-catchups.js';
import { recoverApprovedMemberReadinessAtStartup } from '../context-graph-empty-vm-startup.js';
import { endContextGraphWriteReadinessWaits } from './context-graph-write-readiness.js';
import { daemonCpuProfiles } from './cpu-profile.js';
import { daemonReadGraphRequests } from './routes/read-graphs.js';
import { observeShareConnections } from './share-connection-timing.js';
import { beginAsyncAdmissionTrace } from './async-admission-trace.js';
import { authenticateHttpRequest, canAdministerNode, loadTokens } from '../auth.js';
import { isKnownAgentKeySigner, normalizeOperatorAgentAddresses } from '../agent-http-auth.js';
import { answerRequestOriginRules } from './request-origin-guard.js';
import { SqliteAgentHttpNonceStore } from '../agent-http-nonce-store.js';
import { ExtractionPipelineRegistry } from '@origintrail-official/dkg-core';
import { MarkItDownConverter, isMarkItDownAvailable, extractFromMarkdown, extractWithLlm } from '../extraction/index.js';
import {
  expectedBundledMarkItDownBuildMetadata,
  readCliPackageVersion,
  type BundledMarkItDownMetadata,
} from "../extraction/markitdown-bundle-metadata.js";
import {
  checksumPathFor as markItDownChecksumPath,
  hasVerifiedBundledBinary as hasVerifiedBundledMarkItDownBinary,
  metadataPathFor as markItDownMetadataPath,
} from '../../scripts/markitdown-bundle-validation.mjs';
import { type ExtractionStatusRecord, getExtractionStatusRecord, setExtractionStatusRecord } from '../extraction-status.js';
import { FileStore } from '../file-store.js';
import { peerTextLine } from '../peer-text.js';
import { createEntitySearch } from '../entity-search/runtime.js';
import { VectorStore, OpenAIEmbeddingProvider, type EmbeddingProvider } from '../vector-store.js';
import { parseBoundary, parseMultipart, MultipartParseError } from '../http/multipart.js';
// Phase 8 — project-manifest publish + install (UI-driven onboarding flow).
// Daemon constructs a self-pointing DkgClient (localhost:listenPort) and
// reuses the same publish/fetch/plan/write helpers the CLI uses, so wire
// format stays identical between curator/joiner/CLI paths.
import {
  publishManifest as publishManifestImpl,
  assembleStandardTemplates,
} from '@origintrail-official/dkg-mcp/manifest/publish';
import { fetchManifest as fetchManifestImpl } from '@origintrail-official/dkg-mcp/manifest/fetch';
import {
  planInstall as planInstallImpl,
  writeInstall as writeInstallImpl,
  buildReviewMarkdown as buildReviewMarkdownImpl,
  type InstallContext,
} from '@origintrail-official/dkg-mcp/manifest/install';
import { DkgClient } from '@origintrail-official/dkg-mcp/client';

// Daemon sub-module imports — every public symbol from sibling
// modules is pulled in here because the legacy monolithic file used
// them all without explicit imports. Unused ones are tolerated by
// the project's tsconfig (`noUnusedLocals` is off).
import {
  daemonState,
  type CorsAllowlist,
} from './state.js';
import {
  type CatchupJobState,
  type CatchupJob,
  type CatchupTracker,
  toCatchupStatusResponse,
} from './types.js';
import { drainCatchupJobs } from './catchup-telemetry.js';
import {
  beginGracefulShutdown,
  buildProducerQuiescentTeardownSteps,
  closeDaemonBackingStoresAfterTeardown,
  runProducerQuiescentTeardown,
} from './teardown.js';
import {
  startEventLoopDelayMonitor,
  type EventLoopDelayView,
} from './event-loop-delay-monitor.js';
import {
  closeDaemonHttpServer,
  createDaemonDetachedResponseRegistry,
  createDaemonSseRegistry,
} from './http-lifecycle.js';
import {
  type MarkItDownTarget,
  manifestRepoRoot,
  type McpDkgAssets,
  resolveMcpDkgAssets,
  readMcpDkgVersion,
  parseSemver,
  cmpSemverForRange,
  versionSatisfiesRange,
  manifestNetworkLabel,
  formatDaemonAuthority,
  manifestSelfClient,
  manifestPublisherUri,
  type SupportedTool,
  nicknameToSlug,
  buildManifestInstallContext,
  _autoUpdateIo,
  loadMarkItDownTargets,
  getNodeVersion,
  getCurrentCommitShort,
  loadBuildInfo,
  detectInstallMode,
  loadSkillTemplate,
  buildSkillMd,
  skillEtag,
  parseRequiredSignatures,
  normalizeDetectedContentType,
  currentBundledMarkItDownAssetName,
  bindingValue,
  carryForwardBundledMarkItDownBinary,
} from './manifest.js';
import {
  encodeForcedShutdownExitCode,
  raceShutdownWithTimeout,
} from './shutdown.js';
import { resolveShutdownPolicy, type ShutdownPolicy } from './shutdown-policy.js';
import { apiExposureWarnings } from './api-exposure-warning.js';
import {
  daemonRuntimeState,
} from './shutdown-wait.js';
import { createStartupStop } from './startup-stop.js';
import { watchStopRequest } from './stop-request.js';
import {
  resolveNameToPeerId,
  safeDecodeURIComponent,
  safeParseJson,
  validateOptionalSubGraphName,
  validateRequiredContextGraphId,
  validateEntities,
  validateConditions,
  MAX_BODY_BYTES,
  MAX_UPLOAD_BYTES,
  type ImportFileExtractionPayload,
  buildImportFileResponse,
  unregisteredSubGraphError,
  readBodyBuffer,
  buildCorsAllowlist,
  resolveCorsOrigin,
  corsHeaders,
  HttpRateLimiter,
  InFlightLimiter,
  type AdmissionStatsView,
  admitRequest,
  resolveIntSetting,
  applyServerLimits,
  isLoopbackClientIp,
  isLoopbackRateLimitExemptPath,
  shouldBypassRateLimitForLoopbackTraffic,
  shortId,
  sleep,
  deriveBlockExplorerUrl,
  respondWithDaemonError,
} from './http-utils.js';
import {
  normalizeRepo,
  isValidRepoSpec,
  githubRepoForApi,
  resolveRemoteCommitSha,
  type PendingUpdateState,
  type CommitCheckStatus,
  readPendingUpdateState,
  clearPendingUpdateState,
  writePendingUpdateState,
  type NpmVersionResult,
  resolveLatestNpmVersion,
  compareSemver,
  acquireUpdateLock,
  releaseUpdateLock,
} from './auto-update.js';
import { isValidRef } from '../auto-update-ref.js';
import { startDaemonAutoUpdate } from './auto-update-polling.js';
import {
  detectBackendSwitch,
  detectNetworkSwitch,
} from './chain-reset-wipe.js';
import { runPreAgentStoreBootSteps } from './pre-agent-store-boot.js';
import { startManagedOxigraph } from './oxigraph-managed.js';
import { buildAgentRuntimeStoreConfig } from './agent-runtime-store-config.js';
import { resolveLanAddressesEnabled, resolvePublicAddressesOnly } from '../lan-addresses.js';
import type { OxigraphServerHandle } from './oxigraph-server.js';
import { resetNatStatus, startNatStatusWatcher } from './nat-status.js';
import {
  OPENCLAW_UI_CONNECT_TIMEOUT_MS,
  OPENCLAW_UI_CONNECT_POLL_MS,
  OPENCLAW_CHANNEL_RESPONSE_TIMEOUT_MS,
  type PendingOpenClawUiAttachJob,
  isOpenClawBridgeHealthCacheValid,
  type OpenClawChannelTarget,
  trimTrailingSlashes,
  buildOpenClawGatewayBase,
  loadBridgeAuthToken,
  getOpenClawChannelTargets,
  type OpenClawBridgeHealthState,
  type OpenClawGatewayHealthState,
  type OpenClawChannelHealthReport,
  transportPatchFromOpenClawTarget,
  probeOpenClawChannelHealth,
  runOpenClawUiSetup,
  localOpenclawConfigPath,
  isOpenClawMemorySlotElected,
  restartOpenClawGateway,
  waitForOpenClawChatReady,
  type OpenClawUiAttachDeps,
  formatOpenClawUiAttachFailure,
  scheduleOpenClawUiAttachJob,
  cancelPendingLocalAgentAttachJob,
  isOpenClawUiAttachCancelled,
  shouldTryNextOpenClawTarget,
  buildOpenClawChannelHeaders,
  ensureOpenClawBridgeAvailable,
  type OpenClawStreamRequest,
  type OpenClawStreamResponse,
  type OpenClawStreamReader,
  writeOpenClawStreamChunk,
  pipeOpenClawStream,
  isValidOpenClawPersistTurnPayload,
  type OpenClawAttachmentRef,
  normalizeOpenClawAttachmentRef,
  normalizeOpenClawAttachmentRefs,
  type OpenClawChatContextEntry,
  normalizeOpenClawChatContextEntry,
  normalizeOpenClawChatContextEntries,
  hasOpenClawChatTurnContent,
  unescapeOpenClawAttachmentLiteralBody,
  stripOpenClawAttachmentLiteral,
  parseOpenClawAttachmentTripleCount,
  isOpenClawAttachmentAssertionUriForContextGraph,
  extractionRecordMatchesOpenClawAttachmentRef,
  verifyOpenClawAttachmentRefsProvenance,
} from './openclaw.js';
import { resumeOpenClawConnect } from './openclaw-resume-connect.js';
import { buildChatAcl } from './chat-acl.js';
import { recordAssertionActivity, localNodeInvolvedInContextGraph } from './activity-notification.js';
import { trackPublishedOperation } from './published-operation.js';
import {
  type LocalAgentIntegrationDefinition,
  type LocalAgentIntegrationRecord,
  LOCAL_AGENT_INTEGRATION_DEFINITIONS,
  isPlainRecord,
  normalizeIntegrationId,
  normalizeLocalAgentTransport,
  normalizeLocalAgentCapabilities,
  normalizeLocalAgentManifest,
  normalizeLocalAgentRuntime,
  isLocalAgentExplicitlyUserDisabled,
  isExplicitLocalAgentDisconnectPatch,
  normalizeExplicitLocalAgentDisconnectBody,
  mergeLocalAgentIntegrationConfig,
  getStoredLocalAgentIntegrations,
  computeLocalAgentIntegrationStatus,
  buildLocalAgentIntegrationRecord,
  listLocalAgentIntegrations,
  getLocalAgentIntegration,
  pruneLegacyOpenClawConfig,
  extractLocalAgentIntegrationPatch,
  connectLocalAgentIntegration,
  updateLocalAgentIntegration,
  hasConfiguredLocalAgentChat,
  hasStoredLocalAgentTransportConfig,
  connectLocalAgentIntegrationFromUi,
  type ReverseLocalAgentSetupDeps,
  reverseLocalAgentSetupForUi,
  refreshLocalAgentIntegrationFromUi,
} from './local-agents.js';

import { handleRequest } from './handle-request.js';
import { configureApiQueryPriority } from './api-query-priority.js';
import { configureWritePreflightCoalescing } from './write-preflight-coalescing.js';
import { startRetention, type RetentionHandle } from './retention-sweeps.js';
import { removeConfigLeftovers } from '../config-saves.js';
import { resolveRetentionConfig } from '../retention-config.js';
import { readGraphStoreSettings, resolveQueryConfig } from '../read-graphs-config.js';
import { assertQueryConfigFitsNode } from '../update/read-graph-rollback-target.js';
import { applyGraphCatalogConfig } from '../graph-catalog-config.js';
import { loadRoutePlugins, countConfiguredPluginSpecs } from './plugin-loader.js';
import type { MemoryGraphChangedEvent, MemoryGraphLayer } from './routes/context.js';
import { buildChatMemoryStack } from './memory-tool-context.js';
import {
  createPromoteWorkerSupervisor,
  type PromoteWorkerConfig,
  type PromoteWorkerSupervisor,
} from './worker/async-promote-worker.js';

/**
 * Resolve the WM agentAddress the daemon hands to `ChatMemoryManager`.
 *
 * `agent.assertion.write` (the path chat-turn persistence rides on)
 * internally resolves the assertion graph URI from
 * `defaultAgentAddress ?? peerId` — see
 * `packages/agent/src/dkg-agent.ts::get assertion()`. The memory manager
 * must read under the SAME address writes land on, or the two sides
 * resolve to structurally different `contextGraphAssertionUri(...)`
 * graphs and `/api/memory/sessions` silently returns `[]` (issue #277).
 *
 * Extracted as a pure function so the daemon-wiring contract is
 * unit-testable without booting a real `DKGAgent` (Hardhat / libp2p).
 * Changes to this resolver MUST stay in lockstep with the agent-side
 * resolution in `get assertion()`.
 */
export function resolveMemoryAgentAddress(agent: {
  getDefaultAgentAddress(): string | undefined;
  peerId: string;
}): string {
  return agent.getDefaultAgentAddress() ?? agent.peerId;
}

/**
 * rc.9 PR-7 — operator-preferred-relay merge helper.
 *
 * Computes the effective `relayPeers` list for daemon startup by
 * prepending operator-supplied multiaddrs (CLI flag + config field)
 * onto the network/explicit relay set, while preserving the public
 * relays as fallback. Exported as a pure function so the merge
 * contract is unit-testable without booting the full daemon.
 *
 * Source precedence (declaration order, then dedupe first-seen):
 *   1. `envValue` — comma-separated string from `DKG_RELAY_PREFERRED`
 *      env var. Set by `dkg start --relay-preferred <ma>`.
 *   2. `configPreferred` — array from `~/.dkg/config.json`
 *      `preferredRelays` field.
 *   3. `networkAndConfigRelays` — whatever `config.relay` /
 *      `network.relays` produced upstream.
 *
 * Returned `relayPeers` is the de-duplicated concatenation, with
 * operator-supplied multiaddrs ALWAYS appearing before public
 * relays. Counts (`envCount`, `configCount`, `preferredCount`) are
 * reported back for the operator-visible startup log line.
 */
/**
 * PR3 / RC11 — known-public JSON-RPC hostnames that emit a startup
 * WARN when the daemon inherits them from `network/<env>.json#chain.rpcUrl`
 * without an explicit operator override. The list is intentionally
 * conservative: only well-known free public endpoints make the cut, so
 * a private RPC behind a load balancer never trips it. Match against
 * the parsed URL's hostname (lowercased) so a private proxy URL that
 * happens to embed a public hostname in its PATH (e.g.
 * `https://rpc.my-company.example/proxy?url=https://sepolia.base.org/`)
 * is never misclassified as public. The trigger is purely
 * informational — it does NOT block startup, it only gives the
 * operator a single prominent log line so the dzudza failure mode
 * (silent RPC rate-limit during ACK pre-flight) becomes self-diagnostic.
 *
 * If the list grows out of sync with reality the cost is a noisy
 * WARN for a private RPC whose hostname is literally one of the entries
 * (over-warn) or a quiet false-negative on a new public endpoint
 * (under-warn). Both are recoverable by editing this list — and an
 * operator who reads the WARN can always suppress it by setting
 * `chain.rpcUrl` in their config.json. The default behaviour stays
 * correct either way.
 */
const KNOWN_PUBLIC_RPC_HOSTS = [
  'sepolia.base.org',
  'mainnet.base.org',
  'rpc.sepolia.org',
  'ethereum-sepolia.publicnode.com',
  'rpc.ankr.com',
  'eth-sepolia.public.blastapi.io',
  'sepolia.gateway.tenderly.co',
];

export function isLikelyPublicRpc(url: string): boolean {
  // PR3 (review fix #2): parse the URL and match against `hostname`
  // only. The previous implementation did a `lower.includes(host)`
  // against the full URL string, which would flag a private proxy
  // URL like `https://rpc.my-company.example/upstream/sepolia.base.org`
  // as public — the host substring appears in the PATH, not the host.
  //
  // Endpoint suffix match (`===` OR `.endsWith('.' + host)`) is the
  // standard way to match a hostname against a known list while still
  // matching well-known subdomains (e.g. `eu.rpc.ankr.com` for
  // `rpc.ankr.com`). Falls back to the old substring scan if the URL
  // is unparseable (e.g. a bare host without a scheme), so the
  // diagnostic surface stays the same for malformed inputs an operator
  // might still want flagged.
  let hostname: string | undefined;
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    hostname = undefined;
  }
  if (hostname !== undefined) {
    return KNOWN_PUBLIC_RPC_HOSTS.some(
      (host) => hostname === host || hostname!.endsWith(`.${host}`),
    );
  }
  const lower = url.toLowerCase();
  return KNOWN_PUBLIC_RPC_HOSTS.some((host) => lower.includes(host));
}

export function mergePreferredRelays(input: {
  envValue: string | undefined;
  configPreferred: unknown;
  networkAndConfigRelays: readonly string[] | undefined;
}): {
  relayPeers: string[];
  envCount: number;
  configCount: number;
  preferredCount: number;
} {
  const envParsed = (input.envValue ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const rawConfigPreferred = Array.isArray(input.configPreferred) ? input.configPreferred : [];
  const configParsed = rawConfigPreferred.filter(
    (s): s is string => typeof s === 'string' && s.trim().length > 0,
  ).map((s) => s.trim());

  const preferred = [...envParsed, ...configParsed];
  const baseline = [...(input.networkAndConfigRelays ?? [])];
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const ma of [...preferred, ...baseline]) {
    if (seen.has(ma)) continue;
    seen.add(ma);
    merged.push(ma);
  }

  // Recompute the count of preferred multiaddrs that actually ended
  // up in the result (some may be duplicated within the preferred
  // list itself — first wins). This is what the log line wants.
  const preferredInResult = merged.filter((ma) => preferred.includes(ma));

  return {
    relayPeers: merged,
    envCount: envParsed.length,
    configCount: configParsed.length,
    preferredCount: preferredInResult.length,
  };
}

export function extractPeerIdFromMultiaddr(raw: string): string | null {
  const parts = raw.split('/').filter((part) => part.length > 0);
  const idx = parts.indexOf('p2p');
  if (idx < 0) return null;
  return parts[idx + 1]?.trim() || null;
}

export function extractPeerIdsFromMultiaddrs(addrs: readonly string[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of addrs ?? []) {
    const peerId = extractPeerIdFromMultiaddr(raw);
    if (!peerId || seen.has(peerId)) continue;
    seen.add(peerId);
    out.push(peerId);
  }
  return out;
}

export function resolveACKCandidatePeerIds(input: {
  usingNetworkRelays: boolean;
  networkRelays: readonly string[] | undefined;
}): string[] {
  if (!input.usingNetworkRelays) return [];
  return extractPeerIdsFromMultiaddrs(input.networkRelays);
}

export function orderACKCandidatePeerIds(input: {
  connectedPeerIds: readonly string[];
  selfPeerId: string;
  knownCorePeerIds?: ReadonlySet<string>;
  preferredACKPeerIds?: readonly string[];
  verifiedSameNetworkPeerIds?: ReadonlySet<string>;
}): string[] {
  return selectACKCandidatePeers({
    connectedPeers: input.connectedPeerIds,
    selfPeerId: input.selfPeerId,
    capability: { mode: 'rank', corePeers: input.knownCorePeerIds },
    preferredACKPeerIds: input.preferredACKPeerIds,
    verifiedSameNetworkPeerIds: input.verifiedSameNetworkPeerIds,
    requiredACKs: Number.MAX_SAFE_INTEGER,
  });
}

export interface PromoteWorkerDaemonLifecycle {
  waitForStartup(): Promise<void>;
  stop(reason?: string | null): Promise<void>;
  getSupervisor(): PromoteWorkerSupervisor | null;
}

export function startPromoteWorkerDaemonLifecycle(input: {
  agent: PromoteWorkerConfig['agent'];
  log: (msg: string) => void;
  emitMemoryGraphChanged: (event: MemoryGraphChangedEvent) => void;
  enabled?: boolean;
  isShuttingDown?: () => boolean;
  workerConfig?: Omit<PromoteWorkerConfig, 'agent' | 'log' | 'emitMemoryGraphChanged'>;
}): PromoteWorkerDaemonLifecycle {
  let promoteWorkerSupervisor: PromoteWorkerSupervisor | null = null;
  let promoteWorkerStartup: Promise<void> | null = null;
  let promoteWorkerTimer: ReturnType<typeof setTimeout> | null = null;

  if (input.enabled === false) {
    daemonState.promoteWorkerAvailable = false;
    daemonState.promoteWorkerUnavailableReason = 'disabled via config.promoteQueue.enabled=false';
    input.log("Async promote worker disabled via config.promoteQueue.enabled=false");
    return {
      waitForStartup: async () => {},
      stop: async (reason: string | null = 'disabled via config.promoteQueue.enabled=false') => {
        daemonState.promoteWorkerAvailable = false;
        daemonState.promoteWorkerUnavailableReason = reason;
      },
      getSupervisor: () => null,
    };
  }

  promoteWorkerTimer = setTimeout(() => {
    promoteWorkerTimer = null;
    void (async () => {
      if (input.isShuttingDown?.()) return;
      // Async-promote queue worker (PR #3) — drains the queue introduced
      // in PR #1 + #2. It is intentionally independent from async-publisher
      // bootstrap: `/promote-async` jobs only need the agent assertion API,
      // and should not sit queued forever if publisher wallet/chain recovery
      // hangs.
      const supervisor = createPromoteWorkerSupervisor({
        ...input.workerConfig,
        agent: input.agent,
        log: (msg) => input.log(`[promote-worker] ${msg}`),
        emitMemoryGraphChanged: input.emitMemoryGraphChanged,
      });
      promoteWorkerSupervisor = supervisor;
      let startup!: Promise<void>;
      startup = (async () => {
        try {
          await supervisor.start();
          if (!input.isShuttingDown?.() && promoteWorkerSupervisor === supervisor) {
            daemonState.promoteWorkerAvailable = true;
            daemonState.promoteWorkerUnavailableReason = null;
            input.log("[async-promote-worker] supervisor started; /promote-async accepting jobs");
          }
        } catch (err: any) {
          // Codex PR #665 review (id=3300423547): a single startup
          // failure here used to leave the queue silently dead. The
          // route layer now gates `/promote-async` on
          // `promoteWorkerAvailable`, so enqueue / list / status all
          // 503 until something explicitly restarts the supervisor.
          // The structured `[async-promote-worker]` tag makes the
          // failure trivially greppable in operator logs alongside
          // the daemon's other startup banners.
          const message = err?.message ?? String(err);
          daemonState.promoteWorkerAvailable = false;
          daemonState.promoteWorkerUnavailableReason = message;
          if (!input.isShuttingDown?.()) {
            input.log(
              `[async-promote-worker] startup failed; queue is read-only until daemon restart: ${message}`,
            );
          }
          if (promoteWorkerSupervisor === supervisor) {
            promoteWorkerSupervisor = null;
          }
        } finally {
          if (promoteWorkerStartup === startup) {
            promoteWorkerStartup = null;
          }
        }
      })();
      promoteWorkerStartup = startup;
      await startup;
    })();
  }, 0);
  if (promoteWorkerTimer.unref) promoteWorkerTimer.unref();

  async function waitForStartup(): Promise<void> {
    if (promoteWorkerTimer) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    await promoteWorkerStartup;
  }

  async function stop(reason: string | null = null): Promise<void> {
    if (promoteWorkerTimer) {
      clearTimeout(promoteWorkerTimer);
      promoteWorkerTimer = null;
    }
    daemonState.promoteWorkerAvailable = false;
    daemonState.promoteWorkerUnavailableReason = reason;
    await promoteWorkerSupervisor
      ?.stop()
      .catch((err: any) =>
        input.log(`Promote worker stop error: ${err?.message ?? String(err)}`),
      );
    await promoteWorkerStartup
      ?.catch((err: any) =>
        input.log(`Promote worker startup wait error: ${err?.message ?? String(err)}`),
      );
  }

  return {
    waitForStartup,
    stop,
    getSupervisor: () => promoteWorkerSupervisor,
  };
}

type StartupGenesisValidation =
  | { ok: true; networkId: string }
  | { ok: false; networkId: string; messages: string[] };

type StartupGenesisValidationInput = Partial<Pick<NetworkConfig, '_status' | 'genesisId' | 'networkId' | 'networkName' | 'relays'>>;

type KnowledgeAssetVmPublishHandler = NonNullable<AsyncLiftPublisherConfig['knowledgeAssetVmPublishHandler']>;
type QueuedKnowledgeAssetVmPublishOptions = Parameters<DKGAgent['publishQueuedKnowledgeAssetVmPublish']>[2];

export function createKnowledgeAssetVmPublishHandler(agent: DKGAgent): KnowledgeAssetVmPublishHandler {
  const execute: KnowledgeAssetVmPublishHandler['execute'] = async (
    { request, publishOptions, publisher, onPostConfirmationStep }: AsyncKnowledgeAssetVmPublishExecutionInput,
  ) => {
    const publishOpts: QueuedKnowledgeAssetVmPublishOptions = {
      ...(publisher ? { publisherOverride: publisher } : {}),
      ...(onPostConfirmationStep ? { onPostConfirmationStep } : {}),
    };
    try {
      return await agent.publishQueuedKnowledgeAssetVmPublish(
        request,
        publishOptions,
        publishOpts,
      );
    } catch (firstErr: any) {
      if (
        firstErr?.code !== "CG_NOT_REGISTERED" &&
        !/not registered on-chain/i.test(firstErr?.message ?? String(firstErr))
      ) {
        throw firstErr;
      }
      // GH#1778 — auto-register the CG under the ENQUEUING CALLER (the token
      // holder / operator who requested the publish), stamped as the CG curator by
      // `stampAddressCurator`. This matches the synchronous `vm/publish` lane
      // (`knowledge-assets.ts` passes `callerAgentAddress: requestAgentAddress`), so
      // the same CG gets the same curator regardless of which lane registers it.
      // NOT `request.agentAddress` (the resolved KA author — a member the curator
      // is publishing for). When the caller was not captured (tokenless enqueue /
      // pre-#1778 job), `stampAddressCurator` falls back to the node's default
      // identity — again exactly as the sync lane does when `requestAgentAddress`
      // is undefined. Deduped jobs stamp under the first enqueuer's caller, which
      // is the same first-writer-wins the sync lane already has.
      await agent.ensureRegisteredForPublish(request.contextGraphId, {
        ...(request.callerAgentAddress ? { callerAgentAddress: request.callerAgentAddress } : {}),
      });
      return await agent.publishQueuedKnowledgeAssetVmPublish(
        request,
        publishOptions,
        publishOpts,
      );
    }
  };
  return {
    execute,
    preflight: ({ request, publisher }) =>
      agent.preflightQueuedKnowledgeAssetVmPublishExecution(
        request,
        publisher ? { publisherOverride: publisher } : undefined,
      ),
    finalizeRecovered: (input: AsyncKnowledgeAssetVmPublishRecoveryInput) =>
      agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish(input),
  };
}

export async function validateStartupGenesis(
  network: StartupGenesisValidationInput | null | undefined,
): Promise<StartupGenesisValidation> {
  const networkId = await computeNetworkId(network?.genesisId);
  const readiness = validateNetworkConfigReadiness(network);
  const messages = readiness.ok ? [] : [...readiness.messages];
  if (network?.networkId && network.networkId !== networkId) {
    messages.push(
      `FATAL: genesis mismatch! Expected networkId ${network.networkId.slice(0, 16)}... but computed ${networkId.slice(0, 16)}...`,
    );
    messages.push(
      `This node's genesis does not match ${network.networkName}. Rebuild or update the selected network config.`,
    );
  }
  if (messages.length > 0) return { ok: false, networkId, messages };
  return { ok: true, networkId };
}

export async function runDaemon(foreground: boolean): Promise<void> {
  await ensureDkgDir();
  const shutdownPolicy = resolveShutdownPolicy(process.env.DKG_SHUTDOWN_HARD_TIMEOUT_MS);
  const startupStop = createStartupStop(shutdownPolicy);
  process.on('SIGINT', startupStop.run);
  process.on('SIGTERM', startupStop.run);
  watchStopRequest();
  try {
    const config = await loadConfig();
    configureKaPublishLifecycleDebugLogging(config);
    const startedAt = Date.now();

    // Claim PID + shutdown policy together so lifecycle commands never have
    // to coordinate independent ownership files.
    await daemonRuntimeState.claim(process.pid, shutdownPolicy);
    await removeConfigLeftovers(dkgDir());
    await runDaemonInner(foreground, config, startedAt, shutdownPolicy, startupStop);
  } catch (err) {
    // A stop makes the start fail too, and that would end the process with 1 before the stop is done.
    await startupStop.settled();
    await removeOwnedDaemonRuntimeState().catch(() => {});
    throw err;
  } finally {
    process.removeListener('SIGINT', startupStop.run);
    process.removeListener('SIGTERM', startupStop.run);
  }
}

async function removeOwnedDaemonRuntimeState(): Promise<void> {
  await daemonRuntimeState.release(process.pid);
}

function configureKaPublishLifecycleDebugLogging(config: Pick<DkgConfig, 'logging'>): void {
  const configured = config.logging?.kaPublishLifecycleDebug;
  if (typeof configured === 'boolean') {
    setKaPublishLifecycleDebugLoggingEnabled(configured);
    return;
  }
  setKaPublishLifecycleDebugLoggingEnabled(undefined);
  setKaPublishLifecycleDebugLoggingEnabled(isKaPublishLifecycleDebugLoggingEnabled());
}

export async function resolveDaemonPublishEncryption(
  agent: DKGAgent,
  publishOptions: {
    contextGraphId: string;
    subGraphName?: string;
    publishContextGraphId?: string;
  },
): ReturnType<DKGAgent['_resolveInlineEncryption']> {
  const requestedTarget = publishOptions.publishContextGraphId?.trim();
  // Async lift resolves this from the source workspace slice before it reaches
  // generic PublishOptions. Treat it as binding-only; future explicit async
  // remaps need a separate provenance field.
  const bindingOptions = requestedTarget
    ? { aeadBindingContextGraphId: requestedTarget }
    : undefined;
  // One resolution for both hooks, so they share one recipient authority and one epoch.
  return agent._resolveInlineEncryption(
    publishOptions.contextGraphId,
    publishOptions.subGraphName,
    undefined,
    undefined,
    bindingOptions,
  );
}

/** Bound on the chain reads one start may spend resolving configured on-chain ids. */
const CONFIGURED_ON_CHAIN_ID_RESOLUTION_BUDGET_MS = 15_000;

/**
 * Map configured on-chain ids (`32`, `#32`) to the Context Graphs they name.
 *
 * Before this fix, `dkg subscribe 32 --save` wrote the number to
 * config.contextGraphs and kept a durable subscription keyed by it; neither
 * can ever sync. Each configured on-chain id is resolved again at every
 * start, through the chain's name hash only (the discovery checkpoint answers
 * offline for graphs already listed), so the mapping is verified, idempotent
 * and never taken from a peer. The config file is not rewritten. A numeric
 * subscription with no config entry (made through the API) is retired the
 * same way, and its member intent moves to the graph it named. An id that
 * resolves to nothing subscribable is logged and skipped; its number is never
 * subscribed.
 */
export async function resolveConfiguredOnChainContextGraphIds(
  agent: DKGAgent,
  configuredContextGraphIds: readonly string[],
  log: (message: string) => void,
  signal: AbortSignal = AbortSignal.timeout(CONFIGURED_ON_CHAIN_ID_RESOLUTION_BUDGET_MS),
): Promise<string[]> {
  const configured = new Set(configuredContextGraphIds);
  const numericSubscriptions = [...(agent.getSubscribedContextGraphs?.() ?? new Map())]
    .filter(([contextGraphId, subscription]) => (
      !configured.has(contextGraphId)
      && subscription.subscribed === true
      && subscription.onChainId === contextGraphId
    ))
    .map(([contextGraphId]) => contextGraphId);
  const contextGraphIds: string[] = [];
  for (const contextGraphId of [...configured, ...numericSubscriptions]) {
    const isConfigured = configured.has(contextGraphId);
    let resolution: ContextGraphOnChainIdResolution;
    try {
      // Start-up waits the cold budget for a chain read (within its own), so a
      // slow RPC does not drop a configured graph for the whole boot.
      resolution = await agent.resolveContextGraphOnChainIdReference?.(contextGraphId, { signal, wait: 'background' })
        ?? { kind: 'as-given' };
    } catch (error) {
      // The resolver reports its own failures; a throw is a defect, so fail closed.
      log(
        `Context graph "${contextGraphId}" could not be resolved `
        + `(${error instanceof Error ? error.message : String(error)}) — not subscribing it`,
      );
      continue;
    }
    if (resolution.kind === 'as-given') {
      if (isConfigured) contextGraphIds.push(contextGraphId);
      continue;
    }
    const label = isConfigured ? 'Configured context graph' : 'Context graph subscription';
    if (resolution.kind !== 'resolved' || refusesPrivateContextGraphByOnChainId(resolution)) {
      const refusal = resolution.kind === 'resolved'
        ? { kind: 'private' as const, onChainId: resolution.onChainId }
        : resolution;
      log(`${label} "${contextGraphId}" is not subscribed: ${describeContextGraphOnChainIdResolution(refusal)}`);
      continue;
    }
    if (!isConfigured && resolution.retiredNumericSubscription?.subscribed !== true) continue;
    contextGraphIds.push(resolution.contextGraphId);
    log(
      `${label} "${contextGraphId}": ${describeContextGraphOnChainIdResolution(resolution)} `
      + `Subscribing "${resolution.contextGraphId}"`
      + (isConfigured ? `; you can replace "${contextGraphId}" in config.contextGraphs with it.` : '.'),
    );
  }
  return contextGraphIds;
}

/**
 * Activate operator/network-configured context graphs without inventing a
 * local definition for an unknown namespaced graph.
 *
 * A configured context graph is a sync target, not a declaration that this
 * node owns or knows its access policy.  In particular, calling
 * `ensureContextGraphLocal()` for an unknown private graph creates a public
 * local shadow and marks it fully synced before its authoritative `_meta`
 * graph has arrived.  That false state suppresses the authenticated metadata
 * bootstrap required by curated graphs.
 *
 * System graphs are activated by `DKGAgent.start()`. Network defaults and
 * caller-supplied local-bootstrap IDs retain their intentional local semantics
 * (devnets rely on this before registering seed graphs). A configured graph,
 * bare or namespaced, is otherwise a remote sync target: both forms are
 * accepted by the CG API and therefore neither spelling proves ownership.
 * Confirmed local subscriptions keep their existing state; every other target
 * remains fail-closed until sync supplies its authoritative definition.
 */
export async function bootstrapConfiguredContextGraphs(input: {
  agent: DKGAgent;
  configuredContextGraphIds: Iterable<string>;
  networkDefaultContextGraphIds: Iterable<string>;
  localBootstrapContextGraphIds?: Iterable<string>;
  readinessStore?: Partial<ContextGraphReadinessStore>;
  log: (message: string) => void;
}): Promise<void> {
  const systemContextGraphs = new Set<string>(Object.values(SYSTEM_CONTEXT_GRAPHS));
  // A configured on-chain id (`32`, `#32`) subscribes the graph it names.
  const onChainResolvedContextGraphIds = await resolveConfiguredOnChainContextGraphIds(
    input.agent,
    [...input.configuredContextGraphIds],
    input.log,
  );
  // A `--save`d on-chain name hash that this node already resolved subscribes
  // its verified cleartext graph. The durable cleartext row re-proves the
  // commitment offline, so the operator's config file is never rewritten.
  const configuredContextGraphIds = new Set(onChainResolvedContextGraphIds.map((contextGraphId) => {
    const alias = input.agent.resolveContextGraphIdAlias?.(contextGraphId) ?? null;
    if (alias === null) return contextGraphId;
    input.log(
      `Configured context graph ${contextGraphId} resolves to "${alias}" (verified name hash) — subscribing the cleartext id`,
    );
    return alias;
  }));
  const networkDefaultContextGraphIds = new Set(input.networkDefaultContextGraphIds);
  const localBootstrapContextGraphIds = new Set([
    ...networkDefaultContextGraphIds,
    ...(input.localBootstrapContextGraphIds ?? []),
  ]);
  const contextGraphIds = new Set([
    ...configuredContextGraphIds,
    ...networkDefaultContextGraphIds,
  ]);

  for (const contextGraphId of contextGraphIds) {
    if (systemContextGraphs.has(contextGraphId)) {
      input.log(`Context graph "${contextGraphId}" is a system graph — using the built-in subscription`);
      continue;
    }

    if (localBootstrapContextGraphIds.has(contextGraphId)) {
      try {
        await input.agent.ensureContextGraphLocal({
          id: contextGraphId,
          name: contextGraphId,
          description: `Default context graph: ${contextGraphId}`,
        });
        const subscription = input.agent.getSubscribedContextGraphs().get(contextGraphId);
        writeContextGraphReadiness(input.readinessStore ?? {}, contextGraphId, {
          durableVerified: subscription?.synced === true,
          sharedMemoryVerified: subscription?.sharedMemorySynced === true,
        });
        input.log(`Ensured local/default context graph: ${contextGraphId}`);
      } catch (err) {
        input.log(
          `Context graph "${contextGraphId}" setup failed: ${err instanceof Error ? err.message : String(err)} — will discover via sync/gossip`,
        );
        input.agent.subscribeToContextGraph(contextGraphId, { syncMode: 'always-on' });
      }
      continue;
    }

    input.agent.subscribeToContextGraph(contextGraphId, { syncMode: 'always-on' });

    const reconciliation = await reconcileConfiguredContextGraphMetadata({
      agent: input.agent,
      store: input.readinessStore ?? {},
      contextGraphId,
    });
    if (reconciliation.diagnostic?.kind === 'public-metadata-repair-failed') {
      input.log(
        `Context graph "${contextGraphId}" public metadata repair failed: ${reconciliation.diagnostic.detail} — continuing fail-closed`,
      );
    } else if (reconciliation.diagnostic?.kind === 'public-metadata-projection-completed') {
      input.log(
        `Completed chain-attested public metadata for configured context graph: ${contextGraphId}`,
      );
    } else if (reconciliation.diagnostic?.kind === 'public-chain-proof-unavailable') {
      const { reason, detail } = reconciliation.diagnostic;
      input.log(
        `Context graph "${contextGraphId}" public chain proof is unavailable (${reason}${detail ? `: ${detail}` : ''}) — continuing fail-closed`,
      );
    }
    if (reconciliation.outcome === 'pending' && reconciliation.reason === 'conflicting-policy') {
      input.log(
        `Context graph "${contextGraphId}" has public on-chain policy but conflicting root metadata — leaving it pending`,
      );
    }

    if (reconciliation.outcome === 'authoritative') {
      input.log(`Subscribed to configured context graph: ${contextGraphId} (metadata already confirmed)`);
      continue;
    }
    input.log(`Subscribed to configured context graph: ${contextGraphId} (metadata pending)`);
  }
}

export async function runDaemonInner(
  foreground: boolean,
  config: Awaited<ReturnType<typeof loadConfig>>,
  startedAt: number,
  shutdownPolicy: ShutdownPolicy,
  startupStop = createStartupStop(shutdownPolicy),
): Promise<void> {
  let cleanupOwnedStartupResources: ((error: unknown) => Promise<void>) | undefined;
  try {
    await runDaemonInnerWithStartupOwnership(
      foreground,
      config,
      startedAt,
      (cleanup) => { cleanupOwnedStartupResources = cleanup; },
      shutdownPolicy,
      startupStop,
    );
  } catch (error) {
    await cleanupOwnedStartupResources?.(error);
    throw error;
  }
}

async function runDaemonInnerWithStartupOwnership(
  foreground: boolean,
  config: Awaited<ReturnType<typeof loadConfig>>,
  startedAt: number,
  registerStartupFailureCleanup: (cleanup: (error: unknown) => Promise<void>) => void,
  shutdownPolicy: ShutdownPolicy,
  startupStop: ReturnType<typeof createStartupStop>,
): Promise<void> {
  // Snapshot peers supply authority-bearing state. Validate explicit operator
  // trust before allocating startup resources; it always wins. Without it an
  // edge seeds from the network file's relays, planned below from the
  // finished agent config.
  const checkpointMode = await checkDaemonCheckpointEligibility(dkgDir(), config);
  let checkpointStartup: PublicCheckpointStartup | undefined;
  assertAuthorityIndexConfigPlacement(config);
  const authorityIndex = resolveAuthorityIndexConfig(config.authorityIndex, config.nodeRole ?? 'edge');
  configureKaPublishLifecycleDebugLogging(config);
  const contextGraphSubscriptionRehydrationEnabled =
    resolveContextGraphSubscriptionRehydrationEnabled(
      config.contextGraphSubscriptionRehydrationEnabled,
      process.env.DKG_CONTEXT_GRAPH_SUBSCRIPTION_REHYDRATION_ENABLED,
    );
  const networkPeerIsolationEnabled = resolveNetworkPeerIsolationEnabled(
    config.networkPeerIsolationEnabled,
    process.env.DKG_NETWORK_PEER_ISOLATION_ENABLED,
  );
  const lanAddressesEnabled = resolveLanAddressesEnabled(config.lanAddressesEnabled);
  // Resolve the local collector toggle before constructing daemon resources.
  // This is independent from OTLP metrics export configuration.
  const metricsCollectorConfig = resolveMetricsCollectorConfig(config);
  const logFile = logPath();
  // Rotate before installing the in-process stdout/stderr tee so startup does
  // not race the truncation with fresh log appends. Existing logs survive
  // upgrades/restarts and can already be multi-gigabyte at this point.
  const startupLogRotation = await rotateDaemonLogIfNeeded(logFile).catch(() => null);

  // One file-level writer owns every daemon.log append after startup rotation.
  // Its separate diagnostic file remains visible when the detached worker's
  // original stderr is ignored and cannot recurse through the daemon.log tee.
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  const logWriterDiagnosticFile = join(dkgDir(), 'daemon-log-writer-errors.log');
  const daemonLogFileWriter = startDaemonLogFileWriter({
    logFile,
    rotate: () => rotateDaemonLogIfNeeded(logFile),
    onDiagnostic: async (message) => {
      const line = `[${new Date().toISOString()}] ${message}\n`;
      await appendBoundedDaemonLogDiagnostic(logWriterDiagnosticFile, line)
        .catch(() => {});
      if (foreground) origStderrWrite(`[daemon-log-writer] ${message}\n`);
    },
  });

  // Tee all stdout/stderr (including structured Logger output) through the
  // same serialized and bounded file lifecycle.
  process.stdout.write = ((chunk: any, ...args: any[]) => {
    daemonLogFileWriter.push(
      typeof chunk === "string" ? chunk : chunk.toString(),
    );
    return origStdoutWrite(chunk, ...args);
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: any, ...args: any[]) => {
    daemonLogFileWriter.push(
      typeof chunk === "string" ? chunk : chunk.toString(),
    );
    return origStderrWrite(chunk, ...args);
  }) as typeof process.stderr.write;

  const detachDaemonLogTee = (): void => {
    process.stdout.write = origStdoutWrite as typeof process.stdout.write;
    process.stderr.write = origStderrWrite as typeof process.stderr.write;
  };

  let startupUncaughtExceptionHandler: NodeJS.UncaughtExceptionListener | undefined;
  let startupUnhandledRejectionHandler: NodeJS.UnhandledRejectionListener | undefined;
  // Stops what would start catch-up jobs later; replaced once they exist.
  let stopCatchupTriggers = (): void => {};
  let startupCleanup: Promise<void> | undefined;
  const cleanupStartup = () => startupCleanup ??= (async () => {
    // A failed native shutdown must not prevent the daemon writer from retiring.
    const stopped = await Promise.allSettled([checkpointStartup?.close()]);
    for (const result of stopped) if (result.status === 'rejected') log(`[bootstrap] Cleanup failed: ${String(result.reason)}`);
    try {
      stopCatchupTriggers();
    } catch {
      // The writer below must still retire.
    }
    // The graceful shutdown handlers are registered only after startup succeeds. A rejection
    // before that boundary must still retire the writer it started; otherwise queued appends can
    // outlive the failed boot and race the next startup (or test teardown) through DKG_HOME.
    if (startupUncaughtExceptionHandler) {
      process.removeListener("uncaughtException", startupUncaughtExceptionHandler);
    }
    if (startupUnhandledRejectionHandler) {
      process.removeListener("unhandledRejection", startupUnhandledRejectionHandler);
    }
    detachDaemonLogTee();
    await daemonLogFileWriter.shutdown();
  })();
  registerStartupFailureCleanup(startupFailureCleanup(log, cleanupStartup));
  startupStop.cleanup = cleanupStartup;

  function log(msg: string) {
    const line = `[${new Date().toISOString()}] ${msg}`;
    if (foreground) origStdoutWrite(line + "\n");
    daemonLogFileWriter.push(line + "\n");
  }
  if (!assertNodeRuntimeSupported(log)) {
    throw new Error('Node runtime preflight failed; see the preceding fatal message.');
  }
  // Before anything listens on apiHost: the public-checkpoint status server and the API both do.
  const apiRefusal = apiBindRefusal(config);
  if (apiRefusal !== null) {
    log(`FATAL: ${apiRefusal}`);
    throw new Error(`Refusing to start: ${apiRefusal}`);
  }
  // Once daemon.log is ready and before the dashboard database opens: a relay setting that is not a boolean warns and keeps the role default.
  const serveRelay = daemonRelayEnabled(config.nodeRole, config, (message) => log(`[warn] ${message}`));
  refuseBrotliOnDaemonFetch(log);
  const backpressureMonitor = new BackpressureMonitor({
    emit: (level, message) => log(`[${level}] ${message}`),
  });

  configureApiQueryPriority(process.env.DKG_API_QUERY_PRIORITY, {
    info: log,
    warn: log,
  });
  // The store control path's default and config setting depend on the configured backend (OT-RFC-73 P14). This
  // runs before any store call can build the path; a later configuration would be refused with a warning.
  configureStoreControlPath({ backend: config.store?.backend ?? 'oxigraph-worker', configured: config.store?.controlReservedSlots }, { warn: log });
  logStoreControlPathGeometry({ info: log, warn: log });
  const writePreflightCoalescing = configureWritePreflightCoalescing(process.env, { info: log, warn: log });

  const startupLogRotationMessage = startupLogRotation
    && describeDaemonLogRotation(startupLogRotation, 'during startup');
  if (startupLogRotationMessage) log(startupLogRotationMessage);

  startupUncaughtExceptionHandler = (err) => {
    const msg = err?.message ?? String(err);
    if (
      msg.includes("Cannot write to a stream that is") ||
      msg.includes("StreamStateError")
    ) {
      log(`[warn] Suppressed GossipSub stream error: ${msg}`);
      return;
    }
    log(`[fatal] Uncaught exception: ${err?.stack ?? msg}`);
    removeOwnedDaemonRuntimeState()
      .catch(() => {})
      .finally(() => {
        void exitAfterFatalLogDrain({
          detach: detachDaemonLogTee,
          shutdown: () => daemonLogFileWriter.shutdown(),
          exit: (code) => process.exit(code),
          reportTimeout: (message) => {
            origStderrWrite(`[daemon-log-writer] ${message}\n`);
          },
        });
      });
  };
  process.on("uncaughtException", startupUncaughtExceptionHandler);

  startupUnhandledRejectionHandler = (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    if (
      msg.includes("Cannot write to a stream that is") ||
      msg.includes("StreamStateError")
    ) {
      log(`[warn] Suppressed GossipSub stream rejection: ${msg}`);
      return;
    }
    log(
      `[warn] Unhandled rejection: ${reason instanceof Error ? reason.stack : msg}`,
    );
  };
  process.on("unhandledRejection", startupUnhandledRejectionHandler);

  const role = config.nodeRole ?? "edge";

  const banner = `
██████╗ ███████╗ ██████╗███████╗███╗   ██╗████████╗██████╗  █████╗ ██╗     ██╗███████╗███████╗██████╗
██╔══██╗██╔════╝██╔════╝██╔════╝████╗  ██║╚══██╔══╝██╔══██╗██╔══██╗██║     ██║╚══███╔╝██╔════╝██╔══██╗
██║  ██║█████╗  ██║     █████╗  ██╔██╗ ██║   ██║   ██████╔╝███████║██║     ██║  ███╔╝ █████╗  ██║  ██║
██║  ██║██╔══╝  ██║     ██╔══╝  ██║╚██╗██║   ██║   ██╔══██╗██╔══██║██║     ██║ ███╔╝  ██╔══╝  ██║  ██║
██████╔╝███████╗╚██████╗███████╗██║ ╚████║   ██║   ██║  ██║██║  ██║███████╗██║███████╗███████╗██████╔╝
╚═════╝ ╚══════╝ ╚═════╝╚══════╝╚═╝  ╚═══╝   ╚═╝   ╚═╝  ╚═╝╚═╝  ╚═╝╚══════╝╚═╝╚══════╝╚══════╝╚═════╝

██╗  ██╗███╗   ██╗ ██████╗ ██╗    ██╗██╗     ███████╗██████╗  ██████╗ ███████╗
██║ ██╔╝████╗  ██║██╔═══██╗██║    ██║██║     ██╔════╝██╔══██╗██╔════╝ ██╔════╝
█████╔╝ ██╔██╗ ██║██║   ██║██║ █╗ ██║██║     █████╗  ██║  ██║██║  ███╗█████╗
██╔═██╗ ██║╚██╗██║██║   ██║██║███╗██║██║     ██╔══╝  ██║  ██║██║   ██║██╔══╝
██║  ██╗██║ ╚████║╚██████╔╝╚███╔███╔╝███████╗███████╗██████╔╝╚██████╔╝███████╗
╚═╝  ╚═╝╚═╝  ╚═══╝ ╚═════╝  ╚══╝╚══╝ ╚══════╝╚══════╝╚═════╝  ╚═════╝ ╚══════╝

 ██████╗ ██████╗  █████╗ ██████╗ ██╗  ██╗              ██████╗ ██╗  ██╗ ██████╗     ██╗   ██╗ ██╗ ██████╗
██╔════╝ ██╔══██╗██╔══██╗██╔══██╗██║  ██║              ██╔══██╗██║ ██╔╝██╔════╝     ██║   ██║███║██╔═████╗
██║  ███╗██████╔╝███████║██████╔╝███████║    █████╗    ██║  ██║█████╔╝ ██║  ███╗    ██║   ██║╚██║██║██╔██║
██║   ██║██╔══██╗██╔══██║██╔═══╝ ██╔══██║    ╚════╝    ██║  ██║██╔═██╗ ██║   ██║    ╚██╗ ██╔╝ ██║████╔╝██║
╚██████╔╝██║  ██║██║  ██║██║     ██║  ██║              ██████╔╝██║  ██╗╚██████╔╝     ╚████╔╝  ██║╚██████╔╝
 ╚═════╝ ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝     ╚═╝  ╚═╝              ╚═════╝ ╚═╝  ╚═╝ ╚═════╝       ╚═══╝   ╚═╝ ╚═════╝
`;
  origStdoutWrite(banner + "\n");
  daemonLogFileWriter.push(banner + "\n");

  const nodeVersion = getNodeVersion();
  const nodeCommit = getCurrentCommitShort(); // cached once at startup — avoids execSync in hot path
  const versionTag = nodeCommit
    ? `v${nodeVersion}, ${nodeCommit}`
    : `v${nodeVersion}`;
  log(`Starting DKG ${role} node "${config.name}" (${versionTag})...`);

  // RFC-41 §4.9 / §4.3: structured startup log lines for telemetry.
  // The doctor's state summary correlates these with /api/status —
  // every successful daemon start emits a parseable JSON line that
  // an operator or CI pipeline can grep without needing the API up.
  // Distinct tags (`dkg-build-info` + `install-mode-detected`) so a
  // log shipper can split them into separate streams.
  try {
    const buildInfo = loadBuildInfo();
    const installMode = detectInstallMode();
    log(
      `[dkg-build-info] ${JSON.stringify({
        version: nodeVersion,
        commit: buildInfo.commit,
        commitShort: buildInfo.commitShort,
        buildTime: buildInfo.buildTime,
        distTag: buildInfo.distTag,
        ciRun: buildInfo.ciRun,
      })}`,
    );
    log(
      `[install-mode-detected] ${JSON.stringify({
        installMode,
        nodeRole: role,
      })}`,
    );
  } catch (err) {
    // Never fail startup on a telemetry-log failure.
    log(`[dkg-build-info] WARNING: failed to emit startup telemetry: ${String(err)}`);
  }

  const storageAckTiming = resolveStorageAckTiming(config.storageAck);
  // GH#2270 — fail the boot here, at the same boundary as StorageACK timing, on
  // a bad publisher retry knob — but ONLY when the publisher will actually run:
  // with `publisher.enabled` false no retry scheduler is constructed, and a
  // typo in a dormant block must not stop the node from serving (operators
  // disable the publisher precisely to keep the node up while fixing its
  // config). When enabled, the publisher runtime starts deferred and folds its
  // construction error into `publisher_startup_failed`, so without this gate a
  // typo'd knob leaves a node that boots and serves but never publishes,
  // announced only by one deferred-startup log line.
  // Validate exactly the configs that will construct a publisher — the
  // shared predicate is the same one the runner's start gates consult.
  if (isPublisherRuntimeEnabled(config.publisher)) {
    resolvePublisherRetryTuning(config.publisher);
  }
  // OT-RFC-73 P10b: a bad queue-retention value fails the boot here and the error names the key (the default is off for both queues).
  const retentionSettings = resolveRetentionConfig(config.queueRetention);
  // OT-RFC-74: a bad `query` value fails the boot here, and so do read graphs that the rollback target would not recognize.
  const queryConfig = resolveQueryConfig(config.query);
  await assertQueryConfigFitsNode(queryConfig, role, Boolean(checkpointMode));
  // A bad `store.graphCatalog` or DKG_STORE_GRAPH_CATALOG_MAX_BYTES fails the boot here; a good value bounds every catalog read of this process.
  const graphCatalog = applyGraphCatalogConfig(config.store?.graphCatalog);
  const { name: selectedNetworkConfig, network } = await loadResolvedNetworkConfig(
    config,
    loadNetworkConfig,
  );
  if (!network) {
    log(`FATAL: network config "${selectedNetworkConfig}" was not found (expected network/${selectedNetworkConfig}.json).`);
    process.exit(1);
  }
  const genesisValidation = await validateStartupGenesis(network);
  const networkId = genesisValidation.networkId;
  if (!genesisValidation.ok) {
    for (const message of genesisValidation.messages) log(message);
    process.exit(1);
  }
  // Resolve the effective chain before activating RFC-64 so a stale/cross-
  // network manifest fails before subscriptions, stores, wallets, or agent
  // runtime construction begin. The same immutable chainBase is reused below.
  const chainBase = resolveChainConfig(config, network);
  const approvalPolicyWarning = approvalPolicyMigrationWarning(chainBase?.approvalPolicy);
  if (approvalPolicyWarning) log(approvalPolicyWarning);
  const rfc64CatalogActivations = resolveRfc64CatalogActivations(
    config,
    resolveRfc64PublicCatalogActivationChainIdentityV1(chainBase?.chainId),
  );
  const rfc64Catalog = rfc64CatalogActivations.catalog;
  const rfc64PublicCatalog = rfc64CatalogActivations.publicCatalog;
  const rfc64CatalogActivationState = rfc64CatalogActivations.activationState;
  const rfc64RollbackTimestamp = new Date().toISOString();
  if (rfc64CatalogActivationState.execution.mode === 'compatibility-rollback') {
    log(
      `[rfc64-catalog-rollback] WARNING source=operator-override reason=deprecated-enabled-false `
      + `timestamp=${rfc64RollbackTimestamp} affected=all-responsible-cgs; `
      + 'RFC-64 default correctness is disabled for this compatibility release',
    );
  }
  const effectiveRfc64Rollout = rfc64CatalogActivationState.execution.rollout;
  const emergencyModes = Object.entries(effectiveRfc64Rollout.contextGraphModes)
    .filter(([, mode]) => mode === 'legacy' || mode === 'shadow')
    .sort(([left], [right]) => left.localeCompare(right));
  if (emergencyModes.length > 0) {
    log(
      `[rfc64-catalog-rollback] WARNING source=operator-override reason=per-cg-emergency-mode `
      + `timestamp=${rfc64RollbackTimestamp} affected=${JSON.stringify(emergencyModes)}`,
    );
  }
  if (effectiveRfc64Rollout.killSwitch) {
    log(
      `[rfc64-catalog-rollback] WARNING source=kill-switch reason=global-emergency-stop `
      + `timestamp=${rfc64RollbackTimestamp} affected=all-responsible-cgs`,
    );
  }
  const syncContextGraphs = [
    ...new Set([
      ...resolveContextGraphs(config),
      ...resolveNetworkDefaultContextGraphs(network),
      // Cores host the public corpus and therefore activate the complete
      // accepted manifest. Edges activate RFC-64 only through explicit
      // operator/default subscriptions; the manifest remains eligibility and
      // serving policy, never an implicit edge subscription.
      ...(role === 'core' ? rfc64Catalog.selectedPublicContextGraphs : []),
    ]),
  ];

  // Auto-wipe per-node chain-state derived files (oxigraph store, publish
  // journal, random-sampling WAL) when the maintainer bumps
  // network/<env>.json#chainResetMarker. This makes future testnet resets
  // zero-touch for operators: the maintainer bumps the marker in the
  // reset commit, daemon auto-update brings it within ≤ 5 min, this hook
  // detects the change and wipes the now-orphaned chain state.
  // Operator's keystore + dashboard DB + uploaded files are preserved.
  // See docs/archive/internal/TESTNET_RESET.md and packages/cli/src/daemon/chain-reset-wipe.ts.
  // Detect backend switch first. If the operator hand-edited
  // store.backend between boots, refuse to start unless they opt in
  // via DKG_ACCEPT_STORE_RESET=1. The new backend is fresh — any data
  // held in the previous one is invisible to this boot. Booting
  // silently would look like data loss to the operator.
  const backendSwitch = detectBackendSwitch({
    dataDir: dkgDir(),
    currentBackend: checkpointMode ? 'public-checkpoint' : config.store?.backend ?? 'oxigraph-worker',
    acceptStoreReset: process.env.DKG_ACCEPT_STORE_RESET === '1',
    log,
  });
  if (backendSwitch.aborted) {
    process.exit(1);
  }

  // Detect a network switch (config.networkConfig repointed at a different
  // network on an existing data dir). The store still holds the previous
  // network's chain-derived state, which is meaningless on the new chain —
  // and chainResetWipe won't catch it (mainnet overlays ship no
  // chainResetMarker). Abort unless DKG_ACCEPT_NETWORK_SWITCH=1. Compare the
  // RESOLVED name so a legacy config (no networkConfig) is treated as its
  // 'testnet' fallback and never spuriously trips on a normal restart.
  const networkSwitch = detectNetworkSwitch({
    dataDir: dkgDir(),
    currentNetworkConfig: selectedNetworkConfig,
    acceptNetworkSwitch: process.env.DKG_ACCEPT_NETWORK_SWITCH === '1',
    log,
  });
  if (networkSwitch.aborted) {
    process.exit(1);
  }

  exitOnStoreConfigErrors(config, log);

  // Managed local Oxigraph server (`store.backend: 'oxigraph-server'`,
  // Release 2 opt-in). Fetch/verify the pinned binary, spawn a loopback
  // `oxigraph serve` child, and expose a runtime `sparql-http` view (without
  // mutating persisted `config.store`) so every downstream step
  // (config validation, health check, identity tag, chain-reset wipe,
  // the adapter) reuses the existing external-backend path unchanged.
  // Runs AFTER detectBackendSwitch (which persisted the raw
  // 'oxigraph-server' value) and BEFORE exitOnStoreConfigErrors so the
  // normalised config is what gets validated and probed.
  let managedOxigraph: OxigraphServerHandle | null = null;
  let managed: Awaited<ReturnType<typeof startManagedOxigraph>> = null;
  try {
    managed = await startManagedOxigraph({ config, dataDir: dkgDir(), log });
    if (managed) {
      managedOxigraph = managed.handle;
      // Every remaining fatal boot path (config validation, store health
      // check, identity mismatch, later failures) calls process.exit(),
      // which bypasses the graceful shutdown hook. Register a synchronous
      // best-effort kill so none of them orphan the spawned server.
      process.once('exit', () => managedOxigraph?.killSync());
      log(`Managed Oxigraph server backing store: ${managed.handle.queryEndpoint}`);
    }
  } catch (err) {
    log(
      `[STORE] failed to start managed Oxigraph server: ${(err as Error).message}\n` +
        `Fix the cause, or switch \`store.backend\` to oxigraph-worker (embedded) or ` +
        `sparql-http (operator-managed endpoint) in ~/.dkg/config.json.`,
    );
    process.exit(1);
  }

  // Runtime store view for the managed Oxigraph server. We deliberately do
  // NOT mutate `config.store` to the loopback `sparql-http` shape: `config`
  // is the persisted/operator-facing object, and every later
  // `saveConfig(config)` would otherwise write the ephemeral loopback
  // endpoints to disk (breaking the next boot, which would no longer spawn
  // the managed server) and `/api/status` would report `sparql-http` instead
  // of the configured `oxigraph-server`. Instead the boot steps that talk to
  // the live store (validation, reachability, identity, chain-reset wipe, the
  // agent) read these runtime values, while `config` keeps `oxigraph-server`.
  // For the directory-backed blob/snapshot stores we use the managed
  // defaults (the rewritten sparql-http backend has no `options.path` to
  // infer a directory from, unlike the local Oxigraph backend).
  // A store section that holds only settings (no backend) keeps the default store.
  const runtimeStore = managed?.storeConfig ?? (config.store?.backend ? config.store : undefined);
  const runtimeLargeLiteralStorage =
    managed?.largeLiteralStorage ?? config.largeLiteralStorage;
  const runtimeSnapshotStorage =
    managed?.sharedMemoryPublicSnapshotStorage ?? config.sharedMemoryPublicSnapshotStorage;
  // Config view used only for the boot-time store validation/health steps
  // below: same as `config` but with the runtime store/blob/snapshot values
  // swapped in, so a managed config validates against what actually runs.
  const runtimeStoreConfig: DkgConfig = managed
    ? {
        ...config,
        store: runtimeStore
          ? {
              backend: runtimeStore.backend,
              options: runtimeStore.options,
              graphSetIndex: runtimeStore.graphSetIndex,
            }
          : undefined,
        largeLiteralStorage: runtimeLargeLiteralStorage,
        sharedMemoryPublicSnapshotStorage: runtimeSnapshotStorage,
      }
    : config;

  // Native journals are deployment-bound by the completion record and fresh authority.
  // A chain reset must fail that binding, never wipe or reuse a checkpoint implicitly.
  if (checkpointMode) await bindCheckpointNetwork(dkgDir(), checkpointMode, {
    networkId, networkConfig: selectedNetworkConfig, chainResetMarker: network?.chainResetMarker,
  });
  if (!checkpointMode) await runPreAgentStoreBootSteps({
    managedOxigraph, runtimeStore, runtimeStoreConfig,
    dataDir: dkgDir(), chainResetMarker: network?.chainResetMarker,
    randomSamplingWalPath: config.randomSampling?.walPath,
    nodeName: config.name, log, signal: startupStop.signal,
  });

  // Operational keys from ~/.dkg/wallets.json, or an external signer (chain.signer).
  let evmSigning: DaemonEvmSigning;
  try {
    evmSigning = await resolveDaemonEvmSigning({ config, chainType: chainBase?.type, dataDir: dkgDir(), log });
  } catch (err) {
    log(`FATAL: ${err instanceof Error ? err.message : String(err)}`);
    // A detached worker logs to daemon.log only: write the reason before exiting.
    await daemonLogFileWriter.flush().catch(() => {});
    process.exit(1);
  }

  // Field-level merge of CLI config + network/<env>.json#chain.
  // Operators can override individual fields (e.g. just rpcUrl) without
  // restating the rest; missing fields fall back to the network defaults.
  // The composition root creates exactly one budget plus direct-route usage
  // tracker, and derives every adapter/route capability from that object.
  const daemonRpcRuntime = createDaemonRpcRuntime(chainBase);
  const rpcRequestGovernor = daemonRpcRuntime?.governor;
  const runtimeEvmChainConfig = daemonRpcRuntime?.chainConfig;

  // PR3 / RC11 — operator-visible WARN when the node is going to talk
  // to the chain through a known-public, rate-limited JSON-RPC
  // endpoint that it inherited from the network defaults. The dzudza
  // failure (Sun 20:42 UTC) traced to a `-32016 over rate limit`
  // error on the public Base Sepolia RPC during the V10 ACK
  // pre-flight; without an explicit `chain.rpcUrl` override the
  // operator never noticed they were sharing a budget with the rest
  // of the internet. A startup WARN gives them a single, prominent
  // line in the daemon log instead of waiting for a publish to
  // silently fail. Skip the WARN entirely in mock mode.
  //
  // The "operator overrode it" detection is purposely structural —
  // only an explicit `config.chain.rpcUrl` entry suppresses the
  // warning; an empty `chain` block in config that inherits rpcUrl
  // from network defaults still trips the WARN. That matches the
  // intent: the operator knows about the rpcUrl iff they set it
  // themselves.
  if (chainBase?.type !== 'mock' && chainBase?.rpcUrl) {
    const operatorSetRpc = config.chain?.rpcUrl !== undefined;
    if (!operatorSetRpc && isLikelyPublicRpc(chainBase.rpcUrl)) {
      log(
        `[warn] chain.rpcUrl is using the network-default public endpoint (${chainBase.rpcUrl}). ` +
        `Publishing nodes share a global rate-limit budget on public RPCs and may see ` +
        `ACK pre-flight failures (RpcPreconditionError on eth_chainId, etc.). ` +
        `Set chain.rpcUrl in ~/.dkg/config.json to a private endpoint to avoid this.`,
      );
    }
  }

  // Relay: prefer config.relay, fall back to network testnet.json relays so
  // local nodes connect without having run init or set relay manually.
  // "none" disables relay entirely (used by devnet relay nodes to prevent
  // cross-network leakage into testnet).
  let relayPeers: string[] | undefined;
  let usingNetworkRelays = false;
  if (config.relay === "none") {
    relayPeers = undefined;
    log(
      'Relay disabled (config.relay = "none") — this node will not connect to any relay',
    );
  } else if (config.relay) {
    relayPeers = [config.relay];
  } else if (network?.relays?.length) {
    relayPeers = network.relays;
    usingNetworkRelays = true;
    log(`Using relay(s) from network config (${network.networkName})`);
  }
  const preferredACKPeerIds = resolveACKCandidatePeerIds({
    usingNetworkRelays,
    networkRelays: network?.relays,
  });
  if (preferredACKPeerIds.length > 0) {
    log(
      `ACK candidate peer preference: ${preferredACKPeerIds.length} relay peer(s) from network config (${network?.networkName ?? "unknown"}) ranked first; candidacy is not restricted — all connected peers stay eligible`,
    );
  }

  // rc.9 PR-7 — operator-preferred relays. See `mergePreferredRelays`
  // JSDoc for the merge semantics; this block is just the lifecycle
  // call site + the operator-visible log line.
  if (config.relay !== "none") {
    const result = mergePreferredRelays({
      envValue: process.env.DKG_RELAY_PREFERRED,
      configPreferred: config.preferredRelays,
      networkAndConfigRelays: relayPeers,
    });
    if (result.preferredCount > 0) {
      relayPeers = result.relayPeers;
      log(
        `Preferred relays (rc.9 PR-7): ${result.preferredCount} operator-supplied multiaddr(s) prepended (sources: ${result.envCount} from --relay-preferred, ${result.configCount} from config.preferredRelays). Effective relayPeers count: ${relayPeers.length}.`,
      );
    }
  }

  // Transport-level network isolation: the node refuses to dial, store or
  // accept the relays of every OTHER bundled network (testnet refuses mainnet
  // relays exactly as mainnet refuses testnet ones). Our own effective
  // relayPeers are kept off this static list; one that fails the identity
  // proof is still refused like any other peer. The operator kill switch
  // turns the whole transport layer off; network admission still rejects
  // foreign peers.
  const otherNetworkRelays = networkPeerIsolationEnabled
    ? resolveOtherNetworkRelays({
        activeNetworkName: selectedNetworkConfig,
        activeNetwork: network,
        localRelayPeers: relayPeers,
      })
    : { relays: [], networkNames: [] };
  if (!networkPeerIsolationEnabled) {
    log(
      "Network isolation: transport-level peer isolation disabled (networkPeerIsolationEnabled=false or DKG_NETWORK_PEER_ISOLATION_ENABLED=0); other DKG networks' peers are rejected by network admission only",
    );
  } else if (otherNetworkRelays.relays.length > 0) {
    log(
      `Network isolation: refusing connections to ${otherNetworkRelays.relays.length} relay peer(s) of other DKG networks (${otherNetworkRelays.networkNames.join(", ")})`,
    );
  }

  if (
    !relayPeers?.length &&
    !config.bootstrapPeers?.length &&
    config.relay !== "none"
  ) {
    log(
      'No relay or bootstrap peers configured. Set "relay" or "bootstrapPeers" in ~/.dkg/config.json or run from repo so network/testnet.json is found.',
    );
  }
  // An Edge with public relays is on a public network, where LAN and VPN
  // addresses, its own and its peers', reach nobody.
  const publicAddressesOnly = resolvePublicAddressesOnly({ lanAddressesEnabled, role, relayPeers });
  if (publicAddressesOnly) {
    log(
      `Addresses: ${config.announceAddresses?.length ? '' : 'announcing public and relay addresses only; '}a peer that announces no public address is reached over its open relay circuit (set lanAddressesEnabled for a LAN or VPN deployment)`,
    );
  }

  const mockIdentityId = chainBase?.type === 'mock' && chainBase.mockIdentityId != null
    ? BigInt(chainBase.mockIdentityId)
    : undefined;
  const mockChainAdapter = chainBase?.type === 'mock'
    ? (() => {
        const signerAddress = evmSigning.addresses.wallets[0]?.address;
        const adapter = new MockChainAdapter(chainBase.chainId ?? 'mock:31337', signerAddress);
        if (signerAddress && mockIdentityId != null) {
          adapter.seedIdentity(signerAddress, mockIdentityId);
        }
        return adapter;
      })()
    : undefined;

  const dashDb = new DashboardDB({ dataDir: dkgDir() });
  const snapshotPageIndexStore = new SqliteSnapshotPageIndexStore(dashDb);
  const chainCursorScope = chainBase?.type === 'mock'
    ? (chainBase.chainId ?? 'mock:31337')
    : chainBase?.hubAddress
      ? buildEvmDeploymentId({
          chainId: chainBase.chainId ?? 'evm:31337',
          hubAddress: chainBase.hubAddress,
        })
      : chainBase?.chainId
        ? `${chainBase.chainId}:hub=none`
        : 'none:hub=none';

  if (role === 'core' && serveRelay && config.core?.allowDegradedRelay === false) {
    const hostInterfaces = Object.values(osModule.networkInterfaces())
      .flat()
      .filter((i): i is NetworkInterfaceInfo => i !== undefined);
    const prereq = checkCoreRelayPrereqs({
      listenAddresses: [`/ip4/0.0.0.0/tcp/${config.listenPort ?? 0}`],
      hostInterfaces,
      announceAddresses: config.announceAddresses ?? [],
      nodeRole: 'core',
    });
    if (prereq.looksDegraded) {
      log(
        `[CORE-PREREQ] FATAL before libp2p start: this Core node looks degraded as a relay. ` +
          `reasons: ${prereq.reasons.join('; ')}. ` +
          `non-routable addresses: ${prereq.nonRoutableAddresses
            .map((a) => `${a.addr} (${a.class})`)
            .join(', ')}. ` +
          `Set core.allowDegradedRelay: true to downgrade this to a warning.`,
      );
      try {
        dashDb.close();
      } catch (err: any) {
        log(`Core prereq fatal DB close error: ${err?.message ?? String(err)}`);
      }
      await removeOwnedDaemonRuntimeState().catch(() => {});
      process.exit(1);
      return;
    }
  }

  // Protocol persistence: the Universal Messenger substrate stores, sync and
  // changelog cursors, chain cursors, the chain-event log, authority stores and
  // the KA-number sequence. They live in `@origintrail-official/dkg-node-store`
  // and are composed over the shared DashboardDB handle in `protocol-persistence.ts`.
  const protocolStores = createProtocolStores(dashDb, {
    chainCursorScope,
    changelogEnabled: Boolean(config.store?.changelog),
  });
  // OT-RFC-43 Option-1 deterministic KA identity (B2 allocator core): the
  // off-chain allocator over the durable per-author KA-number sequence.
  const kaNumberAllocator = new KaNumberAllocator(protocolStores.kaNumberStore);

  // Mint managed authority only after the complete agent config has been
  // assembled. Passing the start-up result through an ordinary object literal
  // would intentionally strip its non-enumerable runtime authority.
  const agentStoreConfig = buildAgentRuntimeStoreConfig({
    runtimeStore,
    managedStore: managed?.storeConfig,
    changelogEnabled: Boolean(config.store?.changelog),
    changelogEraGuard: protocolStores.changelogEraGuard,
    // Only a written `query` section is carried, so a node without one builds its stores exactly as before. A node
    // that starts from a public checkpoint gets its store from the checkpoint.
    readGraphs: config.query === undefined || checkpointMode ? undefined : readGraphStoreSettings(queryConfig),
    dataDir: dkgDir(),
    graphCatalog,
  });

  // Snapshot the admission budget before agent startup. Both paths stamp the same value.
  const maxRetries: AsyncLiftPublisherConfig['maxRetries'] = config.publisher?.maxRetries;
  const agentConfig: DKGAgentConfig = {
    ...buildCoreChainCacheConfig({ enabled: config.DKG_Core_chain_cache, role,
      networkName: selectedNetworkConfig, networkId, chain: chainBase, admission: rpcRequestGovernor }),
    kaNumberAllocator,
    name: config.name,
    genesisId: network?.genesisId,
    networkIdentity: {
      genesisId: network?.genesisId,
      networkId,
      chainId: chainBase?.chainId,
      networkConfigName: selectedNetworkConfig,
    },
    framework: "DKG",
    listenPort: config.listenPort,
    dataDir: dkgDir(),
    bootstrapPeers: config.bootstrapPeers,
    relayPeers,
    // Only the network file's relays seed an edge without `authorityIndex`:
    // `relayPeers` may carry operator transport relays, which never become
    // snapshot trust, and `relay: "none"` means no relay is contacted at all.
    networkRelays: config.relay === "none" ? [] : network?.relays ?? [],
    otherNetworkRelays: otherNetworkRelays.relays,
    networkPeerIsolation: networkPeerIsolationEnabled,
    preferredACKPeerIds: preferredACKPeerIds.length > 0 ? preferredACKPeerIds : undefined,
    announceAddresses: config.announceAddresses,
    publicAddressesOnly,
    nodeRole: role,
    authorityIndex,
    enableRelayServer: serveRelay,
    relayServerCapacity: config.relayServerCapacity,
    relayReservationCount: config.relayReservationCount,
    logging: config.logging,
    // `dkg/<semver>` convention: broadcast our release on every libp2p
    // identify exchange so remote operators can answer "which DKG
    // release is each peer running?" via /api/peer-info instead of
    // having to guess from contract registrations. Travels the wire
    // as libp2p's `AgentVersion` PB field (their naming, not ours).
    nodeVersion: `dkg/${nodeVersion}`,
    ...pickNetworkTunables(config.network ?? {}),
    agentProfileHeartbeatMs: config.network?.agentProfileHeartbeatMs,
    syncContextGraphs: syncContextGraphs,
    // Forward the structurally validated resolved snapshot. The agent consumes exactly the
    // same precedence/fallback decision used for sync scope and status.
    rfc64CatalogActivations,
    maxRehydratedContextGraphSubscriptions: config.maxRehydratedContextGraphSubscriptions,
    contextGraphSubscriptionRehydrationEnabled,
    // OT-RFC-38 LU-6 / OT-RFC-49 WS-A — plumb the host-mode block (eviction
    // tiers, discovery rate limits, and the `stripCiphertext` private-ciphertext
    // strip kill-switch) from config.json. Without this forward the whole
    // `swmHostMode` config is inert and only in-agent defaults apply, so an
    // operator could not toggle the strip via config (the rung-1 inert-flag bug).
    swmHostMode: config.swmHostMode,
    // OT-RFC-59 changelog intent and its durable era guard are already folded
    // into this final store config. Managed Oxigraph retains its opaque runtime
    // authority through the agent's actual createTripleStore boundary.
    storeConfig: agentStoreConfig,
    largeLiteralStorage: runtimeLargeLiteralStorage,
    sharedMemoryPublicSnapshotStorage: runtimeSnapshotStorage,
    publicSnapshotStoreFactory: store => createPublicSnapshotStore(
      dkgDir(), { sharedMemoryPublicSnapshotStorage: runtimeSnapshotStorage },
      { pageIndexStore: snapshotPageIndexStore, log, store },
    ),
    syncSharedMemoryOnConnect: config.syncSharedMemoryOnConnect,
    syncReconcilerEnabled: config.syncReconcilerEnabled,
    vmReconcilerEnabled: config.vmReconcilerEnabled,
    syncReconcilerIntervalMs: config.syncReconcilerIntervalMs,
    syncStalenessThresholdMs: config.syncStalenessThresholdMs,
    syncBackoffBaseMs: config.syncBackoffBaseMs,
    syncBackoffMaxMs: config.syncBackoffMaxMs,
    syncBackoffJitter: config.syncBackoffJitter,
    syncOnConnectEnabled: config.syncOnConnectEnabled,
    syncSystemContextGraphsOnConnect: config.syncSystemContextGraphsOnConnect,
    onDemandAgentsPhonebook: config.onDemandAgentsPhonebook,
    durableSyncEnabled: config.durableSyncEnabled,
    syncGlobalMaxInflight: config.syncGlobalMaxInflight,
    syncGlobalLimit: config.syncGlobalLimit,
    syncGlobalQueueLimit: config.syncGlobalQueueLimit,
    syncAdmission: config.syncAdmission,
    syncResponderSnapshotLimits: config.syncResponderSnapshotLimits,
    preparedContentCache: config.preparedContentCache,
    syncContextGraphPriorities: config.syncContextGraphPriorities,
    storageAckHandlerDeadlineMs: config.storageAckHandlerDeadlineMs,
    swmAwaitCuratorAck: config.swmAwaitCuratorAck,
    publisherMaxRetries: maxRetries,
    syncAgentsMeta: resolveSyncAgentsMeta(config.syncAgentsMeta, process.env.DKG_SYNC_AGENTS_META),
    // The agent's write-preflight policy: how long sharing stays off after a policy write of unknown outcome (0 = strict).
    writePreflightUnresolvedWriteWindowMs: writePreflightCoalescing.unresolvedWriteWindowMs,
    queryAccess: config.queryAccess,
    chainAdapter: mockChainAdapter,
    // Only forward chain to the agent when both required fields resolved.
    // resolveChainConfig() may return a partial block if neither config nor
    // network supplies one of them; the agent expects rpcUrl + hubAddress.
    chainConfig: runtimeEvmChainConfig ? { ...runtimeEvmChainConfig, ...evmSigning.chainSigning } : undefined,
    authorSigners: evmSigning.authorSigners,
    nodeHeldAuthor: evmSigning.nodeHeldAuthor,
    sharedMemoryTtlMs: resolveSharedMemoryTtlMs(config),
    // RFC ka-metadata-trim P3.3 — lifecycle PROV event writes (default true).
    metadataProvenanceEvents: config.metadata?.provenanceEvents,
    randomSamplingWalPath: config.randomSampling?.walPath,
    randomSamplingTickIntervalMs: config.randomSampling?.tickIntervalMs,
    randomSamplingUseWorkerThread: config.randomSampling?.useWorkerThread,
    storageAckTiming,
    syncCheckpointStore: protocolStores.syncCheckpointStore,
    changelogCursorStore: protocolStores.changelogCursorStore,
    chainEventCursorStore: protocolStores.chainEventCursorStore,
    contextGraphRegistryScanCursorStore: protocolStores.contextGraphRegistryScanCursorStore,
    contextGraphStorageDiscoveryStore: protocolStores.contextGraphStorageDiscoveryStore,
    localContextGraphAuthorityHistoryStore: protocolStores.localContextGraphAuthorityHistoryStore,
    localContextGraphAuthorityIndexStore: protocolStores.localContextGraphAuthorityIndexStore,
    chainEventLogStore: protocolStores.chainEventLogStore,
    buyerGrantsFile: buyerGrantsFile(join(dkgDir(), 'marketplace')),
    contextGraphSubscriptionStore: {
      loadAll: async () => dashDb.listContextGraphSubscriptions().map((row) => ({
        id: row.context_graph_id,
        name: row.name ?? undefined,
        subscribed: row.subscribed === 1,
        synced: row.synced === 1,
        sharedMemorySynced: row.shared_memory_synced == null ? undefined : row.shared_memory_synced === 1,
        metaSynced: row.meta_synced == null ? undefined : row.meta_synced === 1,
        onChainId: row.on_chain_id ?? undefined,
        onChainHash: row.on_chain_hash ?? undefined,
        lastReconciledOrdinal: row.last_reconciled_ordinal ?? undefined,
        coreHosted: row.core_hosted == null ? undefined : row.core_hosted === 1,
        syncScoped: row.sync_scoped === 1,
      })),
      load: async (contextGraphId) => {
        const row = dashDb.getContextGraphSubscription(contextGraphId);
        return row ? {
          id: row.context_graph_id,
          name: row.name ?? undefined,
          subscribed: row.subscribed === 1,
          synced: row.synced === 1,
          sharedMemorySynced: row.shared_memory_synced == null ? undefined : row.shared_memory_synced === 1,
          metaSynced: row.meta_synced == null ? undefined : row.meta_synced === 1,
          onChainId: row.on_chain_id ?? undefined,
          onChainHash: row.on_chain_hash ?? undefined,
          lastReconciledOrdinal: row.last_reconciled_ordinal ?? undefined,
          coreHosted: row.core_hosted == null ? undefined : row.core_hosted === 1,
          syncScoped: row.sync_scoped === 1,
        } : null;
      },
      save: async (record) => {
        dashDb.upsertContextGraphSubscription({
          context_graph_id: record.id,
          name: record.name ?? null,
          subscribed: record.subscribed ? 1 : 0,
          synced: record.synced ? 1 : 0,
          shared_memory_synced: record.sharedMemorySynced == null ? null : record.sharedMemorySynced ? 1 : 0,
          meta_synced: record.metaSynced == null ? null : record.metaSynced ? 1 : 0,
          on_chain_id: record.onChainId ?? null,
          on_chain_hash: record.onChainHash ?? null,
          last_reconciled_ordinal: record.lastReconciledOrdinal ?? null,
          core_hosted: record.coreHosted == null ? null : record.coreHosted ? 1 : 0,
          sync_scoped: record.syncScoped ? 1 : 0,
          updated_at: Date.now(),
        });
      },
      delete: async (contextGraphId) => {
        dashDb.deleteContextGraphSubscription(contextGraphId);
      },
    },
    selectedVmReconcileCursorStore: {
      loadSelectedVmReconcileCursor: async (
        deploymentId,
        contextGraphId,
        onChainContextGraphId,
      ) => {
        const row = dashDb.getSelectedVmReconcileCursor(
          deploymentId,
          contextGraphId,
          onChainContextGraphId,
        );
        return row ? {
          deploymentId: row.deployment_id,
          contextGraphId: row.context_graph_id,
          onChainContextGraphId: row.on_chain_context_graph_id,
          nameHash: row.name_hash,
          watermark: row.watermark,
        } : null;
      },
      saveSelectedVmReconcileCursor: async (record) => {
        dashDb.upsertSelectedVmReconcileCursor({
          deployment_id: record.deploymentId,
          context_graph_id: record.contextGraphId,
          on_chain_context_graph_id: record.onChainContextGraphId,
          name_hash: record.nameHash,
          watermark: record.watermark,
          updated_at: Date.now(),
        });
      },
    },
    contextGraphMembershipStore: {
      loadAll: async () => dashDb.listContextGraphMembers().map((row) => {
        let metadata: Record<string, unknown> | undefined;
        if (row.metadata) {
          try {
            const parsed = JSON.parse(row.metadata) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              metadata = parsed as Record<string, unknown>;
            }
          } catch {
            // Membership identity/status fields remain usable even if an old
            // optional metadata blob is malformed.
          }
        }
        return {
          contextGraphId: row.context_graph_id,
          principalType: row.principal_type,
          principalId: row.principal_id,
          role: row.role ?? undefined,
          status: row.status,
          // Preserve application-specific labels for public custom-store
          // compatibility. The agent's provenance classifier recognizes only
          // its two trusted local-origin literals.
          source: row.source ?? undefined,
          displayName: row.display_name ?? undefined,
          ...(metadata ? { metadata } : {}),
          firstSeenAt: row.first_seen_at,
          updatedAt: row.updated_at,
        };
      }),
      localOrigins: {
        loadLocalOrigins: async () => dashDb.listLocalContextGraphOrigins().map((row) => ({
          contextGraphId: row.context_graph_id,
          source: row.source,
          createdAt: row.created_at,
        })),
        recordLocalOrigin: async (record) => {
          dashDb.recordLocalContextGraphOrigin({
            context_graph_id: record.contextGraphId,
            source: record.source,
            created_at: record.createdAt,
          });
        },
      },
      upsert: async (record) => {
        dashDb.upsertContextGraphMember({
          context_graph_id: record.contextGraphId,
          principal_type: record.principalType,
          principal_id: record.principalId,
          role: record.role ?? null,
          status: record.status,
          source: record.source ?? null,
          display_name: record.displayName ?? null,
          metadata: record.metadata ? JSON.stringify(record.metadata) : null,
          first_seen_at: record.firstSeenAt ?? record.updatedAt,
          updated_at: record.updatedAt,
        });
      },
      delete: async (contextGraphId, principalType, principalId) => {
        dashDb.deleteContextGraphMember(contextGraphId, principalType, principalId);
      },
    },
    contextGraphJoinPolicyStore: createContextGraphJoinPolicyStore(dashDb),
    messengerOutboxDrain: config.messengerOutboxDrain,
    messengerStores: {
      idempotencyStore: protocolStores.messengerStores.idempotencyStore,
      outboxStore: protocolStores.messengerStores.outboxStore,
    },
    // Phase F — persist chain-driven VM reconciliation telemetry so the
    // /ui/observability Replication tab can aggregate it. Best-effort: a
    // failed insert must never disrupt reconciliation, and the agent already
    // guards the sink call in a try/catch.
    onReplicationEvent: (event) => {
      dashDb.insertReplicationEvent({
        ts: event.ts,
        context_graph_id: event.contextGraphId,
        on_chain_cg_id: event.onChainCgId ?? null,
        action: event.action,
        ual: event.ual ?? null,
        ordinal: event.ordinal ?? null,
        ka_id: event.kaId ?? null,
        from_watermark: event.fromWatermark ?? null,
        to_watermark: event.toWatermark ?? null,
        head: event.head ?? null,
        reconciled: event.reconciled ?? null,
        pending: event.pending ?? null,
        detail: event.detail ?? null,
      });
    },
  };
  // The agent plans again from this same config, so the startup line always
  // describes the authority-index policy the node runs.
  const authorityIndexPlan = planAuthorityIndexBootstrap(agentConfig);
  if (authorityIndexPlan.source === 'local-history' && authorityIndexPlan.skipReason !== undefined) {
    log(
      `[info] [authority-index] network-relay default skipped: ${authorityIndexPlan.skipReason}; `
      + 'using local history',
    );
  }
  log(formatAuthorityIndexStartupLine(authorityIndexPlan));
  const promoteQueuePolicy = resolveDaemonPromoteQueueConfig(config.promoteQueue);
  // Before anything listens on apiHost: the public-checkpoint status server and the API both do.
  for (const warning of apiExposureWarnings(config)) log(`WARNING: ${warning}`);
  let checkpointAgent: DKGAgent | undefined;
  if (checkpointMode) {
    checkpointStartup = new PublicCheckpointStartup(startupStop.run);
    log(`[bootstrap] ${checkpointMode === 'fresh' ? 'Preparing verified public data' : 'Opening retained native journal'}`);
    checkpointAgent = await checkpointStartup.open(agentConfig, config.publicSnapshotBootstrap!, checkpointMode,
      config.apiPort, config.apiHost, writeApiPort);
  }
  const creating = checkpointAgent ? Promise.resolve(checkpointAgent) : DKGAgent.create(agentConfig);
  let agentStarting = false;
  startupStop.cleanup = async () => {
    // `create`, and `start` until the network is up, can be in the middle of a migration, and `stop` does nothing
    // for an agent then. So neither is cut off before the shutdown deadline. The rest of `start` is not waited
    // for: it begins with dialling the relays one by one, which can take longer than that.
    log('[shutdown] Asked to stop while starting: waiting for the agent and its store');
    await creating.then(async (created) => {
      while (agentStarting && !created.node.isStarted) await new Promise((resolve) => { setTimeout(resolve, 50); });
      if (checkpointStartup) return; // It puts its agent away itself, in `cleanupStartup`.
      await created.stop();
      // The store may hold writes that it has not saved, and `stop` closes it only for an agent that has started.
      // Not reached for an agent that did not come to rest.
      await created.store.close();
    }).catch((err: unknown) => {
      log(`[shutdown] Agent cleanup error: ${err instanceof Error ? err.message : String(err)}`);
    });
    await cleanupStartup();
  };
  const agent = await creating;
  await startupStop.settled(); // A stop that came meanwhile is putting this agent away.
  agent.configurePromoteQueue(promoteQueuePolicy);
  const publicSnapshotStore = agent.publicSnapshotStore;

  const publisherLifecycle = createPublisherStartupLifecycle({
    initialState: createInitialPublisherState(config),
    log,
    start: (startupSignal) => startPublisherRuntimeWithOutcome({
      dataDir: dkgDir(),
      config,
      store: agent.store,
      keypair: agent.wallet.keypair,
      chainBase: publisherChainBase,
      // Late-bound: Hub rotation/rebuild clears the owner binding before a
      // replacement exists, and every wallet must observe that gap as a
      // live-fallback signal rather than retain the retired generation.
      chainEventLogBindingSource: () => agent.getChainEventLogBinding(),
      ackTransportFactory: agent.createACKTransportFactory({
        sendTimeoutMs: storageAckTiming.sendTimeoutMs,
        log,
      }),
      publishEncryptionFactory: (publishOptions) => resolveDaemonPublishEncryption(agent, publishOptions),
      knowledgeAssetVmPublishHandler: createKnowledgeAssetVmPublishHandler(agent),
      storageAckCopyCleanup: agent.storageAckCopyCleanup,
      publicSnapshotStore,
      log,
      startupSignal,
      eventBus: agent.eventBus,
    }),
  });
  // Holds the running async-promote worker lifecycle (PR #3 of the
  // async-promote-queue series). Initialised in `startPostApiPublishing`
  // after the API is up so a recoverOnStartup hiccup never blocks boot;
  // torn down in `shutdown` before `agent.stop()` so the queue store is
  // still open when we wait for in-flight promotes to drain.
  let promoteWorkerLifecycle: PromoteWorkerDaemonLifecycle | null = null;
  let daemonRetention: RetentionHandle | null = null;
  let shuttingDown = false;

  const publisherControl = createPublisherControlFromStore(agent.store, {
    publicSnapshotStore,
    maxRetries,
    // GH#2270 — the retry knobs must reach this instance too: it derives the `retryState`
    // the job-detail routes serve. A DORMANT publisher block is deliberately not resolved
    // (a typo there must not stop a node that publishes nothing — the boot gate above skips
    // it for the same reason); with no runtime there is no automatic lane at all, which is
    // exactly what `autoRetryEnabled: false` makes the projection report.
    retryTuning: isPublisherRuntimeEnabled(config.publisher)
      ? resolvePublisherRetryTuning(config.publisher)
      : { autoRetryEnabled: false },
    // GH#2270 follow-up (🔴 3822987482) — admission asks the LIVE runtime whether an automatic
    // exit exists for this job's wallet and operation, instead of inferring "no" from its own
    // deliberately resolver-less wiring. `publisherLifecycle.state` is late-bound (the runtime starts after
    // this instance is built), which is why this is a closure and not a value — the same pattern
    // the RPC-usage drain above already uses.
    chainProofCapableForWallet: createAdmissionRecoveryCapabilityProbe(() => publisherLifecycle.state),
  });
  // #1828 — one-time idempotent backfill of the durable-admission intent index
  // for VM-publish jobs admitted before it existed. Additive-only (RDF set
  // semantics), so it is safe here — before the runner starts — and fail-open so
  // a backfill hiccup never blocks boot. Contract unit-tested in
  // vm-publish-intent-backfill.test.ts.
  await backfillVmPublishIntentIndexOnBoot(publisherControl, log);
  log(`Network: ${networkId.slice(0, 16)}...`);
  if (network) {
    log(
      `Network config: ${network.networkName} (genesis v${network.genesisVersion})`,
    );
  }

  // Inbound chat authorisation (Phase 1 of agent debug chat RFC). Layered
  // on top of the protocol-level Ed25519 signature check that messaging.ts
  // already does — this controls *which* authenticated peers we'll accept
  // chats from, configured via `chat.acl` in the node config. When unset,
  // the legacy "accept all authenticated peers" behaviour is preserved.
  agent.setChatAcl(
    buildChatAcl({
      config: config.chat?.acl,
      dashDb,
      getLocalPeerId: () => agent.peerId,
      log,
    }),
  );

  // GH #462 — skill_request authorization. Default-deny remote skill invocation
  // (any connected peer could otherwise invoke any registered skill). Operators
  // restore open skills with `messaging.openSkills: true`, or allowlist specific
  // peers via `messaging.skillAllowedPeers`.
  {
    const openSkills = config.messaging?.openSkills === true;
    const allowedSkillPeers = new Set(config.messaging?.skillAllowedPeers ?? []);
    agent.setSkillAcl((senderPeerId: string, skillUri: string) => {
      // The semantic handler verifies wallet signatures, then live graph membership
      // for Programs or tenant approval for bound operations. Let only it reach its
      // stronger application-level gate without opening unrelated skills.
      if (
        config.semanticRuntime?.enabled === true
        && skillUri === SEMANTIC_RUNTIME_INBOX_SKILL_IRI
      ) return { accept: true };
      if (openSkills) return { accept: true };
      if (allowedSkillPeers.has(senderPeerId)) return { accept: true };
      return {
        accept: false,
        reason:
          'unauthorized: skill invocation is default-deny for remote peers; ' +
          'set messaging.openSkills or add this peer to messaging.skillAllowedPeers (GH #462)',
      };
    });
  }

  let chatDb: DashboardDB | null = null;
  agent.onChat((text, senderPeerId, _convId, senderContextGraphId, verifiedContextGraphId, messageId) => {
    if (chatDb) {
      // `messageId` is forwarded from the encrypted payload (V11+
      // senders). `insertChatMessage` uses it as the dedup key
      // against the `idx_chat_msgid` partial unique index — same
      // logical message arriving twice on parallel transport paths
      // (the seq=13 class from the May 2026 soak postmortem) gets
      // silently dropped on the second insert. The outcome now governs
      // LOGGING only (ADR-001 removed the bell `chat_message` notification
      // this block used to fire — chat owns its own unread surface):
      //   - `'stored'`  — fresh row written, log normally.
      //   - `'deduped'` — `INSERT OR IGNORE` dropped a duplicate row; log a
      //                   `(deduped)` line and return (operator already saw
      //                   the first one).
      //   - `'failed'`  — `insertChatMessage` threw. We log the failure and
      //                   fall through to the normal CHAT IN log so the
      //                   inbound message is still visible to the operator
      //                   even when persistence failed (the spirit of the
      //                   Codex PR #534 fix, minus the now-removed notify).
      let writeOutcome: 'stored' | 'deduped' | 'failed' = 'failed';
      try {
        const inserted = chatDb.insertChatMessage({
          ts: Date.now(),
          direction: "in",
          peer: senderPeerId,
          text,
          messageId,
        });
        writeOutcome = inserted ? 'stored' : 'deduped';
      } catch (err) {
        log(
          `CHAT IN  [${shortId(senderPeerId)}] chat_messages persistence failed (message still logged below): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      if (writeOutcome === 'deduped') {
        const cgTag = verifiedContextGraphId ? ` cg=${shortId(verifiedContextGraphId)}` : '';
        log(`CHAT IN  [${shortId(senderPeerId)}]${cgTag} (deduped): ${peerTextLine(text)}`);
        return;
      }
      // ADR-001: inbound peer chat no longer produces a bell notification —
      // peer-to-peer chat is a separate surface that owns its own unread
      // state, and these rows aren't CG-scoped. The message itself is still
      // persisted via `insertChatMessage` above; we only drop the
      // bell-pane `chat_message` notification.
    }
    const cgTag = verifiedContextGraphId ? ` cg=${shortId(verifiedContextGraphId)}` : '';
    log(`CHAT IN  [${shortId(senderPeerId)}]${cgTag}: ${peerTextLine(text)}`);
  });

  // Register before network startup: approvals can arrive as soon as the messenger is live.
  registerProjectSyncedReadinessPersistence({
    agent,
    store: dashDb,
    log,
  });
  // Metadata may arrive after subscribe-time readiness attempts finish.
  registerJoinMetadataEmptyVmSettlement({ agent, dashboard: dashDb, log });

  await startupStop.settled(); // Nothing waits for a start that begins after the stop.
  agentStarting = true;
  try {
    await agent.start({ signal: startupStop.signal });
  } finally {
    agentStarting = false;
  }
  await startupStop.settled();
  void recoverApprovedMemberReadinessAtStartup({ agent, dashboard: dashDb, log })
    .catch((error) => log(`[warn] Startup approved-member readiness recovery failed: ${String(error)}`));
  if (checkpointStartup) {
    const coverage = await checkpointStartup.complete();
    log(`[bootstrap] Current public coverage: ${coverage.committed}/${coverage.assets}`);
  }
  const localLlm = createDaemonLocalLlmService({
    dkgHome: dkgDir(), cwd: process.cwd(),
    stderr: (line) => log(`[dkg-mcp] ${line}`),
  });

  // The runtime starts when `semanticRuntime.enabled` is true, or when this
  // node already stored Program configuration. A management request never
  // turns it on; an explicit enabled:false remains the operator's kill switch.
  config.semanticRuntime ??= {};
  type SemanticRuntimeService = Awaited<ReturnType<typeof startDaemonSemanticRuntime>>;
  let semanticRuntimeHost: SemanticRuntimeService = null;
  let semanticRuntimeStarting: Promise<SemanticRuntimeService> | undefined;
  const ensureSemanticRuntime = async (): Promise<SemanticRuntimeService> => {
    if (semanticRuntimeHost) return semanticRuntimeHost;
    if (semanticRuntimeStarting) return semanticRuntimeStarting;
    semanticRuntimeStarting = (async () => {
      const started = await startDaemonSemanticRuntime(config.semanticRuntime, {
        log, dataDirectory: dkgDir(), localLlmProvider: localLlm.programProvider,
      });
      if (started) {
        try { registerSemanticRuntimeInboxSkill(agent, started, config.semanticRuntime, config.llm); }
        catch (error) { await started.stop(); throw error; }
      }
      semanticRuntimeHost = started;
      return started;
    })();
    try { return await semanticRuntimeStarting; }
    finally { semanticRuntimeStarting = undefined; }
  };
  try {
    semanticRuntimeHost = await ensureSemanticRuntime();
  } catch (err) {
    await localLlm.close();
    await semanticRuntimeHost?.stop().catch((stopErr: any) =>
      log(`Semantic runtime startup rollback could not stop runtime: ${stopErr?.message ?? String(stopErr)}`),
    );
    semanticRuntimeHost = null;
    await agent.stop().catch((stopErr: any) =>
      log(`Semantic runtime startup rollback could not stop agent: ${stopErr?.message ?? String(stopErr)}`),
    );
    await managedOxigraph
      ?.stop()
      .catch((stopErr: any) =>
        log(`Semantic runtime startup rollback could not stop managed Oxigraph: ${stopErr?.message ?? String(stopErr)}`),
      );
    try {
      dashDb.close();
    } catch (closeErr: any) {
      log(`Semantic runtime startup rollback could not close dashboard DB: ${closeErr?.message ?? String(closeErr)}`);
    }
    throw new Error(
      `Semantic runtime startup failed: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  // The marketplace (OT-RFC-27), when enabled: the buyer, whose job keeps the standing plan funded, its gateway, and
  // the seller. A part that fails to start is logged and stays off; the node boots on.
  const { marketplace, marketplaceGateway, marketplaceSeller } = await startMarketplace({
    config, network, agent, wallets: evmSigning.addresses.wallets.map((w) => w.address), dataDir: dkgDir(), dashDb, log,
    graphComputer: { runtime: () => semanticRuntimeHost, config: () => config.semanticRuntime },
  });

  // Classify configured graphs before migrating legacy readiness. Explicit
  // local-bootstrap targets receive current provenance here; configured
  // remote targets are subscribed fail-closed so migration cannot mistake a
  // durable membership record for proof that catch-up completed.
  await bootstrapConfiguredContextGraphs({
    agent,
    configuredContextGraphIds: resolveContextGraphs(config),
    networkDefaultContextGraphIds: resolveNetworkDefaultContextGraphs(network),
    localBootstrapContextGraphIds: config.localBootstrapContextGraphs,
    readinessStore: dashDb,
    log,
  });

  checkpointStartup?.assertActive();

  // Rows written before per-plane provenance existed cannot distinguish a
  // complete catch-up from v10.0.6's clean-empty false-ready state. Migrate
  // once before the API becomes available: private/unconfirmed rows retry,
  // while confirmed public rows retain their historical empty-CG semantics.
  // It stays on the critical path so no readiness answer is served from a
  // half-migrated row, and is bounded (per-row deadline plus a pass budget)
  // so a slow chain read cannot hold the API closed.
  await migrateLegacyContextGraphReadiness({
    agent,
    store: dashDb,
    log,
  });

  // Core-only post-start checks (PR-5 NAT-status watcher + PR-3 relay
  // prereq sanity check). Edge nodes skip both — they don't need to be
  // publicly reachable, and reset any stale NAT-status state.
  //
  // PR-5 (#668): AutoNAT-driven boot self-probe. Subscribes to libp2p's
  // self:peer:update event and updates the module-level NAT-status
  // cache that PR-4's /api/status relay block reads. Returns a stop()
  // handle that the shutdown closure MUST call to remove the listener;
  // otherwise a respawn leaks listeners (eventually libp2p logs
  // max-listener warnings).
  //
  // PR-3 (#661): Core-relay capability sanity check. Runs post-start so
  // libp2p has already expanded `0.0.0.0` to per-interface bindings.
  // Strict `allowDegradedRelay: false` operators also get a pre-start
  // pass above so we can refuse before binding sockets. If the node
  // declares itself as a Core (`nodeRole: "core"`) but its
  // actually-bound multiaddrs can't serve inbound traffic (all
  // loopback / RFC1918 / CGNAT / IPv6 ULA — beacon-01 was the
  // canonical Tailscale-only case), surface a structured
  // `[CORE-PREREQ]` log so the operator sees it before any
  // peer-discovery noise scrolls past. Behaviour gated by
  // `config.core.allowDegradedRelay`: `true` (default) is warn-only,
  // `false` is refuse-to-boot. Uses transport listener addresses
  // (`getBoundListenMultiaddrs`) not `libp2p.getMultiaddrs()`: the
  // latter is the advertised self-address set and can include public
  // announce addrs or `/p2p-circuit` reservations.
  let natStatusWatcherStop: (() => void) | null = null;
  if (role === 'core' && serveRelay) {
    const watcher = startNatStatusWatcher({
      node: agent.node.libp2p as unknown as {
        addEventListener(event: 'self:peer:update', h: () => void): void;
        removeEventListener(event: 'self:peer:update', h: () => void): void;
        getMultiaddrs(): Array<{ toString(): string }>;
      },
      onClassification: (status, previous) => {
        log(`[CORE-PREREQ] AutoNAT status transition: ${previous} → ${status}`);
      },
    });
    natStatusWatcherStop = watcher.stop;

    try {
      const resolvedMultiaddrs = getBoundListenMultiaddrs(agent.node.libp2p);
      if (resolvedMultiaddrs === null) {
        log(
          `[CORE-PREREQ] WARNING: could not inspect bound libp2p listener addresses; ` +
            `skipping post-start relay prerequisite verdict.`,
        );
      } else {
        const hostInterfaces = Object.values(osModule.networkInterfaces())
          .flat()
          .filter((i): i is NetworkInterfaceInfo => i !== undefined);
        const prereq = checkCoreRelayPrereqs({
          listenAddresses: resolvedMultiaddrs,
          hostInterfaces,
          announceAddresses: config.announceAddresses ?? [],
          nodeRole: 'core',
        });
        if (prereq.looksDegraded) {
          const allowDegraded = config.core?.allowDegradedRelay !== false;
          const verb = allowDegraded ? 'WARNING' : 'FATAL';
          log(
            `[CORE-PREREQ] ${verb}: this Core node looks degraded as a relay. ` +
              `reasons: ${prereq.reasons.join('; ')}. ` +
              `non-routable addresses: ${prereq.nonRoutableAddresses
                .map((a) => `${a.addr} (${a.class})`)
                .join(', ')}. ` +
              (allowDegraded
                ? `Set core.allowDegradedRelay: false in ~/.dkg/config.json to refuse-to-boot on this state. ` +
                  `See docs/specs/SPEC_RELAY_DISCOVERY.md for the full rationale.`
                : `Refusing to boot. Set core.allowDegradedRelay: true to downgrade this to a warning.`),
          );
          if (!allowDegraded) {
            natStatusWatcherStop?.();
            resetNatStatus();
            await agent.stop().catch((err: any) =>
              log(`Core prereq fatal-stop error: ${err?.message ?? String(err)}`),
            );
            try {
              dashDb.close();
            } catch (err: any) {
              log(`Core prereq fatal DB close error: ${err?.message ?? String(err)}`);
            }
            await removeOwnedDaemonRuntimeState().catch(() => {});
            process.exit(1);
            return;
          }
        } else if (prereq.indeterminate) {
          // Codex (#661#discussion_r3302752893): the DNS-rescue / warn-only
          // path previously fell into the unconditional `OK` branch below
          // and hid the indeterminate verdict the checker had just
          // computed. Surface the reasons so operators see why the prereq
          // sweep neither passed strictly nor failed; the lifecycle
          // continues to boot since this is a soft rescue.
          log(
            `[CORE-PREREQ] INDETERMINATE: ${prereq.publicListenAddresses.length} ` +
              `public-class listen address${prereq.publicListenAddresses.length === 1 ? '' : 'es'} bound. ` +
              `reasons: ${prereq.reasons.join('; ')}.`,
          );
        } else {
          log(
            `[CORE-PREREQ] OK: ${prereq.publicListenAddresses.length} ` +
              `public-class listen address${prereq.publicListenAddresses.length === 1 ? '' : 'es'} bound.`,
          );
        }
      }
    } catch (err) {
      log(
        `[CORE-PREREQ] check failed (continuing boot): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else {
    resetNatStatus();
  }

  const publisherChainBase = runtimeEvmChainConfig;
  const startPostApiPublishing = () => {
    const profileTimer = setTimeout(() => {
      void agent.ensureProfilePublished().catch((err: any) => {
        log(`Agent profile publish failed: ${err?.message ?? String(err)}`);
      });
    }, 0);
    if (profileTimer.unref) profileTimer.unref();

    const promoteWorkerConfig = config.promoteQueue;
    promoteWorkerLifecycle = startPromoteWorkerDaemonLifecycle({
      agent,
      log,
      emitMemoryGraphChanged,
      isShuttingDown: () => shuttingDown,
      enabled: promoteWorkerConfig?.enabled !== false,
      workerConfig: {
        workerConcurrency: promoteWorkerConfig?.workerConcurrency,
        pollIntervalMs: promoteWorkerConfig?.pollIntervalMs,
        heartbeatIntervalMs: promoteWorkerConfig?.heartbeatIntervalMs,
        shutdownTimeoutMs: promoteWorkerConfig?.shutdownTimeoutMs,
        postCommitRecoveryIntervalMs: promoteWorkerConfig?.postCommitRecoveryIntervalMs,
      },
    });
    // Queue retention (off by default) runs only here, in the daemon's admission instance, over each queue's own store object (the share queue's, and `publisherControl`'s).
    daemonRetention = startRetention({ runtime: 'daemon-admission', settings: retentionSettings, agent, publisher: publisherControl, log });

    publisherLifecycle.schedule();
  };

  log(`PeerId: ${agent.peerId}`);
  for (const a of agent.multiaddrs) log(`  ${a}`);

  if (relayPeers?.length) {
    log(
      `Relay: ${relayPeers[0]}${relayPeers.length > 1 ? ` (+${relayPeers.length - 1} more)` : ""}`,
    );
    for (let i = 0; i < 10; i++) {
      await sleep(1000);
      const circuitAddrs = agent.multiaddrs.filter((a) =>
        a.includes("/p2p-circuit/"),
      );
      if (circuitAddrs.length) {
        log(`Circuit reservation granted (${circuitAddrs.length} addresses)`);
        break;
      }
      if (i === 9) log("WARNING: no circuit addresses after 10s");
    }
  }

  // RFC 04 v0.3 / Issue #461 — sync the on-chain `relayCapable` hint
  // flag from the operator's intent (config.relayCapable). Multiaddrs
  // themselves are NOT published here — they go in per-RS-round
  // attestation KCs once submitProofV2 lands (RFC 04 Phase 2).
  // Best-effort and non-blocking: fired on a setTimeout(0) so chain RPC
  // slowness can't delay daemon ready, and agent.publishRelayRegistry()
  // is itself a no-throw (logs+returns on every error path).
  //
  // Pass `config.relayCapable` directly (no `=== true` coercion) so the
  // agent can distinguish three cases (Codex PR #506 fix):
  //   - true      → ensure on-chain flag is true
  //   - false     → ensure on-chain flag is false (clears stale opt-in)
  //   - undefined → don't touch on-chain (preserve manual admin flips)
  const relayRegistryTimer = setTimeout(() => {
    void agent
      .publishRelayRegistry({ relayCapable: config.relayCapable })
      .catch((err: unknown) => {
        log(
          `Relay registry publish failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }, 0);
  if (relayRegistryTimer.unref) relayRegistryTimer.unref();

  // Run an initial chain scan for context graphs we might not know about,
  // then repeat every 30 minutes as a fallback discovery mechanism.
  const runChainDiscoveryScan = createChainDiscoveryScanRunner({
    agent,
    log,
    pageBudget: CHAIN_DISCOVERY_SCAN_PAGE_BUDGET,
    intervalMs: CHAIN_DISCOVERY_SCAN_INTERVAL_MS,
  });
  runChainDiscoveryScan.schedule(15_000);

  // Periodic peer health ping (every 2 minutes)
  const PING_INTERVAL_MS = 2 * 60 * 1000;
  setTimeout(async () => {
    try {
      await agent.pingPeers();
    } catch {
      /* non-critical */
    }
  }, 30_000);
  const pingTimer = setInterval(async () => {
    try {
      await agent.pingPeers();
    } catch {
      /* non-critical */
    }
  }, PING_INTERVAL_MS);
  if (pingTimer.unref) pingTimer.unref();

  // Version check + auto-update. Each mode's gate holds off a per-node random
  // delay between detecting an update and applying it, so a release never
  // restarts the whole fleet in one window (the 2026-07-10 bootstrap-storm
  // trigger); the deadline is persisted under the DKG home, so a restart
  // mid-hold resumes it instead of drawing a fresh hold.
  const autoUpdate = startDaemonAutoUpdate({
    config,
    network,
    isShuttingDown: () => shuttingDown,
    setUpdating: (updating) => { daemonState.isUpdating = updating; },
    log,
    lastUpdateCheck: daemonState.lastUpdateCheck,
    shutdown,
  });

  // --- Dashboard DB + Metrics ---

  chatDb = dashDb;
  log("Dashboard DB initialized at " + join(dkgDir(), "node-ui.db"));

  // Redactor for the copy of each record that LEAVES the node. The local path
  // writes every level to daemon.log, served by the dashboard's /api/node-log.
  const redactForRemote = createLogRedactor(config.telemetry?.logs?.redact);

  // Avoid duplicating routine logs into SQLite on the event loop. Low-volume
  // warning/error records remain available to operation and dashboard views;
  // the controller owns sink attachment plus the one active remote exporter.
  const daemonLogController = startDaemonLogController({
    writeLocalDebug: (record) => {
      daemonLogFileWriter.pushDebug(record);
    },
    insertDiagnosticLog: (record) => dashDb.insertLog(record),
    redact: redactForRemote,
  });

  // Extract the plain value from an RDF typed literal like "6"^^<xsd:integer>
  const metricsSource: MetricsSource = {
    getPeerCount: () =>
      new Set(
        agent.node.libp2p.getConnections().map((c) => c.remotePeer.toString()),
      ).size,
    getDirectPeerCount: () =>
      new Set(
        agent.node.libp2p
          .getConnections()
          .filter((c) => !c.remoteAddr?.toString().includes("/p2p-circuit"))
          .map((c) => c.remotePeer.toString()),
      ).size,
    getRelayedPeerCount: () =>
      new Set(
        agent.node.libp2p
          .getConnections()
          .filter((c) => c.remoteAddr?.toString().includes("/p2p-circuit"))
          .map((c) => c.remotePeer.toString()),
      ).size,
    getMeshPeerCount: () => {
      try {
        return (agent.gossip as any).gossipsub?.getMeshPeers?.()?.length ?? 0;
      } catch {
        return 0;
      }
    },
    getContextGraphCount: async () => {
      const graphUris = await agent.store.listGraphs({
        source: "daemon.metrics.graphInventory",
      });
      const knownContextGraphIds = new Set<string>();
      const subscribedContextGraphs = agent.getSubscribedContextGraphs();
      const shadowContextGraphIds = new Set(
        shadowContextGraphIdsFromMetricSubscriptionCandidates(subscribedContextGraphs.entries()),
      );
      for (const contextGraphId of contextGraphIdsFromMetricSubscriptionCandidates(
        subscribedContextGraphs.entries(),
      )) {
        knownContextGraphIds.add(contextGraphId);
      }
      for (const contextGraphId of contextGraphIdsFromLocalRootMetaGraphs(
        graphUris,
        subscribedContextGraphs.keys(),
      )) {
        if (!shadowContextGraphIds.has(contextGraphId)) knownContextGraphIds.add(contextGraphId);
      }
      const declarationQuery = buildContextGraphDeclarationsSparql(graphUris, knownContextGraphIds);
      const declarationResult = declarationQuery
        ? await agent.store.query(declarationQuery, {
            source: "daemon.metrics.contextGraphDeclarations",
          })
        : null;
      if (declarationResult?.type === "bindings") {
        for (const contextGraphId of contextGraphIdsFromDeclarationBindings(
          declarationResult.bindings as Record<string, string>[],
        )) {
          if (!shadowContextGraphIds.has(contextGraphId)) knownContextGraphIds.add(contextGraphId);
        }
      }
      return countContextGraphsFromGraphUris(graphUris, knownContextGraphIds, shadowContextGraphIds);
    },
    // These getters share one exact, low-frequency reconciled snapshot. Active
    // dashboards therefore do not launch five data-proportional COUNT scans;
    // a cheap ASK liveness probe prevents a cached snapshot from masking a
    // store outage, and failed reconciliation nulls the affected metric fields.
    // The context-graph count
    // avoids the composite context-graph listing enrichment path. It uses the
    // cached store graph inventory plus backed subscription/declaration evidence,
    // then dedupes local layer graphs. It intentionally includes private CG graphs
    // that are backed by local subscription/declaration state.
    // Unscoped reads: after a core-cache snapshot job they count the content
    // outside the core-cache-marked graphs.
    ...createStoreCountMetrics((sparql, options) => agent.query(sparql, options)),
    getStoreBytes: async () => {
      // External SPARQL backends own no local file; `null` is the
      // correct signal here (returning 0 misleads operators into
      // thinking the store is empty). Quad count is exposed on
      // demand via /api/status instead — too expensive to compute
      // on the metrics tick. (RFC 120, plan PR 1 item 2.) A managed
      // oxigraph-server keeps its data in RocksDB (no store.nq), so it
      // takes the same null path via the runtime sparql-http view.
      if (isExternalBackend(runtimeStore?.backend)) {
        return null;
      }
      try {
        const s = await stat(join(dkgDir(), "store.nq"));
        return s.size;
      } catch {
        return 0;
      }
    },
    getRpcLatencyMs: async () => 0,
    isRpcHealthy: async () => true,
    getRelayStats: () => {
      // Returns null on edge nodes (no relay server); the collector
      // tolerates undefined/null and writes the relay_* columns as
      // NULL in that case.
      const stats = agent.node.getRelayStats();
      if (!stats) return null;
      // Strip the unbounded `reservations[]` array — that lives only
      // on the live `/api/relay/stats` route, not in the periodic
      // SQLite snapshot. See RelayStatsSnapshot docstring in
      // metrics-collector.ts for the full rationale.
      return {
        capacity: stats.capacity,
        reservationCount: stats.reservationCount,
        activeCircuits: stats.activeCircuits,
        bytesIn: stats.bytesIn,
        bytesOut: stats.bytesOut,
      };
    },
  };

  // Connected node-UI SSE dashboard clients. Declared here (before the metrics
  // collector) so the presence gate below can consult it; the /api/events
  // handler further down populates it.
  const sseClients = createDaemonSseRegistry();
  const detachedHttpResponses = createDaemonDetachedResponseRegistry();

  // Metrics presence gate (#1066 Item 1): the metric COUNT getters are
  // full-store scans, so the collector skips them when nothing is consuming
  // metrics — no open dashboard SSE stream and no recent /api/metrics[/history]
  // read. Bounds those scans to <=1 per tick under load (instead of one per
  // request) and to zero when idle. Override with DKG_METRICS_ALWAYS_COLLECT=1.
  const metricsPresence = createMetricsPresence({
    sseClientCount: () => sseClients.size,
    alwaysCollect: process.env.DKG_METRICS_ALWAYS_COLLECT === "1",
  });

  let metricsCollector: MetricsCollector | undefined;
  if (metricsCollectorConfig.enabled) {
    metricsCollector = new MetricsCollector(
      dashDb,
      metricsSource,
      dkgDir(),
      () => metricsPresence.hasRecentConsumer(),
    );
    metricsCollector.start();
  }
  log(formatMetricsCollectorStartupLog(metricsCollectorConfig));

  // --- Telemetry: syslog log streaming (opt-in) ---
  const networkKey = network?.networkName?.toLowerCase().includes("testnet")
    ? "testnet"
    : "mainnet";
  const syslogEndpoint = TELEMETRY_ENDPOINTS[networkKey]?.syslog;
  function startLogExporter(
    mode: ActiveLogExporterMode,
  ): DaemonLogExporterStartResult {
    if (mode === 'otlp') {
      const endpoint = resolveOtlpLogEndpoint(config.telemetry, process.env);
      if (!endpoint) {
        return {
          ok: false,
          error: `OTLP log export is not configured for ${networkKey} (set config.telemetry.logs.endpoint or OTEL_EXPORTER_OTLP_ENDPOINT)`,
        };
      }
      const minLevel = config.telemetry?.logs?.level ?? "info";
      const result = daemonLogController.startExporter(mode, () => {
        const worker = new OtlpLogWorker({
          endpoint,
          token: config.telemetry?.logs?.token,
          network: networkKey,
          peerId: agent.peerId,
          nodeName: config.name,
          version: nodeVersion,
          commit: nodeCommit,
          role: config.nodeRole ?? "edge",
          chainId: config.chain?.chainId,
          minLevel,
          bufferMaxEntries: config.telemetry?.logs?.bufferMaxEntries,
          onError: (m) => log(`Telemetry(OTLP): ${m}`),
        });
        worker.start();
        return {
          shipper: worker,
          shutdown: () => worker.shutdown(),
        };
      });
      if (result.ok && result.started) {
        log(`Telemetry: OTLP log export enabled → ${endpoint} (level ≥ ${minLevel})`);
      }
      return result;
    }

    if (!syslogEndpoint || !syslogEndpoint.port) {
      return {
        ok: false,
        error: `Telemetry streaming is not available for ${networkKey} (no syslog endpoint configured)`,
      };
    }
    const autoUpdateEnabled = daemonState.autoUpdateEnabled;
    const result = daemonLogController.startExporter(mode, () => {
      const worker = new LogPushWorker({
        host: syslogEndpoint.host,
        port: syslogEndpoint.port,
        peerId: agent.peerId,
        network: networkKey,
        nodeName: config.name,
        version: nodeVersion,
        commit: nodeCommit,
        role: config.nodeRole ?? "edge",
        autoUpdate: autoUpdateEnabled,
        versionStatus: () => resolveUpdateTelemetryVersionStatus({
          autoUpdateEnabled,
          isUpdating: daemonState.isUpdating,
          lastUpdateCheck: daemonState.lastUpdateCheck,
        }),
      });
      worker.start();
      return {
        shipper: worker,
        shutdown: async () => worker.stop(),
      };
    });
    if (result.ok && result.started) {
      log(
        `Telemetry: log streaming enabled → ${syslogEndpoint.host}:${syslogEndpoint.port}`,
      );
    }
    return result;
  }

  async function stopLogExporter(): Promise<void> {
    const mode = await daemonLogController.stopExporter();
    if (!mode) return;
    log(mode === 'otlp'
      ? "Telemetry: OTLP log export disabled"
      : "Telemetry: log streaming disabled");
  }

  // OTel traces/metrics and the selected log exporter share one production
  // adapter. Boot, runtime settings changes, and shutdown all traverse it.
  const telemetrySignals = createDaemonTelemetryLifecycle({
    config,
    resource: {
      serviceName: "dkg-node",
      serviceVersion: nodeVersion,
      serviceInstanceId: config.name,
      network: networkKey,
      peerId: agent.peerId,
      nodeName: config.name,
      nodeRole: config.nodeRole ?? "edge",
      commit: nodeCommit,
      chainId: config.chain?.chainId,
    },
    initOtel: initTelemetry,
    shutdownOtel: shutdownTelemetry,
    startLogExporter,
    stopLogExporter,
    log,
  });

  const telemetryRuntime = createTelemetryRuntime({
    config,
    persist: saveConfig,
    signals: telemetrySignals,
    onBootStartFailure: (error) => {
      // Boot remains best-effort per signal: a failed log shipper must not
      // disable independently registered traces/metrics or rewrite config.
      log(`Telemetry: log exporter not started — ${error} (traces/metrics unaffected)`);
    },
  });

  // Daemon shutdown additionally detaches the Logger sink. Runtime telemetry
  // disable keeps the sink attached so warn/error diagnostics still persist.
  async function stopDaemonLogging(): Promise<void> {
    // Detach synchronously, then flush the shared file lifecycle through a
    // serialized barrier. The tee remains active for later teardown messages;
    // final shutdown detaches it and closes the writer after all producers stop.
    daemonLogController.detachSink();
    await Promise.all([
      telemetryRuntime.shutdown(),
      daemonLogFileWriter.flush(),
    ]);
  }

  await telemetryRuntime.startConfiguredBestEffort();
  backpressureMonitor.start();
  // Main-thread stall gauge: `/api/status` → `eventLoopDelay`, plus one
  // rate-limited warning line when a window's max passes 2 s.
  const eventLoopDelayMonitor = startEventLoopDelayMonitor({ log });
  // Route/plugin code gets the reading only, never `stop()`.
  const eventLoopDelayView: EventLoopDelayView = Object.freeze({
    snapshot: () => eventLoopDelayMonitor.snapshot(),
  });

  const PRUNE_INTERVAL_MS = 6 * 60 * 60_000; // 6 hours
  // In short slices between other work; it never rewrites node-ui.db.
  const pruneTimer = startDashboardRetentionPruner({ dashDb, intervalMs: PRUNE_INTERVAL_MS });
  // daemon.log rotates to numbered files and keeps 72 hours within a size cap
  // (log-rotation.ts), checked every 10 minutes between the writer's appends.
  const daemonLogRotationChecks = startDaemonLogRotationChecks({
    rotate: daemonLogFileWriter.rotate,
    log,
  });
  // Memory, store lanes and sync slots, one `resource_usage` line every 5 minutes.
  const resourceUsageLog = startResourceUsageLog();
  // Is sync catching up or stuck? One `sync_progress` line every 5 minutes while sync has something to report.
  const syncProgressLog = startSyncProgressLog({ since: startedAt, graphsRecovering: () => agent.countRecoveringContextGraphs() });
  // How the async share and publish queues are doing, one `async_admission_usage` line every 5 minutes.
  const asyncAdmissionUsageLog = startAsyncAdmissionUsageLog({
    readDepth: (signal) => readAsyncQueueDepth(agent.store, signal),
    shareWorkerCounters: () => promoteWorkerLifecycle?.getSupervisor()?.getCounters() ?? null,
    retention: () => daemonRetention?.usage() ?? [],
  });

  // A time window cannot bound a same-day compatibility-log storm. This
  // independent maintenance helper enforces only the published count cap;
  // it never guesses whether an ambiguous historical row came from the daemon.
  const logVolumePruner = startDashboardLogVolumePruner({
    dashDb,
    log,
    intervals: { steadyIntervalMs: PRUNE_INTERVAL_MS },
  });

  // RPC usage telemetry — the "RPC credit burn" signal (incident: a node spent
  // ~$200 of RPC credits in a day with nothing measuring it). The whole
  // Wiring only (scheduling/format live in rpc-usage-log.ts, unit-tested).
  // The composite source merges EVERY drainable this process owns: the agent
  // (its chain adapter) plus the async-publisher runtime's per-wallet
  // adapters — `publisherLifecycle.state` is late-bound, so read the live runtime at
  // each drain. chainId is the EFFECTIVE one (chainBase resolves field-level
  // inheritance; config.chain?.chainId alone is undefined for configs that
  // override only rpcUrl).
  const rpcUsageLogger = new Logger("chain-rpc");
  const rpcUsageTelemetry = startRpcUsageTelemetry({
    source: createDaemonRpcTelemetrySource([
      () => agent.drainRpcUsage(),
      () => publisherLifecycle.state.runtime?.drainRpcUsage(),
      () => daemonRpcRuntime?.drainRouteRpcUsage(),
    ], rpcRequestGovernor),
    emit: (line) => rpcUsageLogger.info(createOperationContext("system"), line),
    chainId: chainBase?.chainId ?? config.chain?.chainId,
  });

  const tracker = new OperationTracker(dashDb);

  // Track peer connections
  agent.eventBus.on(DKGEvent.CONNECTION_OPEN, (data: any) => {
    const ctx = createOperationContext("connect");
    tracker.start(ctx, { peerId: data.peerId });
    tracker.complete(ctx, {
      details: { transport: data.transport, direction: data.direction },
    });
  });

  // ADR-001 (notifications-pane redesign): peer connect/disconnect no longer
  // produce bell notifications — pure transport churn that dominated the
  // pane for graphs the user has nothing to do with. Connection telemetry is
  // unaffected: the CONNECTION_OPEN handler above still records it via
  // `tracker`. We drop the PEER_CONNECTED / PEER_DISCONNECTED notification
  // emitters entirely (clean cut, no `category` compat flag).

  // Track publishes via KC_PUBLISHED event (covers GossipSub-received publishes)
  agent.eventBus.on(DKGEvent.KC_PUBLISHED, (data: any) => {
    trackPublishedOperation(tracker, data);
    try {
      // ADR-001: the raw `kc_published` bell notification is removed — it
      // fired for ANY CG overheard on gossip (not just the user's), the
      // dominant pane noise. Live graph refresh below is unaffected.
      // (ADR-002/A3 layers a MEMBERSHIP-GATED, remote-only `assertion_activity`
      // emitter on top of this handler as the legitimate scoped replacement.)
      if (data.contextGraphId) {
        emitMemoryGraphChanged({
          contextGraphId: data.contextGraphId,
          layers: ["vm"],
          ...(typeof data.subGraphName === "string" ? { subGraphName: data.subGraphName } : {}),
          operation: "knowledge_collection_published",
          source: "gossipsub",
          counts: {
            triples: typeof data.tripleCount === "number" ? data.tripleCount : undefined,
          },
        });
        // ADR-002 / CR-2: cross-node `published` activity for a collaborator's
        // publish. REMOTE-ONLY — gate on `data.from` (the gossip payload's
        // sender peer id, set ONLY on gossipsub-received publishes by
        // publish-handler.ts; the LOCAL publisher emit carries no `from`).
        // This prevents double-counting: a local publish is recorded by
        // routes/memory.ts, a remote one here. Membership-gated so we only
        // record activity for CGs this node is actually involved in (not
        // every CG overheard on gossip — the dominant noise ADR-001 removed).
        const remotePublisherPeer =
          typeof data.from === "string" && data.from.length > 0 ? data.from : undefined;
        if (remotePublisherPeer && localNodeInvolvedInContextGraph(dashDb, data.contextGraphId)) {
          recordAssertionActivity(dashDb, {
            contextGraphId: data.contextGraphId,
            kind: "published",
            actorAgentAddress: remotePublisherPeer,
            ...(typeof data.subGraphName === "string" ? { subGraphName: data.subGraphName } : {}),
            ...(typeof data.tripleCount === "number" ? { tripleCount: data.tripleCount } : {}),
          });
          emitNotification({ contextGraphId: data.contextGraphId, type: "assertion_activity" });
        }
      }
    } catch {
      /* never crash */
    }
  });

  // Track remote KA updates (gossipsub-received only — local updates are
  // already tracked by the /api/update route with full phase/tx context)
  agent.eventBus.on(DKGEvent.KA_UPDATED, (data: any) => {
    try {
      if (!data.fromPeerId) return;
      const ctx = createOperationContext("ka-update");
      tracker.start(ctx, {
        contextGraphId: data.contextGraphId,
        peerId: data.fromPeerId,
        details: {
          batchId: data.batchId,
          ual: data.ual,
          rootEntities: Array.isArray(data.rootEntities) ? data.rootEntities.slice(0, 5) : undefined,
        },
      });
      if (data.txHash) tracker.setTxHash(ctx, data.txHash);
      tracker.complete(ctx);
    } catch { /* never crash */ }
  });

  // SSE (Server-Sent Events) broadcast: real-time push to connected UI clients.
  // `sseClients` is declared earlier (by the metrics collector) so the metrics
  // presence gate can consult it.
  function sseBroadcast(event: string, payload: Record<string, unknown>) {
    const data = JSON.stringify(payload);
    const msg = `event: ${event}\ndata: ${data}\n\n`;
    sseClients.broadcast(msg);
  }
  function emitMemoryGraphChanged(event: MemoryGraphChangedEvent) {
    if (!event.contextGraphId) return;
    sseBroadcast("memory_graph_changed", {
      ...event,
      timestamp: new Date().toISOString(),
    });
  }
  // A5: single generic `notification` SSE refresh for the bell pane. Fired
  // once per scoped notification write (join_* + assertion_activity) so the
  // pane re-fetches the scoped feed via ONE listener. The three legacy
  // join-specific events still fire (other consumers — PendingJoinRequests
  // Section, useMyContextGraphs — listen on them); this is ADDITIVE.
  function emitNotification(event: { contextGraphId: string; type: string }) {
    if (!event.contextGraphId) return;
    sseBroadcast("notification", {
      contextGraphId: event.contextGraphId,
      type: event.type,
    });
  }

  agent.eventBus.on(DKGEvent.JOIN_REQUEST_RECEIVED, (data: any) => {
    try {
      dashDb.insertNotification({
        ts: Date.now(),
        type: "join_request",
        title: "Join request received",
        message: `${data.agentName ?? shortId(data.agentAddress)} wants to join project ${shortId(data.contextGraphId)}`,
        source: "access-control",
        // R2-1: the scoping key MUST be on the top-level `context_graph_id`
        // column (not only in `meta`) — the scoped read filters on the column
        // (getNotificationsForContextGraphs), so without this the row is NULL-
        // scoped and dropped from the bell entirely.
        contextGraphId: data.contextGraphId,
        meta: JSON.stringify({
          contextGraphId: data.contextGraphId,
          agentAddress: data.agentAddress,
          agentName: data.agentName,
        }),
      });
      sseBroadcast("join_request", {
        contextGraphId: data.contextGraphId,
        agentAddress: data.agentAddress,
        agentName: data.agentName,
      });
      emitNotification({ contextGraphId: data.contextGraphId, type: "join_request" });
    } catch {
      /* never crash */
    }
  });

  agent.eventBus.on(DKGEvent.JOIN_APPROVED, (data: any) => {
    try {
      dashDb.insertNotification({
        ts: Date.now(),
        type: "join_approved",
        title: "Join approved",
        message: `You have been approved to join project ${shortId(data.contextGraphId)}`,
        source: "access-control",
        // R2-1: top-level scoping column so the scoped read returns it.
        contextGraphId: data.contextGraphId,
        meta: JSON.stringify({
          contextGraphId: data.contextGraphId,
          agentAddress: data.agentAddress,
        }),
      });
      sseBroadcast("join_approved", {
        contextGraphId: data.contextGraphId,
        agentAddress: data.agentAddress,
      });
      emitNotification({ contextGraphId: data.contextGraphId, type: "join_approved" });
    } catch {
      /* never crash */
    }
  });

  agent.eventBus.on(DKGEvent.JOIN_REJECTED, (data: any) => {
    try {
      dashDb.insertNotification({
        ts: Date.now(),
        type: "join_rejected",
        title: "Join request rejected",
        message: `Your request to join project ${shortId(data.contextGraphId)} was declined by the curator.`,
        source: "access-control",
        // R2-1: top-level scoping column so the scoped read returns it.
        contextGraphId: data.contextGraphId,
        meta: JSON.stringify({
          contextGraphId: data.contextGraphId,
          agentAddress: data.agentAddress,
        }),
      });
      sseBroadcast("join_rejected", {
        contextGraphId: data.contextGraphId,
        agentAddress: data.agentAddress,
      });
      emitNotification({ contextGraphId: data.contextGraphId, type: "join_rejected" });
    } catch {
      /* never crash */
    }
  });

  agent.eventBus.on(DKGEvent.PROJECT_SYNCED, (data: any) => {
    try {
      sseBroadcast("project_synced", {
        contextGraphId: data.contextGraphId,
        dataSynced: data.dataSynced,
        sharedMemorySynced: data.sharedMemorySynced,
      });
      const layers: MemoryGraphLayer[] = [];
      if (data.dataSynced) layers.push("vm");
      if (data.sharedMemorySynced) layers.push("swm");
      if (data.contextGraphId && layers.length > 0) {
        emitMemoryGraphChanged({
          contextGraphId: data.contextGraphId,
          layers,
          operation: "project_synced",
          source: "sync",
          dataSynced: data.dataSynced,
          sharedMemorySynced: data.sharedMemorySynced,
        });
      }
    } catch {
      /* never crash */
    }
  });

  agent.eventBus.on(DKGEvent.MEMORY_GRAPH_CHANGED, (data: any) => {
    try {
      const layers = Array.isArray(data?.layers)
        ? data.layers.filter((layer: unknown): layer is MemoryGraphLayer =>
            layer === "wm" || layer === "swm" || layer === "vm",
          )
        : [];
      if (!data?.contextGraphId || layers.length === 0) return;
      const counts = data.counts && typeof data.counts === "object"
        ? data.counts as MemoryGraphChangedEvent["counts"]
        : undefined;
      emitMemoryGraphChanged({
        contextGraphId: String(data.contextGraphId),
        layers,
        ...(typeof data.subGraphName === "string" ? { subGraphName: data.subGraphName } : {}),
        operation: typeof data.operation === "string" ? data.operation : "memory_graph_changed",
        source: typeof data.source === "string" ? data.source : "event_bus",
        ...(counts ? { counts } : {}),
      });
    } catch {
      /* never crash */
    }
  });

  // Chat-memory tool context + manager are built as one unit so the
  // assertion the migration policy may upgrade is by construction the
  // assertion the manager writes to. See `resolveMemoryAgentAddress` for the
  // write/read-URI invariant the address encodes (issue #277).
  const { toolContext: agentToolsContext, manager: memoryManager } = buildChatMemoryStack({
    agent,
    emitMemoryGraphChanged,
    llmConfig: config.llm ?? { apiKey: '' },
    agentAddress: resolveMemoryAgentAddress(agent),
  });
  log('Memory manager ready');
  if (config.llm) log('Memory enrichment LLM ready');
  else log('Memory enrichment LLM not configured');

  const llmSettings = {
    getLlm: () => config.llm,
    setLlm: async (
      llm: { apiKey: string; model?: string; baseURL?: string } | null,
    ) => {
      if (llm) {
        config.llm = llm;
        memoryManager.updateConfig(llm);
        log("LLM config updated via settings");
      } else {
        delete config.llm;
        memoryManager.updateConfig({ apiKey: '' });
        log('LLM config cleared via settings');
      }
      await saveConfig(config);
    },
  };

  const telemetrySettings = createTelemetrySettings(telemetryRuntime);

  // Resolve the static UI directory (built by @origintrail-official/dkg-node-ui)
  //
  // The last fallback walks the filesystem from THIS module's compiled
  // location. PR #258 nests this module under `dist/daemon/lifecycle.js`,
  // one level deeper than the pre-split `dist/lifecycle.js` layout, so
  // the relative walk needs one extra `..` to land at the monorepo's
  // `packages/` directory. Without it, dashboard assets resolve to
  // `packages/cli/node-ui/dist-ui` and 404 on the rare paths that hit
  // this branch (when both `import.meta.resolve` and `repoDir()` fail).
  let nodeUiStaticDir: string;
  try {
    const nodeUiPkg = import.meta.resolve("@origintrail-official/dkg-node-ui");
    const nodeUiDir = dirname(fileURLToPath(nodeUiPkg));
    nodeUiStaticDir = join(nodeUiDir, "..", "dist-ui");
  } catch {
    const root = repoDir();
    nodeUiStaticDir = root
      ? join(root, "packages", "node-ui", "dist-ui")
      : resolve(
          dirname(fileURLToPath(import.meta.url)),
          "..",
          "..",
          "..",
          "node-ui",
          "dist-ui",
        );
  }

  // --- Authentication ---

  const authEnabled = config.auth?.enabled !== false;
  const operatorAgentAddresses = normalizeOperatorAgentAddresses(config.auth?.operatorAgentAddresses);
  const agentHttpNonces = new SqliteAgentHttpNonceStore(dashDb.db);
  const validTokens = await loadTokens(config.auth);
  const bridgeAuthToken =
    (await loadBridgeAuthToken()) ??
    (validTokens.size > 0
      ? (validTokens.values().next().value as string)
      : undefined);
  // Register per-agent Bearer tokens so the auth guard accepts them
  for (const a of agent.listLocalAgents()) {
    validTokens.add(a.authToken);
  }

  if (authEnabled) {
    log(
      `API authentication enabled (${validTokens.size} token${validTokens.size !== 1 ? "s" : ""} loaded)`,
    );
    log(`Token file: ${join(dkgDir(), "auth.token")}`);
  } else {
    log("API authentication disabled (auth.enabled = false)");
  }

  // Trusted server-side port binding used downstream (SSRF defence in
  // manifestSelfClient; passed to handleRequest + route modules).
  const apiPortRef = { value: 0 };

  const catchupTracker: CatchupTracker = {
    jobs: new Map(),
    latestByContextGraph: new Map(),
  };

  // --- Extraction Pipelines ---

  const extractionRegistry = new ExtractionPipelineRegistry();
  if (isMarkItDownAvailable()) {
    extractionRegistry.register(new MarkItDownConverter());
  }
  // text/markdown is always natively handled by the import-file route
  // regardless of converter registration; report the full effective set so
  // operators see the same list that /.well-known/skill.md advertises.
  const supportedIngestionTypes = [
    ...new Set([
      "text/markdown",
      ...extractionRegistry.availableContentTypes(),
    ]),
  ];
  log(`Extraction pipelines: ${supportedIngestionTypes.join(", ")}`);
  if (!isMarkItDownAvailable()) {
    log(
      "MarkItDown binary not found — non-markdown document extraction unavailable (files stored as blobs)",
    );
  }

  // --- File Store ---

  const fileStore = new FileStore(join(dkgDir(), "files"));
  agent.registerImportedArtifactByteStore(fileStore);

  // --- Vector Store (optional, for tri-modal memory) ---
  const vectorStore = new VectorStore(dkgDir());
  const entitySearch = createEntitySearch(dkgDir(), config.entitySearch);
  let embeddingProvider: EmbeddingProvider | null = null;
  if (config.llm?.apiKey) {
    embeddingProvider = new OpenAIEmbeddingProvider({
      apiKey: config.llm.apiKey,
      baseURL: config.llm.baseURL,
    });
  }

  // In-memory extraction job status tracker. Synchronous extractions (the V10.0
  // default) populate this with a completed record on the same request; async
  // workflows can be layered later without changing the endpoint contract.
  const extractionStatus = new Map<string, ExtractionStatusRecord>();

  // Round 6 Bug 19: per-assertion mutex for the import-file snapshot+
  // insert+rollback sequence. Without this, concurrent imports of the
  // SAME assertion URI race: request A commits, request B (which
  // snapshotted the older state) fails, B's rollback then re-inserts
  // its stale snapshot and silently wipes A's successful commit.
  //
  // Lock scope is the full snapshot → cleanup → atomic insert →
  // rollback critical section. Imports of DIFFERENT assertion URIs
  // run in parallel — the lock is per-URI.
  //
  // CAVEAT: single-process lock only. Multi-daemon deployments sharing
  // a triple store need storage-layer optimistic concurrency control
  // (version counters or ETag-like compare-and-swap) to close the race
  // across processes — out of scope for Round 6.
  const assertionImportLocks = new Map<string, Promise<void>>();
  // --- HTTP API ---

  const rateLimiter = new HttpRateLimiter(
    config.rateLimit?.requestsPerMinute ?? 120,
    config.rateLimit?.exempt ?? [
      "/api/status",
      "/.well-known/skill.md",
    ],
  );

  // Admission control: cap concurrent in-flight requests so a burst (including
  // loopback traffic, which bypasses the per-IP rate limiter) can't pile
  // unbounded pending work onto the single event loop / store worker thread.
  // IP-agnostic on purpose — local agents legitimately burst, so we shed by
  // concurrency (503 + Retry-After) rather than by per-minute rate. Tunable via
  // DKG_MAX_INFLIGHT (explicit 0 disables); default 64. Malformed/empty values
  // fall back to the default instead of silently disabling the cap.
  const maxInFlight = resolveIntSetting(
    process.env.DKG_MAX_INFLIGHT,
    config.maxInFlightRequests,
    64,
    { allowNonPositive: true },
  );
  const inFlightLimiter = new InFlightLimiter(maxInFlight);
  // Read-only live view of the limiter's counters for the plugin-facing
  // RequestContext / /api/status: only the three getters, never the mutating
  // tryAcquire()/release(). The enforcement path (admitRequest, below) keeps the
  // real limiter; route/plugin code can read shed stats but can't reach — even
  // via a runtime cast — the methods that corrupt slot accounting.
  const admissionStats: AdmissionStatsView = {
    get inFlight() {
      return inFlightLimiter.inFlight;
    },
    get max() {
      return inFlightLimiter.max;
    },
    get rejectedTotal() {
      return inFlightLimiter.rejectedTotal;
    },
  };
  // Throttle the "shedding" warning so a sustained burst can't spam the log,
  // while still letting operators see the limiter is active (per review).
  let lastShedLogAt = 0;
  const SHED_LOG_THROTTLE_MS = 10_000;

  let corsAllowed: CorsAllowlist = "*";
  daemonState.catchupRunner = createCatchupRunner(agent);
  stopCatchupTriggers = startBackgroundContextGraphCatchups({ agent, store: dashDb, catchupTracker, log });

  const server = createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host}`);

      // Resolve CORS origin once per request (request-scoped, not global)
      const reqCorsOrigin = resolveCorsOrigin(req, corsAllowed) ?? null;
      (res as any).__corsOrigin = reqCorsOrigin;
      beginAsyncAdmissionTrace(req.method, reqUrl.pathname, res);

      // Rate limiting — include CORS headers so browsers surface 429 instead of opaque CORS failure
      const clientIp = req.socket.remoteAddress ?? 'unknown';
      if (!shouldBypassRateLimitForLoopbackTraffic(clientIp, reqUrl.pathname)
        && !rateLimiter.isAllowed(clientIp, reqUrl.pathname)) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60', ...corsHeaders(reqCorsOrigin) });
        res.end(JSON.stringify({ error: 'Too many requests' }));
        return;
      }

      // Admission control — shed load (503 + Retry-After) when too many
      // requests are already in flight. Applied to ALL traffic (not bypassed
      // for loopback) so it also bounds local agents the per-IP rate limiter
      // exempts; OPTIONS preflight and cheap health/liveness paths are exempt
      // inside admitRequest so monitoring stays answerable under saturation.
      const gate = admitRequest(inFlightLimiter, req.method, reqUrl.pathname, res, reqCorsOrigin);
      if (!gate.admitted) {
        const nowMs = Date.now();
        if (nowMs - lastShedLogAt >= SHED_LOG_THROTTLE_MS) {
          lastShedLogAt = nowMs;
          log(
            `admission-control: shedding requests (503) — inFlight=${inFlightLimiter.inFlight}/${inFlightLimiter.max} rejectedTotal=${inFlightLimiter.rejectedTotal}`,
          );
        }
        return;
      }
      // (admitRequest registers slot release on the response's `close` event —
      // covers streaming/plugin responses; nothing to release here.)

      // CORS preflight, and the Origin and Host rules (request-origin-guard.ts)
      if (answerRequestOriginRules(req, res, { allowlist: corsAllowed, authEnabled, corsOrigin: reqCorsOrigin })) return;

      // Auth guard — rejects with 401 if token is invalid/missing
      const authentication = await authenticateHttpRequest({
        req,
        res,
        authEnabled,
        validTokens,
        resolveAgentByToken: (token) => agent.resolveAgentByToken(token),
        agentKey: {
          targetPeerId: agent.peerId,
          operatorAgentAddresses,
          isRegisteredAgent: (address) => isKnownAgentKeySigner(agent, address, reqUrl.pathname),
          nonces: agentHttpNonces,
        },
        corsOrigin: resolveCorsOrigin(req, corsAllowed),
      });
      if (!authentication.allowed) return;

      // Auth runs first and the route also requires a loopback peer. Snapshot
      // capture is pure in-memory accounting: it never drains counters or
      // initiates chain reconciliation/RPC.
      if (handleRpcUsageSnapshotRequest({
        req,
        res,
        url: reqUrl,
        // Unlike ordinary routes, local-only diagnostics are unavailable when
        // the operator explicitly disables API authentication.
        authenticated: authEnabled,
        snapshot: snapshotProcessRpcUsage,
      })) return;

      // Retired installable apps framework (V9): respond with 410 Gone so upgraded
      // nodes give a clear migration hint for both the JSON API and any bookmarked
      // app URLs, instead of an opaque 404. The replacement surface is the
      // `dkg integration` CLI (see packages/cli/src/integrations/).
      if (
        reqUrl.pathname === "/api/apps" ||
        reqUrl.pathname.startsWith("/api/apps/") ||
        reqUrl.pathname === "/apps" ||
        reqUrl.pathname.startsWith("/apps/")
      ) {
        res.writeHead(410, {
          "Content-Type": "application/json",
          ...corsHeaders(reqCorsOrigin),
        });
        res.end(
          JSON.stringify({
            error: "Gone",
            reason:
              "The installable DKG apps framework was retired in V10. Use the `dkg integration` CLI instead.",
            docs: "https://github.com/OriginTrail/dkg/tree/main/packages/cli#extending-the-node",
          }),
        );
        return;
      }

      // GET /api/events — SSE stream for real-time UI updates
      if (req.method === "GET" && reqUrl.pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
          ...corsHeaders(resolveCorsOrigin(req, corsAllowed)),
        });
        res.write(`event: connected\ndata: {}\n\n`);
        sseClients.add(res);
        const heartbeat = setInterval(() => {
          try { res.write(`: heartbeat\n\n`); } catch { /* closed */ }
        }, 30_000);
        req.on("close", () => { sseClients.delete(res); clearInterval(heartbeat); });
        return;
      }

      // Shared memory (workspace) TTL settings — V10 and legacy routes
      if (await handleSharedMemoryTtlSettingsRequest({
        req,
        res,
        pathname: reqUrl.pathname,
        authentication,
        config,
        setSharedMemoryTtlMs: (ttlMs) => agent.setSharedMemoryTtlMs(ttlMs),
        saveConfig,
      })) return;

      // Node UI routes (metrics, operations, logs, saved queries, chat, static UI).
      // The dashboard shell carries the node-operator token only when the
      // operator turned on auth.dashboardAutoSignIn, and then only for a trusted
      // local request (loopback socket, loopback Host, no proxy headers).
      const uiToken = nodeUiTokenForRequest(req, {
        authEnabled,
        autoSignIn: config.auth?.dashboardAutoSignIn === true,
        validTokens,
        resolveAgentByToken: (token) => agent.resolveAgentByToken(token),
      });
      const relayStatsProvider = relayStatsForNode(serveRelay, agent.node);
      // Metrics presence (#1066 Item 1): a served read of /api/metrics[/history]
      // marks a consumer, keeping the collector's store scans warm for Grafana /
      // health probes as well as the dashboard. Marking happens INSIDE the route
      // handler (below) so it only fires after rate-limit, admission, and auth
      // have accepted the request — a rejected/unauthenticated request cannot
      // open the store-metrics gate.
      const handled = await handleNodeUIRequest(req, res, reqUrl, dashDb, nodeUiStaticDir, undefined, metricsCollector, uiToken, memoryManager, llmSettings, telemetrySettings, resolveCorsOrigin(req, corsAllowed), relayStatsProvider, () => metricsPresence.mark(), canAdministerNode(authentication));
      if (handled) return;

      await handleRequest({
        req,
        res,
        authentication,
        agent,
        publisherControl,
        publisherState: publisherLifecycle.state,
        config,
        rfc64Catalog,
        rfc64CatalogActivationState,
        rfc64PublicCatalog,
        startedAt,
        dashDb,
        opWallets: evmSigning.addresses,
        network,
        tracker,
        memoryManager,
        bridgeAuthToken,
        nodeVersion,
        nodeCommit,
        catchupTracker,
        extractionRegistry,
        fileStore,
        extractionStatus,
        assertionImportLocks,
        vectorStore,
        embeddingProvider, entitySearch,
        validTokens,
        apiHost,
        apiPortRef,
        routePlugins,
        admission: admissionStats,
        eventLoopDelay: eventLoopDelayView,
        localLlm,
        routeRpcTransport: daemonRpcRuntime?.routeTransport,
        semanticRuntimeHost,
        ensureSemanticRuntime,
        marketplace,
        marketplaceGateway,
        marketplaceSeller: marketplaceSeller?.seller,
        emitMemoryGraphChanged,
        emitNotification,
        requestShutdown: () => { void shutdown(0); },
      });
    } catch (err: any) {
      // Single top-level error→HTTP mapping (in http-utils.ts
      // respondWithDaemonError): 413 payload-too-large; 400 SyntaxError /
      // reserved-namespace / NO_FUNDED_PUBLISHER_WALLET; 503/504 for a transient
      // chain-RPC transport exhaustion (so rethrowing lifecycle publish routes
      // get the retryable status); else 500.
      respondWithDaemonError(res, err);
    } finally {
      // Any handler that returned after starting, but not ending, a response
      // transferred ownership to an asynchronous producer (route-plugin SSE,
      // built-in detached stream, etc.). Keep one server-wide shutdown owner
      // while finite handlers that are still running continue to drain normally.
      detachedHttpResponses.track(res);
    }
    // Note: the admission slot is released on the response's `close` event
    // (registered above), not in a finally here — see the comment at acquire.
  });

  // Bound simultaneous sockets and slow-header connections so a flood of
  // clients can't exhaust file descriptors or park half-open connections.
  // Resolution + assignment live in applyServerLimits (unit-tested); tunable via
  // DKG_MAX_CONNECTIONS / DKG_HEADERS_TIMEOUT_MS, with malformed/empty values
  // falling back to defaults rather than becoming NaN.
  observeShareConnections(server);
  applyServerLimits(server, {
    maxConnectionsEnv: process.env.DKG_MAX_CONNECTIONS,
    maxConnectionsConfig: config.maxConnections,
    headersTimeoutEnv: process.env.DKG_HEADERS_TIMEOUT_MS,
  });

  const apiPort = checkpointStartup?.port ?? (config.apiPort || 0);
  const apiHost = config.apiHost || "127.0.0.1";

  // Route plugins: loaded before listen() so requests can't race the array; fail-soft per ADR 0001.
  // OT-RFC-41 §4.6.1 / Bundle B1e: bare-name specs resolve from
  // ~/.dkg/plugins (stable root) before the daemon-local node_modules,
  // so plugin installs survive Core slot swaps and Edge npm reinstalls.
  const routePlugins = await loadRoutePlugins(
    config.routePlugins,
    new Logger('route-plugins'),
    { dkgHome: dkgDir() },
  );
  // Validated count for telemetry — `configured=` is 0 for non-arrays so a typo doesn't report character count.
  const configuredCount = countConfiguredPluginSpecs(config.routePlugins);
  log(
    `route-plugins-loaded loaded=${routePlugins.length} configured=${configuredCount}`,
  );

  checkpointStartup?.assertActive();
  await checkpointStartup?.closeStatus();
  checkpointStartup?.assertActive();
  await new Promise<void>((resolve) => {
    server.listen(apiPort, apiHost, () => resolve());
  });
  const boundPort = (server.address() as any).port as number;
  apiPortRef.value = boundPort;
  await writeApiPort(boundPort);

  corsAllowed = buildCorsAllowlist(config, boundPort);
  daemonState.moduleCorsAllowed = corsAllowed;
  if (corsAllowed !== "*") {
    log(`CORS allowlist: ${corsAllowed.join(", ")}`);
  }

  log(`API listening on http://${apiHost}:${boundPort}`);
  log(`Node UI: http://${apiHost}:${boundPort}/ui`);
  log('Node is running. Use "dkg status" or "dkg peers" to interact.');
  startPostApiPublishing();
  resumeOpenClawConnect(config, bridgeAuthToken, { log });

  // Graceful shutdown — wrapped with a hard wall-clock timeout so a deadlock in
  // any of the cleanup awaits below (notably `agent.stop()` when in-flight sync
  // work holds libp2p reads open) cannot leave the worker process a zombie. See
  // `./shutdown.ts` for the offset-exit-code convention used to signal forced
  // exits to the supervisor + external monitoring. (`shuttingDown` is hoisted
  // up next to `promoteWorkerLifecycle` above so the worker-stop call inside
  // the cleanup IIFE can read it.)
  async function shutdown(exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    publisherLifecycle.beginShutdown(new Error('Daemon is shutting down'));
    // Closes catch-up admission ahead of every await below, announces, and
    // performs the early `api.port` removal that tells the supervisor's
    // liveness watcher (PR #664) this is a graceful shutdown — so it reads the
    // file's absence as "intentionally going down" rather than SIGKILLing us
    // mid-teardown.
    //
    // The ORDER inside it is the contract and lives in `./teardown.ts`: the
    // admission flag is the subscribe route's only view of shutdown, and it
    // must land before the first suspension point. Extracted so a test can
    // suspend inside `removeApiPort` and prove a subscribe crossing that
    // window is already refused — which is not observable from here.
    await beginGracefulShutdown({
      state: daemonState, publisherControl: publisherLifecycle.state.runtime?.control,
      removeApiPort,
      log,
      beginAgentShutdown: () => agent.beginShutdown(),
      endWriteReadinessWaits: endContextGraphWriteReadinessWaits,
      stopCatchupTriggers,
      endCpuProfile: () => daemonCpuProfiles.end(),
      endReadGraphRequests: () => daemonReadGraphRequests.end(),
    });
    const cleanupStateFiles = async () => {
      await removeOwnedDaemonRuntimeState().catch((err: any) =>
        log(`Runtime state cleanup error: ${err?.message ?? String(err)}`),
      );
      await removeApiPort().catch((err: any) =>
        log(`API port cleanup error: ${err?.message ?? String(err)}`),
      );
    };
    const cleanup = (async () => {
      try {
        autoUpdate.stop();
        clearInterval(pingTimer);
        clearInterval(pruneTimer);
        daemonLogRotationChecks.stop();
        resourceUsageLog.stop();
        syncProgressLog.stop();
        asyncAdmissionUsageLog.stop();
        await daemonRetention?.stop();
        await runChainDiscoveryScan.close().catch((err: unknown) => {
          log(`Chain discovery scan drain error: ${err instanceof Error ? err.message : String(err)}`);
        });
        logVolumePruner.stop();
        void marketplace?.stop();
        void marketplaceGateway?.stop();
        void marketplaceSeller?.stop();
        backpressureMonitor.stop();
        eventLoopDelayMonitor.stop();
        rateLimiter.destroy();
        metricsCollector?.stop();
        natStatusWatcherStop?.();
        resetNatStatus();

        // ── Producer-quiescent teardown ────────────────────────────────────
        // Both the ORDER and the WIRING live in `./teardown.ts` — the order in
        // `runProducerQuiescentTeardown`, the slot assignment in
        // `buildProducerQuiescentTeardownSteps` — so a test can execute each
        // and fail on either a reorder or a mis-wiring. This call site only
        // names the daemon's own resources.
        //
        // It never throws. A failing step is reported instead of being allowed
        // to strand the steps after it — `agent.stop()` rejects BY DESIGN when
        // its persistence close fails — which is also why the Oxigraph and
        // dashboard-DB teardown below is now reached even on a failed agent
        // shutdown, where previously it was skipped.
        const teardown = await runProducerQuiescentTeardown(
          buildProducerQuiescentTeardownSteps({
            closeHttpServer: () => closeDaemonHttpServer(server, detachedHttpResponses),
            stopSemanticRuntime: async () => {
              const runtimeToStop = semanticRuntimeHost;
              semanticRuntimeHost = null;
              await runtimeToStop?.stop();
            },
            closeEntitySearch: async () => { entitySearch?.close(); },
            closeLocalLlm: () => localLlm.close(),
            drainCatchupJobs,
            flushTelemetry,
            stopPublisherRuntime: async () => {
              await publisherLifecycle.stop()
                .catch((err: any) =>
                  log(`Publisher runtime stop error: ${err?.message ?? String(err)}`),
                );
            },
            // We let in-flight promotes complete (or hit `shutdownTimeoutMs`);
            // RFC §6.2 forbids marking `running → queued` here so the next
            // boot's `recoverOnStartup()` decides.
            stopPromoteWorker: async () => {
              await promoteWorkerLifecycle?.stop(shuttingDown ? 'daemon shutting down' : null);
            },
            closeCatchupRunner: async () => {
              await daemonState.catchupRunner
                ?.close()
                .catch((err: any) =>
                  log(`Catch-up runner stop error: ${err?.message ?? String(err)}`),
                );
            },
            stopAgent: () => agent.stop(),
            // Clears the timer and drains only after HTTP, catch-up, publisher,
            // and agent RPC producers have stopped, while logging is still live.
            stopRpcUsageTelemetry: () => rpcUsageTelemetry.stop(),
            // Detaches the sink, stops its exporter, and shuts down the OTel SDK.
            stopTelemetry: stopDaemonLogging,
            log,
          }),
          log,
        );
        if (teardown.failures.length > 0) {
          log(
            `[shutdown] ${teardown.failures.length} teardown step(s) failed: ` +
              `${teardown.failures.map((f) => f.step).join(', ')}. ` +
              'Remaining cleanup still ran; see the per-step lines above.',
          );
        }

        // Stop backing stores only after physical agent work retired. A typed
        // retirement timeout is a dependency quarantine, not an ordinary
        // best-effort cleanup failure: killing Oxigraph/SQLite underneath the
        // still-running writer would defeat the agent's fail-stop boundary.
        const backingStoresClosed = await closeDaemonBackingStoresAfterTeardown(teardown, {
          retryAgentStop: () => agent.stop(),
          stopManagedOxigraph: () => managedOxigraph?.stop() ?? Promise.resolve(),
          closeDashboardDb: () => dashDb.close(),
          log,
        });
        if (backingStoresClosed) log("Stopped.");
      } finally {
        await cleanupStateFiles();
        // Nothing signs any more: close the connections to an external signer.
        evmSigning.release();
      }
    })().catch((err: any) => {
      log(`Shutdown cleanup error: ${err?.message ?? String(err)}`);
    }).finally(async () => {
      detachDaemonLogTee();
      await daemonLogFileWriter.shutdown();
    });
    const { forced } = await raceShutdownWithTimeout(
      cleanup,
      shutdownPolicy.hardTimeoutMs,
      log,
      cleanupStateFiles,
    );
    process.exit(forced ? encodeForcedShutdownExitCode(exitCode) : exitCode);
  }

  checkpointStartup?.assertActive();
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  checkpointStartup?.handoff();
}
