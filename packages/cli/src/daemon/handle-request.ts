import { handlePrivateAccessRoutes } from './routes/private-access.js';
// daemon/handle-request.ts
//
// The `handleRequest` HTTP router (~5,160 lines) extracted verbatim
// from the legacy monolithic `daemon.ts`. Single switch over URL
// pathnames; called per-request by the http server set up in
// `./lifecycle.ts`.
//
// Splitting this internally by route group is the next AI-DX win
// and is queued as a follow-up PR.

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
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
import { enrichEvmError, MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGAgent, loadOpWallets } from '@origintrail-official/dkg-agent';
import { computeNetworkId, createOperationContext, DKGEvent, Logger, PayloadTooLargeError, GET_VIEWS, TrustLevel, validateSubGraphName, validateAssertionName, validateContextGraphId, isSafeIri, assertSafeIri, sparqlIri, contextGraphSharedMemoryUri, contextGraphAssertionUri, contextGraphMetaUri, withWriteAnswerClock } from '@origintrail-official/dkg-core';
import { findReservedSubjectPrefix, isSkolemizedUri } from '@origintrail-official/dkg-publisher';
import {
  DashboardDB,
  MetricsCollector,
  OperationTracker,
  handleNodeUIRequest,
  ChatMemoryManager,
  LogPushWorker,
  LlmClient,
  type MetricsSource,
} from "@origintrail-official/dkg-node-ui";
import {
  loadConfig,
  saveConfig,
  loadNetworkConfig,
  dkgDir,
  writePid,
  removePid,
  writeApiPort,
  removeApiPort,
  logPath,
  ensureDkgDir,
  TELEMETRY_ENDPOINTS,
  type DkgConfig,
  type AutoUpdateConfig,
  type LocalAgentIntegrationCapabilities,
  type LocalAgentIntegrationConfig,
  type LocalAgentIntegrationManifest,
  type LocalAgentIntegrationRuntime,
  type LocalAgentIntegrationStatus,
  type LocalAgentIntegrationTransport,
  resolveContextGraphs,
  resolveNetworkDefaultContextGraphs,
  resolveSharedMemoryTtlMs,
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
} from '../config.js';
import { createCatchupRunner, type CatchupJobResult, type CatchupRunner } from '../catchup-runner.js';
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
  loadSkillTemplate,
  buildSkillMd,
  skillEtag,
  DAEMON_EXIT_CODE_RESTART,
  parseRequiredSignatures,
  normalizeDetectedContentType,
  currentBundledMarkItDownAssetName,
  bindingValue,
  carryForwardBundledMarkItDownBinary,
} from './manifest.js';
import {
  resolveNameToPeerId,
  jsonResponse,
  safeDecodeURIComponent,
  safeParseJson,
  validateOptionalSubGraphName,
  validateRequiredContextGraphId,
  validateEntities,
  validateConditions,
  MAX_BODY_BYTES,
  SMALL_BODY_BYTES,
  MAX_UPLOAD_BYTES,
  type ImportFileExtractionPayload,
  buildImportFileResponse,
  unregisteredSubGraphError,
  readBody,
  readBodyBuffer,
  buildCorsAllowlist,
  resolveCorsOrigin,
  corsHeaders,
  HttpRateLimiter,
  isLoopbackClientIp,
  isLoopbackRateLimitExemptPath,
  shouldBypassRateLimitForLoopbackTraffic,
  shortId,
  sleep,
  deriveBlockExplorerUrl,
  type AdmissionStatsView,
} from './http-utils.js';
import {
  normalizeRepo,
  isValidRepoSpec,
  repoToFetchUrl,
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
  getCurrentCliVersion,
  type NpmVersionStatus,
  checkForNpmVersionUpdate,
  type UpdateStatus,
  acquireUpdateLock,
  releaseUpdateLock,
  performNpmUpdate,
} from './auto-update.js';
import { isValidRef, parseTagName } from '../auto-update-ref.js';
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
import type {
  MemoryGraphChangedEvent,
  NotificationSseEvent,
  RequestContext,
  RequestContextInputFields,
} from './routes/context.js';
import { createRequestActor } from './routes/context.js';
import type { AllowedHttpAuthentication } from '../auth.js';
import { handleStatusRoutes } from './routes/status.js';
import { handleBackpressureRoutes } from './routes/backpressure.js';
import { handleViewSemanticsRoutes } from './routes/view-semantics.js';
import { handleCpuProfileRoutes } from './routes/cpu-profile.js';
import { handleReadGraphRoutes } from './routes/read-graphs.js';
import { handleAgentChatRoutes } from './routes/agent-chat.js';
import { handleOpenclawRoutes } from './routes/openclaw.js';
import { handleHermesRoutes } from './routes/hermes.js';
import { handlePrimeAgentRoutes } from './routes/prime-agent.js';
import { handleLocalLlmRoutes } from './routes/local-llm.js';
import { handleMemoryRoutes } from './routes/memory.js';
import { handlePublisherRoutes } from './routes/publisher.js';
import { handleContextGraphRoutes } from './routes/context-graph.js';
import { handleKnowledgeAssetsRoutes } from './routes/knowledge-assets.js';
import { handleKcChainMetadataRoutes } from './routes/kc-chain-metadata.js';
import { handleFileServingRoutes } from './routes/file-serving.js';
import { handleQueryRoutes } from './routes/query.js';
import { handleEntityRoutes } from './routes/entities.js';
import { handleBoundedQueryRoutes } from './routes/bounded-query.js';
import { handleCclRoutes } from './routes/ccl.js';
import { handleSemanticRuntimeRoutes } from './routes/semantic-runtime.js';
import { handleLocalAgentsRoutes } from './routes/local-agents.js';
import { handleEpcisRoutes } from './routes/epcis.js';
import { handlePcaRoutes } from './routes/pca.js';
import { handleMarketplaceRoutes } from './routes/marketplace.js';
import { handleOperationalWalletRoutes } from './routes/operational-wallets.js';
import { handleIdentityWalletRoutes } from './routes/identity-wallets.js';
import { handleNotificationRoutes } from './routes/notifications.js';
import { handlePluginRoutes } from './routes/plugins.js';
import type { RoutePlugin } from './plugin-api.js';
import { hasRouteFor } from './route-access.js';


export type HandleRequestInput = Omit<
  RequestContextInputFields,
  | 'url'
  | 'path'
  | 'actor'
  | 'authentication'
  | 'requestAgentAddress'
> & { readonly authentication: AllowedHttpAuthentication };

/** Routes one request; the waits of a write in it share one deadline (`context-graph-write-readiness.ts`). */
export function handleRequest(input: HandleRequestInput): Promise<void> {
  return withWriteAnswerClock(input.res, () => routeRequest(input));
}

async function routeRequest(input: HandleRequestInput): Promise<void> {
  const { req, res, agent, authentication, ...contextInput } = input;
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const path = url.pathname;

  // Build one actor from the accepted authentication decision. Compatibility properties are
  // read-only getters over this value, never independently stored request state.
  const actor = createRequestActor(
    authentication,
    (acceptedToken) => agent.resolveAgentAddress(acceptedToken),
  );
  const ctxBase = {
    ...contextInput,
    req,
    res,
    agent,
    url,
    path,
    actor,
  };
  const ctx = Object.defineProperties(ctxBase, {
    authentication: {
      enumerable: true,
      get: () => actor.authentication,
    },
    requestAgentAddress: {
      enumerable: true,
      get: () => actor.effectiveAgentAddress,
    },
  }) as RequestContext;

  if (hasRouteFor(authentication, req.method, path) && await answeredByDaemonRoutes(ctx)) return;

  await handlePluginRoutes(ctx);
  // Streaming plugins set `headersSent` without `end()`; treat that as claimed too, else the 404 below crashes ERR_HTTP_HEADERS_SENT.
  if (res.writableEnded || res.headersSent) return;

  jsonResponse(res, 404, { error: 'Not found' });
}

/** The daemon's own routes: `true` once one has answered, or the request is over. */
async function answeredByDaemonRoutes(ctx: RequestContext): Promise<boolean> {
  const { req, res } = ctx;
  await handleStatusRoutes(ctx);
  if (res.writableEnded) return true;

  await handleBackpressureRoutes(ctx);
  if (res.writableEnded) return true;

  await handleViewSemanticsRoutes(ctx);
  if (res.writableEnded) return true;

  await handleCpuProfileRoutes(ctx);
  if (res.writableEnded) return true;

  await handleReadGraphRoutes(ctx);
  if (res.writableEnded) return true;

  await handleAgentChatRoutes(ctx);
  if (res.writableEnded) return true;

  await handleOpenclawRoutes(ctx);
  if (res.writableEnded) return true;

  await handleHermesRoutes(ctx);
  if (res.writableEnded) return true;

  await handlePrimeAgentRoutes(ctx);
  if (res.writableEnded) return true;

  await handleLocalLlmRoutes(ctx);
  if (res.writableEnded) return true;

  await handleMemoryRoutes(ctx);
  if (res.writableEnded) return true;

  await handlePrivateAccessRoutes(ctx);
  if (res.writableEnded || req.aborted || res.destroyed) return true;
  await handlePublisherRoutes(ctx);
  if (res.writableEnded) return true;

  await handleContextGraphRoutes(ctx);
  if (res.writableEnded) return true;

  await handleKnowledgeAssetsRoutes(ctx);
  if (res.writableEnded) return true;

  await handleKcChainMetadataRoutes(ctx);
  if (res.writableEnded) return true;

  await handleFileServingRoutes(ctx);
  if (res.writableEnded) return true;

  await handleEntityRoutes(ctx);
  if (res.writableEnded) return true;

  await handleBoundedQueryRoutes(ctx);
  if (res.writableEnded) return true;

  await handleQueryRoutes(ctx);
  if (res.writableEnded) return true;

  await handleCclRoutes(ctx);
  if (res.writableEnded) return true;

  await handleSemanticRuntimeRoutes(ctx);
  if (res.writableEnded) return true;

  await handleLocalAgentsRoutes(ctx);
  if (res.writableEnded) return true;

  await handleEpcisRoutes(ctx);
  if (res.writableEnded) return true;

  await handlePcaRoutes(ctx);
  if (res.writableEnded) return true;

  await handleMarketplaceRoutes(ctx);
  if (res.writableEnded) return true;

  await handleOperationalWalletRoutes(ctx);
  if (res.writableEnded) return true;
  await handleIdentityWalletRoutes(ctx);
  if (res.writableEnded) return true;

  await handleNotificationRoutes(ctx);
  return res.writableEnded;
}
