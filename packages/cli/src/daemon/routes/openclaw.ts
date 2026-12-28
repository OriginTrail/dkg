// daemon/routes/openclaw.ts
//
// Route handlers for OpenClaw agent listing, chat, channel send/stream/persist-turn/health.
//
// Extracted verbatim from the legacy monolithic `handleRequest` —
// every block is a contiguous slice of the original source with zero
// edits to route bodies. Dispatch is driven by the surviving
// `handle-request.ts` shell, which awaits each group handler in
// sequence and uses `res.writableEnded` to short-circuit once a
// route claims the request.
//
// See `packages/cli/scripts/split-handle-request.mjs` for the
// extraction driver.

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
import { computeNetworkId, createOperationContext, DKGEvent, Logger, PayloadTooLargeError, GET_VIEWS, TrustLevel, validateSubGraphName, validateAssertionName, validateContextGraphId, isSafeIri, assertSafeIri, sparqlIri, contextGraphSharedMemoryUri, contextGraphAssertionUri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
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
} from '../../config.js';
import { createPublisherControlFromStore, startPublisherRuntimeIfEnabled, type PublisherRuntime } from '../../publisher-runner.js';
import { createCatchupRunner, type CatchupJobResult, type CatchupRunner } from '../../catchup-runner.js';
import { authenticatedAgentAddress, loadTokens, httpAuthGuard, extractBearerToken } from '../../auth.js';
import { ExtractionPipelineRegistry } from '@origintrail-official/dkg-core';
import { MarkItDownConverter, isMarkItDownAvailable, extractFromMarkdown, extractWithLlm } from '../../extraction/index.js';
import {
  expectedBundledMarkItDownBuildMetadata,
  readCliPackageVersion,
  type BundledMarkItDownMetadata,
} from "../../extraction/markitdown-bundle-metadata.js";
import {
  checksumPathFor as markItDownChecksumPath,
  hasVerifiedBundledBinary as hasVerifiedBundledMarkItDownBinary,
  metadataPathFor as markItDownMetadataPath,
} from '../../../scripts/markitdown-bundle-validation.mjs';
import { type ExtractionStatusRecord, getExtractionStatusRecord, setExtractionStatusRecord } from '../../extraction-status.js';
import { FileStore } from '../../file-store.js';
import { VectorStore, OpenAIEmbeddingProvider, type EmbeddingProvider } from '../../vector-store.js';
import { parseBoundary, parseMultipart, MultipartParseError } from '../../http/multipart.js';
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
  DEBUG_SYNC_TRACE,
  resolveAutoUpdateEnabled,
  type CorsAllowlist,
} from '../state.js';
import {
  type CatchupJobState,
  type CatchupJob,
  type CatchupTracker,
  toCatchupStatusResponse,
} from '../types.js';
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
} from '../manifest.js';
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
} from '../http-utils.js';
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
} from '../auto-update.js';
import { isValidRef, parseTagName } from '../../auto-update-ref.js';
import {
  normalizeOpenClawPersistTurnPayload,
  openClawTurnWriter,
  persistOpenClawTurn,
} from './openclaw-persist-turn.js';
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
  type OpenClawAttachmentRef,
  normalizeOpenClawAttachmentRef,
  normalizeOpenClawAttachmentRefs,
  normalizeOpenClawAttachmentImportResults,
  dedupeOpenClawAttachmentImportResults,
  verifyOpenClawAttachmentImportResultsProvenance,
  buildOpenClawAttachmentImportContextEntries,
  type OpenClawChatContextEntry,
  normalizeOpenClawChatContextEntry,
  normalizeOpenClawChatContextEntries,
  normalizeOpenClawChatContextEntriesWithAttachmentImportResults,
  hasOpenClawChatTurnContent,
  unescapeOpenClawAttachmentLiteralBody,
  stripOpenClawAttachmentLiteral,
  parseOpenClawAttachmentTripleCount,
  isOpenClawAttachmentAssertionUriForContextGraph,
  extractionRecordMatchesOpenClawAttachmentRef,
  verifyOpenClawAttachmentRefsProvenance,
} from '../openclaw.js';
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
} from '../local-agents.js';
import {
  isUndiciResponseTimeoutError,
  localAgentChannelFetchInit,
} from '../local-agent-channel-fetch.js';
import { writeLocalAgentSseHead } from '../local-agent-sse.js';
import { requireNodeAdmin } from '../node-admin-guard.js';

import { actorFromRequestContext, type RequestContext } from './context.js';

function isOpenClawBridgeTimeoutError(err: any): boolean {
  const message = String(err?.message ?? err ?? '');
  return err?.name === 'TimeoutError'
    || err?.cause?.name === 'TimeoutError'
    || isUndiciResponseTimeoutError(err)
    || /agent response timeout|response timeout|aborted due to timeout/i.test(message);
}

function formatTimeoutMs(timeoutMs: number): string {
  return `${Math.round(timeoutMs / 1000)}s`;
}

function buildOpenClawChannelTimeoutBody(
  correlationId: string,
  target: Pick<OpenClawChannelTarget, 'name'> | undefined,
  details?: string,
): Record<string, unknown> {
  const targetName = target?.name === 'gateway' ? 'gateway' : 'bridge';
  const targetLabel = targetName === 'gateway' ? 'OpenClaw gateway' : 'OpenClaw bridge';
  return {
    error: `${targetLabel} response timeout`,
    code: targetName === 'gateway'
      ? 'OPENCLAW_GATEWAY_RESPONSE_TIMEOUT'
      : 'OPENCLAW_BRIDGE_RESPONSE_TIMEOUT',
    source: 'openclaw-channel',
    target: targetName,
    details: details || `${targetLabel} did not produce an agent response within ${formatTimeoutMs(OPENCLAW_CHANNEL_RESPONSE_TIMEOUT_MS)}`,
    correlationId,
    timeoutMs: OPENCLAW_CHANNEL_RESPONSE_TIMEOUT_MS,
  };
}

function parseOpenClawUpstreamDetails(details: string): Record<string, unknown> | null {
  if (!details.trim()) return null;
  try {
    const parsed = JSON.parse(details);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function isOpenClawChannelTimeoutDetails(details: string): boolean {
  const parsed = parseOpenClawUpstreamDetails(details);
  return parsed?.source === 'openclaw-channel'
    && (
      parsed.code === 'OPENCLAW_BRIDGE_RESPONSE_TIMEOUT'
      || parsed.code === 'OPENCLAW_GATEWAY_RESPONSE_TIMEOUT'
    );
}

function isOpenClawAgentTimeoutDetails(details: string): boolean {
  const parsed = parseOpenClawUpstreamDetails(details);
  return parsed?.source === 'openclaw-agent' && parsed.code === 'AGENT_TIMEOUT';
}

function openClawStructuredTimeoutDetails(details: string): string | undefined {
  const parsed = parseOpenClawUpstreamDetails(details);
  return typeof parsed?.details === 'string' && parsed.details.trim()
    ? parsed.details
    : undefined;
}

function buildOpenClawStructuredChannelTimeoutBody(
  correlationId: string,
  details: string,
): Record<string, unknown> | null {
  const parsed = parseOpenClawUpstreamDetails(details);
  if (parsed?.source !== 'openclaw-channel'
    || (
      parsed.code !== 'OPENCLAW_BRIDGE_RESPONSE_TIMEOUT'
      && parsed.code !== 'OPENCLAW_GATEWAY_RESPONSE_TIMEOUT'
    )
  ) {
    return null;
  }
  return {
    ...parsed,
    correlationId,
  };
}

function buildOpenClawAgentTimeoutBody(
  correlationId: string,
  details?: string,
): Record<string, unknown> {
  return {
    error: 'Agent response timeout',
    code: 'AGENT_TIMEOUT',
    source: 'openclaw-agent',
    details: details || 'OpenClaw agent runtime did not produce a response before its deadline',
    correlationId,
  };
}


type VerifiedOpenClawChannelForwardPayload = {
  text: string;
  corrId: string;
  identity: string;
  persistUserMessage?: string;
  uiContextGraphId?: string;
  attachmentRefs?: OpenClawAttachmentRef[];
  verifiedContextEntries: OpenClawChatContextEntry[];
};

type ChannelForwardResult =
  | { kind: "error"; status: number; body: Record<string, unknown> }
  | { kind: "reply"; reply: { text?: string; correlationId?: string } }
  | { kind: "stream"; reader: OpenClawStreamReader; target: OpenClawChannelTarget };

function upstreamTimeout(corrId: string, details: string, target: OpenClawChannelTarget) {
  if (isOpenClawAgentTimeoutDetails(details)) {
    return buildOpenClawAgentTimeoutBody(corrId, openClawStructuredTimeoutDetails(details));
  }
  if (isOpenClawChannelTimeoutDetails(details)) {
    return buildOpenClawStructuredChannelTimeoutBody(corrId, details) ?? buildOpenClawChannelTimeoutBody(corrId, target);
  }
  return buildOpenClawChannelTimeoutBody(corrId, target, details || `${target.name} response timeout`);
}

// Both endpoints select the owner from the authenticated request. Validate
// transport eligibility before probing a target or writing any SSE headers.
async function forwardOpenClawChannel(
  { authentication, config, bridgeAuthToken }: Pick<RequestContext, "authentication" | "config" | "bridgeAuthToken">,
  payload: VerifiedOpenClawChannelForwardPayload,
  stream: boolean,
): Promise<ChannelForwardResult> {
  const owner = authentication && authenticatedAgentAddress(authentication);
  const { text, corrId, identity, persistUserMessage, attachmentRefs, verifiedContextEntries, uiContextGraphId } = payload;
  const body = JSON.stringify({
    text, correlationId: corrId, identity,
    ...(owner ? { agentAddress: owner } : {}),
    ...(persistUserMessage ? { persistUserMessage } : {}),
    ...(attachmentRefs ? { attachmentRefs } : {}),
    ...(verifiedContextEntries.length ? { contextEntries: verifiedContextEntries } : {}),
    ...(uiContextGraphId ? { uiContextGraphId } : {}),
  });
  let lastFailure: { details?: string; offline?: boolean } | undefined;
  for (const target of getOpenClawChannelTargets(config)) {
    const url = stream ? target.streamUrl ?? target.inboundUrl : target.inboundUrl;
    const headers = buildOpenClawChannelHeaders(target, bridgeAuthToken, url, {
      "Content-Type": "application/json",
      ...(stream ? { Accept: "text/event-stream" } : {}),
    });
    if (owner && !headers["x-dkg-bridge-token"]) {
      if (lastFailure) break; // the bridge is only down for now
      return { kind: "error", status: 409, body: {
        code: "SCOPED_CHAT_REQUIRES_BRIDGE", error: "Agent-scoped chat requires the authenticated local OpenClaw bridge",
      } };
    }
    const availability = await ensureOpenClawBridgeAvailable(target, bridgeAuthToken, owner !== undefined);
    if (!availability.ok) {
      lastFailure = availability;
      continue;
    }
    if (owner && !availability.agentScopedChat) {
      // An older adapter would answer in the shared chat and keep the turn there.
      return { kind: "error", status: 409, body: {
        code: "SCOPED_CHAT_REQUIRES_ADAPTER_UPDATE",
        error: "OpenClaw still runs an older DKG adapter without a separate chat per agent. Update it (dkg openclaw setup), restart OpenClaw and send the message again.",
      } };
    }

    try {
      const upstream = await fetch(url, {
        method: "POST", headers, body, ...localAgentChannelFetchInit(OPENCLAW_CHANNEL_RESPONSE_TIMEOUT_MS),
      });
      if (!upstream.ok) {
        const details = await upstream.text().catch(() => "");
        if (owner && upstream.status === 409 && parseOpenClawUpstreamDetails(details)?.code === "SCOPED_CHAT_REQUIRES_RUNTIME") {
          return { kind: "error", status: 409, body: {
            code: "SCOPED_CHAT_REQUIRES_RUNTIME", error: "Agent-scoped chat requires OpenClaw runtime.channel with session routing",
          } };
        }
        // Never replay a request after a timeout. The agent might have completed it.
        if (upstream.status === 504) return { kind: "error", status: 504, body: upstreamTimeout(corrId, details, target) };
        if (shouldTryNextOpenClawTarget(upstream.status)) {
          lastFailure = { details: details || `${target.name} transport unavailable`, offline: upstream.status === 503 };
          continue;
        }
        return { kind: "error", status: 502, body: { error: "Bridge error", code: "BRIDGE_ERROR", details } };
      }
      if (target.name === "bridge") daemonState.openClawBridgeHealth = { ok: true, ts: Date.now() };
      if (stream && upstream.body && upstream.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
        return { kind: "stream", reader: upstream.body.getReader(), target };
      }
      return { kind: "reply", reply: await upstream.json() };
    } catch (err: any) {
      if (isOpenClawBridgeTimeoutError(err)) {
        return { kind: "error", status: 504, body: buildOpenClawChannelTimeoutBody(corrId, target) };
      }
      if (target.name === "bridge") daemonState.openClawBridgeHealth = { ok: false, ts: Date.now(), error: err.message };
      lastFailure = { details: err.message, offline: true };
    }
  }
  const offline = lastFailure?.offline;
  return { kind: "error", status: offline ? 503 : 502, body: {
    error: offline ? "OpenClaw bridge unreachable" : "Bridge error",
    code: offline ? "BRIDGE_OFFLINE" : "BRIDGE_ERROR",
    details: lastFailure?.details,
  } };
}

export async function handleOpenclawRoutes(ctx: RequestContext): Promise<void> {
  const {
    req,
    res,
    agent,
    config,
    dashDb,
    opWallets,
    network,
    tracker,
    nodeVersion,
    nodeCommit,
    catchupTracker,
    extractionRegistry,
    fileStore,
    extractionStatus,
    assertionImportLocks,
    vectorStore,
    embeddingProvider,
    validTokens,
    apiHost,
    apiPortRef,
    url,
    path,
  } = ctx;


  // GET /api/openclaw-agents — discover connected OpenClaw agents
  if (req.method === "GET" && path === "/api/openclaw-agents") {
    try {
      const allAgents = await agent.findAgents({ framework: "OpenClaw" });
      const allConns = agent.node.libp2p.getConnections();
      const connectedPeers = new Set(
        allConns.map((c: any) => c.remotePeer.toString()),
      );
      const healthMap = agent.getPeerHealth();

      const enriched = allAgents.map((a: any) => {
        const isConnected = connectedPeers.has(a.peerId);
        const health = healthMap.get(a.peerId);
        return {
          peerId: a.peerId,
          name: a.name,
          description: a.description,
          framework: a.framework,
          connected: isConnected,
          lastSeen: health?.lastSeen ?? null,
          latencyMs: health?.latencyMs ?? null,
        };
      });
      return jsonResponse(res, 200, { agents: enriched });
    } catch (err: any) {
      return jsonResponse(res, 500, { error: err.message });
    }
  }

  // POST /api/chat-openclaw  { peerId: "...", text: "..." }
  // Sends a message to an OpenClaw agent via P2P and waits for a response.
  if (req.method === "POST" && path === "/api/chat-openclaw") {
    const body = await readBody(req, SMALL_BODY_BYTES);
    const { peerId: rawPeerId, text } = JSON.parse(body);
    if (!rawPeerId || !text)
      return jsonResponse(res, 400, { error: 'Missing "peerId" or "text"' });

    const peerId = await resolveNameToPeerId(agent, rawPeerId);
    if (!peerId)
      return jsonResponse(res, 404, {
        error: `Agent "${rawPeerId}" not found`,
      });

    const waitStart = Date.now();
    const sendResult = await agent.sendChat(peerId, text);
    try {
      dashDb.insertChatMessage({
        ts: Date.now(),
        direction: "out",
        peer: peerId,
        text,
        delivered: sendResult.delivered,
        messageId: sendResult.messageId,
      });
    } catch {
      /* never crash */
    }

    if (!sendResult.delivered) {
      return jsonResponse(res, 200, {
        delivered: false,
        reply: null,
        timedOut: false,
        error:
          sendResult.error ?? "Message not delivered — agent may be offline",
      });
    }

    // Wait for a reply from the OpenClaw agent (poll incoming messages)
    const TIMEOUT_MS = 30_000;
    const POLL_MS = 500;
    let reply: string | null = null;

    while (Date.now() - waitStart < TIMEOUT_MS) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      try {
        const rows = dashDb.getChatMessages({
          peer: peerId,
          since: waitStart - 100,
          limit: 10,
        });
        const incoming = rows.filter(
          (r: any) =>
            r.direction === "in" && r.ts >= waitStart && r.peer === peerId,
        );
        if (incoming.length > 0) {
          reply = incoming[incoming.length - 1].text;
          break;
        }
      } catch {
        /* ignore */
      }
    }

    return jsonResponse(res, 200, {
      delivered: true,
      reply: reply ?? null,
      timedOut: reply === null,
      waitMs: Date.now() - waitStart,
    });
  }

  // -----------------------------------------------------------------------
  // OpenClaw channel bridge — routes DKG UI messages through OpenClaw agent
  // -----------------------------------------------------------------------

  type OpenClawChannelPayloadInput = {
    text?: string;
    correlationId?: string;
    identity?: string;
    persistUserMessage?: unknown;
    attachmentRefs?: unknown;
    attachmentImportResults?: unknown;
    contextEntries?: unknown;
    contextGraphId?: unknown;
  };

  const buildVerifiedOpenClawChannelForwardPayload = async (
    payload: OpenClawChannelPayloadInput,
  ): Promise<
    | { ok: true; value: VerifiedOpenClawChannelForwardPayload }
    | { ok: false; error: string }
  > => {
    const normalizedAttachmentRefs = normalizeOpenClawAttachmentRefs(payload.attachmentRefs);
    if (payload.attachmentRefs != null && normalizedAttachmentRefs === undefined) {
      return { ok: false, error: 'Invalid "attachmentRefs"' };
    }
    const normalizedDirectAttachmentImportResults = normalizeOpenClawAttachmentImportResults(payload.attachmentImportResults);
    if (payload.attachmentImportResults != null && normalizedDirectAttachmentImportResults === undefined) {
      return { ok: false, error: 'Invalid "attachmentImportResults"' };
    }
    const normalizedContextPayload = normalizeOpenClawChatContextEntriesWithAttachmentImportResults(
      payload.contextEntries,
    );
    if (payload.contextEntries != null && normalizedContextPayload === undefined) {
      return { ok: false, error: 'Invalid "contextEntries"' };
    }
    const normalizedContextEntries = normalizedContextPayload?.contextEntries;
    const normalizedLegacyAttachmentImportResults = normalizedContextPayload?.attachmentImportResults;
    const normalizedAttachmentImportResults = dedupeOpenClawAttachmentImportResults(
      normalizedDirectAttachmentImportResults != null || normalizedLegacyAttachmentImportResults?.length
        ? [
          ...(normalizedDirectAttachmentImportResults ?? []),
          ...(normalizedLegacyAttachmentImportResults ?? []),
        ]
        : undefined,
    );
    const uiContextGraphId =
      typeof payload.contextGraphId === "string" && payload.contextGraphId.trim()
        ? payload.contextGraphId.trim()
        : undefined;
    if (payload.text !== undefined && typeof payload.text !== "string") {
      return { ok: false, error: 'Invalid "text"' };
    }
    const text = typeof payload.text === "string" ? payload.text : "";
    if (payload.persistUserMessage != null && typeof payload.persistUserMessage !== "string") {
      return { ok: false, error: 'Invalid "persistUserMessage"' };
    }
    const persistUserMessage =
      typeof payload.persistUserMessage === "string" && payload.persistUserMessage.trim()
        ? payload.persistUserMessage
        : undefined;
    if (!hasOpenClawChatTurnContent(
      text,
      normalizedAttachmentRefs,
      normalizedAttachmentImportResults,
      normalizedContextEntries,
    )) {
      return { ok: false, error: 'Missing "text"' };
    }
    const corrId = payload.correlationId ?? crypto.randomUUID();
    const attachmentRefs = await verifyOpenClawAttachmentRefsProvenance(
      agent,
      extractionStatus,
      normalizedAttachmentRefs,
    );
    if (payload.attachmentRefs != null && attachmentRefs === undefined) {
      return { ok: false, error: 'Invalid "attachmentRefs"' };
    }
    const attachmentImportResults = await verifyOpenClawAttachmentImportResultsProvenance(
      agent,
      extractionStatus,
      normalizedAttachmentImportResults,
    );
    if (
      (payload.attachmentImportResults != null || normalizedLegacyAttachmentImportResults?.length) &&
      attachmentImportResults === undefined
    ) {
      return { ok: false, error: 'Invalid "attachmentImportResults"' };
    }

    return {
      ok: true,
      value: {
        text,
        corrId,
        identity: payload.identity ?? "owner",
        ...(persistUserMessage ? { persistUserMessage } : {}),
        ...(attachmentRefs ? { attachmentRefs } : {}),
        verifiedContextEntries: [
          ...(normalizedContextEntries ?? []),
          ...buildOpenClawAttachmentImportContextEntries(attachmentImportResults),
        ],
        ...(uiContextGraphId ? { uiContextGraphId } : {}),
      },
    };
  };

  const stream = path === "/api/openclaw-channel/stream";
  if (req.method === "POST" && (stream || path === "/api/openclaw-channel/send")) {
    if (!requireNodeAdmin(actorFromRequestContext(ctx).authentication, res, `POST ${path}`, 'send messages to the operator\'s local agents')) return;
    const body = await readBody(req, SMALL_BODY_BYTES);
    let payload: OpenClawChannelPayloadInput;
    try {
      payload = JSON.parse(body);
    } catch {
      return jsonResponse(res, 400, { error: "Invalid JSON" });
    }
    const verified = await buildVerifiedOpenClawChannelForwardPayload(payload);
    if (!verified.ok) return jsonResponse(res, 400, { error: verified.error });

    const result = await forwardOpenClawChannel(ctx, verified.value, stream);
    if (result.kind === "error") return jsonResponse(res, result.status, result.body);
    const { corrId } = verified.value;
    if (result.kind === "reply") {
      if (!stream) return jsonResponse(res, 200, result.reply);
      // Gateways without stream support supply a single JSON reply.
      const text = result.reply.text ?? "";
      const correlationId = result.reply.correlationId ?? corrId;
      writeLocalAgentSseHead(res, corsHeaders(resolveCorsOrigin(req, daemonState.moduleCorsAllowed)));
      res.write(`data: ${JSON.stringify({ type: "final", text, correlationId })}\n\n`);
      res.end();
      return;
    }

    writeLocalAgentSseHead(res, corsHeaders(resolveCorsOrigin(req, daemonState.moduleCorsAllowed)));
    try {
      await pipeOpenClawStream(req, res, result.reader);
    } catch (err: any) {
      if (!res.writableEnded) {
        const event = isOpenClawBridgeTimeoutError(err)
          ? { type: "error", ...buildOpenClawChannelTimeoutBody(corrId, result.target) }
          : { type: "error", error: err.message };
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    }
    if (!res.writableEnded) res.end();
    return;
  }

  // POST /api/openclaw-channel/persist-turn  { sessionId, userMessage, assistantReply, attachmentRefs?, ... }
  // Called by the adapter to persist an OpenClaw turn into the `'chat-turns'`
  // Working Memory assertion of the `'agent-context'` context graph (the
  // ChatMemoryManager default since the openclaw-dkg-primary-memory retarget).
  // Uses the same ChatMemoryManager pathway as the node-owned local-agent
  // chat flow — chat-turn content never reaches Shared Working Memory in v1.
  // The write goes through `persistDurableChatTurn`, the daemon-wide owner of
  // durable-turn idempotency shared with Hermes and Prime Agent: a resent
  // `(sessionId, turnId)` is a duplicate, and a higher `persistenceState`
  // becomes a transition instead of a second exchange. Normalization and the
  // persistence step live in `./openclaw-persist-turn.ts`.
  if (req.method === 'POST' && path === '/api/openclaw-channel/persist-turn') {
    const body = await readBody(req, SMALL_BODY_BYTES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return jsonResponse(res, 400, { error: "Invalid JSON" });
    }

    const payload = normalizeOpenClawPersistTurnPayload(parsed);
    if ('error' in payload) return jsonResponse(res, 400, { error: payload.error });

    const verifiedAttachmentRefs = await verifyOpenClawAttachmentRefsProvenance(agent, extractionStatus, payload.attachmentRefs);
    if (payload.attachmentRefs != null && verifiedAttachmentRefs === undefined) {
      return jsonResponse(res, 400, { error: 'Invalid "attachmentRefs"' });
    }

    const target = openClawTurnWriter(ctx, parsed);
    if (!target.writer) return jsonResponse(res, target.status, { error: target.error });
    const result = await persistOpenClawTurn(target.writer, payload, verifiedAttachmentRefs);
    return jsonResponse(res, result.statusCode, result.body);
  }

  // GET /api/openclaw-channel/health — check if the channel bridge is reachable
  if (req.method === 'GET' && path === '/api/openclaw-channel/health') {
    return jsonResponse(res, 200, await probeOpenClawChannelHealth(config, ctx.bridgeAuthToken));
  }
}
