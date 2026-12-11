import { type VerifiedDurableBoundary } from '../../src/sync/durable-recovery-boundary-seed.js';
import { MemoryLayer, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri, type OperationContext } from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';
import { SYNC_PAGE_SIZE } from '../../src/dkg-agent-constants.js';
import { createGraphScopedDurableManifestPlan } from '../../src/sync/durable-integrity.js';
import { getSyncCheckpointKey, MemorySyncCheckpointStore, type DurableManifestDigest } from '../../src/sync/checkpoint/state.js';
import { deleteSyncPageCheckpoint, fetchSyncPages, type SyncPageResult } from '../../src/sync/requester/page-fetch.js';
import { runDurableSyncDetailed, runGraphOwnedDurableSyncDetailed, type DurableSyncContext, type DurableMetaContinuation, type DurableSyncFetchRequest, type DurableSyncGraphScopedStoreRequest } from '../../src/sync/requester/durable-sync.js';
import { processDurableBatchForWire } from '../../src/sync-verify-worker-impl.js';
import type { DurableBatchVerificationMode } from '../../src/sync-verify-worker.js';
import { uniformDurableSyncBudget } from '../durable-sync-test-helpers.js';

export const ctx = { operationId: 'manifest-continuation', operationName: 'sync' } as OperationContext;

let scenarioSequence = 0;
export function nextScenarioId() { return scenarioSequence++; }

export interface AssetFixture {
  ual: string;
  graph: string;
  payload: Quad[];
  meta: Quad[];
}

export function asset(
  contextGraphId: string,
  kaNumber: number,
  options: {
    tripleCount?: number;
    valuePrefix?: string;
    subGraphName?: string;
  } = {},
): AssetFixture {
  const tripleCount = options.tripleCount ?? 4;
  const ual = `did:dkg:hardhat:31337/0x00000000000000000000000000000000000000ef/${kaNumber}`;
  const scope = createGraphKnowledgeAssetScope(ual, '1');
  const graph = knowledgeAssetLayerGraphUri(
    contextGraphId,
    MemoryLayer.VerifiableMemory,
    scope,
    options.subGraphName,
  );
  const payload = Array.from({ length: tripleCount }, (_, index): Quad => ({
    subject: `urn:continuation:${kaNumber}:${index}`,
    predicate: 'urn:continuation:value',
    object: `"${options.valuePrefix ?? 'value'}-${index}"`,
    graph,
  }));
  const meta = generateGraphKnowledgeAssetMetadata({
    ual,
    contextGraphId,
    merkleRoot: computeFlatKCRootV10(payload, []),
    publisherPeerId: 'publisher-peer',
    accessPolicy: 'public',
    timestamp: new Date(0),
    assertionVersion: '1',
    publicTripleCount: payload.length,
    privateTripleCount: 0,
    assertionGraph: graph,
    ...(options.subGraphName ? { subGraphName: options.subGraphName } : {}),
  }, { status: 'tentative' });
  return { ual, graph, payload, meta };
}

export function ordered(fixtures: readonly AssetFixture[]): AssetFixture[] {
  return [...fixtures].sort((left, right) => left.graph.localeCompare(right.graph));
}

export function processBatch(
  dataQuads: Quad[],
  metaQuads: Quad[],
  _ctx: OperationContext,
  acceptUnverified: boolean,
  mode: DurableBatchVerificationMode,
) {
  const wire = processDurableBatchForWire(dataQuads, metaQuads, acceptUnverified, mode);
  return {
    verifiedData: wire.verifiedDataIndexes.map((index) => dataQuads[index]!),
    verifiedMeta: wire.verifiedMetaIndexes.map((index) => metaQuads[index]!),
    verifiedGraphScopedDataGraphs: wire.verifiedGraphScopedDataGraphs,
    consumedUnpersistedMetaTriples: wire.consumedUnpersistedMetaTriples,
    verifiedPrivateOnlyResponses: wire.verifiedPrivateOnlyResponses,
    totalFetchedDataQuads: wire.totalFetchedDataQuads,
    totalFetchedMetaQuads: wire.totalFetchedMetaQuads,
    rejectedKcs: wire.rejectedKcs,
    emptyResponses: wire.emptyResponses,
    metaOnlyResponses: wire.metaOnlyResponses,
    dataRejectedMissingMeta: wire.dataRejectedMissingMeta,
  };
}

export interface Round {
  readonly requireCompleteSnapshot?: boolean;
  readonly meta: Quad[];
  readonly dataPage: (offset: number) => Quad[] | Error;
}

export interface DataRequestEvidence {
  readonly offset: number;
  readonly syncSessionId: string | undefined;
  readonly manifestDigest: DurableManifestDigest | undefined;
}

export function createTwoRoundHarness(
  contextGraphId: string,
  remotePeerId: string,
  checkpointStore = new MemorySyncCheckpointStore(),
  exactAssetUals?: string[],
) {
  let currentRound: Round;
  let pendingRequest: {
    phase: 'data' | 'meta';
    offset: number;
    syncSessionId: string | undefined;
    manifestDigest: DurableManifestDigest | undefined;
  } | undefined;
  let responseSequence = 0;
  const parsedResponses = new Map<string, Quad[]>();
  const dataRequests: DataRequestEvidence[] = [];
  const storedAssetUals: string[] = [];
  const warnings: string[] = [];
  const heldAssetUals = new Set<string>();

  const fetch = async (request: DurableSyncFetchRequest): Promise<SyncPageResult> => fetchSyncPages({
    ctx: request.ctx,
    remotePeerId: request.remotePeerId,
    contextGraphId: request.contextGraphId,
    includeSharedMemory: false,
    phase: request.phase,
    graphUri: request.graphUri,
    deadline: request.fetchContext.deadline,
    syncPageTimeoutMs: 5_000,
    syncRouterAttempts: 1,
    syncPageRetryAttempts: 1,
    syncPageSize: SYNC_PAGE_SIZE,
    syncDeniedResponse: '#DENIED',
    debugSyncProgress: false,
    protocolSync: '/test/durable-manifest-continuation',
    checkpointStore,
    forceFreshSession: request.forceFreshSession,
    shouldStopAfterPage: request.shouldStopAfterPage,
    manifestDigest: request.manifestDigest,
    manifestPrefixDigestAtOffset: request.manifestPrefixDigestAtOffset,
    durableResumeBoundary: request.durableResumeBoundary,
    assetUals: request.exactAssetUals,
    buildSyncRequest: async (
      _contextGraphId,
      offset,
      _limit,
      _includeSharedMemory,
      _remotePeerId,
      phase,
      _snapshotRef,
      _sinceBatchId,
      syncSessionId,
    ) => {
      pendingRequest = {
        phase: phase as 'data' | 'meta',
        offset,
        syncSessionId,
        manifestDigest: request.manifestDigest,
      };
      if (phase === 'data') {
        dataRequests.push({ offset, syncSessionId, manifestDigest: request.manifestDigest });
      }
      return new TextEncoder().encode('request');
    },
    send: async () => {
      const pending = pendingRequest!;
      const page = pending.phase === 'meta'
        ? currentRound.meta
        : currentRound.dataPage(pending.offset);
      if (page instanceof Error) throw page;
      const quads = page;
      if (quads.length === 0) return new Uint8Array();
      const responseId = `response-${responseSequence++}`;
      parsedResponses.set(responseId, quads);
      return new TextEncoder().encode(responseId);
    },
    parseAndFilter: async (body) => {
      const quads = parsedResponses.get(body) ?? [];
      return { quads, totalQuads: quads.length };
    },
    logWarn: () => {},
    logInfo: () => {},
    logDebug: () => {},
  });

  const runDetailed = async (round: Round, durableMetaContinuation?: DurableMetaContinuation, durableResumeBoundary?: VerifiedDurableBoundary) => {
    currentRound = round;
    const context = {
      ctx,
      onVerifiedFullSnapshot: round.requireCompleteSnapshot ? async () => {} : undefined,
      remotePeerId,
      contextGraphIds: [contextGraphId],
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      contentProofs: { assertOwnership() {}, prove: async () => ({ assertCurrent() {}, close() {}, retain() {}, held: new Set(heldAssetUals) }) },
      fetchSyncPages: fetch,
      exactAssetSelectionFor: exactAssetUals
        ? () => ({ kind: 'ual-only', assetUals: exactAssetUals })
        : undefined,
      processDurableBatchInWorker: processBatch,
      storeInsert: async () => {},
      storeGraphScopedAsset: async (request: DurableSyncGraphScopedStoreRequest) => {
        storedAssetUals.push(request.asset.ual); heldAssetUals.add(request.asset.ual);
        return 'applied';
      },
      deleteCheckpoint: (key) => deleteSyncPageCheckpoint(checkpointStore, key),
      setCheckpoint: (key, checkpoint) => {
        if (checkpoint.binding) {
          checkpointStore.setManifestBoundOffset(
            key,
            checkpoint.offset,
            checkpoint.binding.manifestDigest,
            Date.now(),
            checkpoint.binding.manifestPrefixDigest,
            checkpoint.binding.terminal,
            checkpoint.responderSessionOffset,
          );
        }
        else checkpointStore.set(
          key,
          checkpoint.offset,
          Date.now(),
          checkpoint.responderSessionOffset,
        );
      },
      logInfo: () => {},
      logWarn: (_ctx, message) => { warnings.push(message); },
      logDebug: () => {},
    } satisfies DurableSyncContext;
    if (durableMetaContinuation || durableResumeBoundary) {
      const { contextGraphIds: _contextGraphIds, exactAssetSelectionFor: _exactAssetSelectionFor, ...shared } = context;
      return runGraphOwnedDurableSyncDetailed({ ...shared, contextGraphId,
        recovery: { meta: durableMetaContinuation ?? { requesterScope: 'candidate-test-meta' }, holdings: {}, boundary: durableResumeBoundary } });
    }
    return runDurableSyncDetailed(context);
  };

  const run = async (...args: Parameters<typeof runDetailed>) => (await runDetailed(...args)).result;
  return { checkpointStore, dataRequests, storedAssetUals, heldAssetUals, warnings, run, runDetailed };
}

export function makeScenario(
  name: string,
  makeGenerations: (contextGraphId: string) => { x: AssetFixture[]; y: AssetFixture[] },
) {
  const contextGraphId = `manifest-${name}-${scenarioSequence++}`;
  const remotePeerId = `peer-${name}-${scenarioSequence}`;
  const generations = makeGenerations(contextGraphId);
  return { contextGraphId, remotePeerId, ...generations };
}

export async function primeResumeRefusal(contextGraphId: string, remotePeerId: string, x: AssetFixture[], y: AssetFixture[], rebound: boolean) {
  const harness = createTwoRoundHarness(contextGraphId, remotePeerId);
  const prefix = x[0]!.payload;
  await harness.run({ meta: x.flatMap(entry => entry.meta), dataPage: () => prefix });
  const key = getSyncCheckpointKey(remotePeerId, contextGraphId, false, 'data');
  const established = harness.checkpointStore.get(key)!;
  deleteSyncPageCheckpoint(harness.checkpointStore, key);
  harness.checkpointStore.setManifestBoundOffset(key, established.offset, established.manifestDigest!, Date.now(), established.manifestPrefixDigest);
  const current = rebound ? y : x;
  const currentMeta = current.flatMap(entry => entry.meta);
  const currentDigest = createGraphScopedDurableManifestPlan(currentMeta, contextGraphId)!.manifestDigest;
  return { harness, prefix, key, established, current, currentMeta, currentDigest };
}
