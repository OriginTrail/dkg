// SPDX-License-Identifier: Apache-2.0
import { onTestFinished, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  MockChainAdapter,
  normalizeKnowledgeAssetUpdateIdentity,
  type KnowledgeAssetUpdateIdentity,
  type KnowledgeAssetUpdateMetadata,
  buildKnowledgeAssetUal,
} from '@origintrail-official/dkg-chain';
import {
  MemoryLayer,
  createGraphKnowledgeAssetScope,
  createOperationContext,
  knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import {
  ChainEventPoller,
  computeFlatKCRootV10,
  generateGraphKnowledgeAssetMetadata,
  readConfirmedGraphKnowledgeAssetMetadataEnvelope,
  storeKnowledgeAssetOperationPublicQuads,
  storeKnowledgeAssetWorkspaceHead,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../../src/index.js';
import { DKGAgentBase } from '../../src/dkg-agent-base.js';
import { packKnowledgeAssetIdFromIdentity } from '../../src/ka-identity.js';
import { materializeVerifiedGraphScopedAsset } from '../../src/sync/requester/graph-scoped-materialization.js';
import type { OrdinalOutcome } from '../../src/chain-reconciler.js';
import type { ContextGraphReconcileResult } from '../../src/vm-reconcile-service.js';
import { VmRefreshQueue, type VmRefreshTarget } from '../../src/vm-refresh.js';

export function recorder<A extends unknown[], R>(impl: (...args: A) => R) {
  const calls: A[] = [];
  const fn = (...args: A): R => {
    calls.push(args);
    return impl(...args);
  };
  return Object.assign(fn, { calls });
}

export const CG = '501';
export const ON_CHAIN_CG = 501n;
export const AUTHOR = '0x00000000000000000000000000000000000a0701';
const PUBLISHER = '0x2222222222222222222222222222222222222222';
export const PEER = '12D3KooWRefreshProviderPeer';

export const kaIdOf = (kaNumber: bigint) => packKnowledgeAssetIdFromIdentity({ agentAddress: AUTHOR, kaNumber });

export interface RefreshInternals {
  workLifetime: import('../../src/agent-work-lifetime.js').AgentWorkLifetime;
  store: TripleStore;
  chain: MockChainAdapter;
  subscribedContextGraphs: Map<string, {
    subscribed: boolean;
    coreHosted?: boolean;
    onChainId?: string;
    lastReconciledOrdinal?: number;
  }>;
  vmRefreshQueue: VmRefreshQueue;
  vmRefreshWorkers: Map<string, Promise<void>>;
  vmReconcileScheduling?: unknown;
  ensureVmReconcileScheduling(): {
    triggerLive(key: string): boolean;
    waitForIdle(key?: string): Promise<void>;
  };
  closeVmReconcileRotationState(): void;
  log: Record<'debug' | 'info' | 'warn', (...args: unknown[]) => void>;
  handleKAUpdatedNudge(
    kaId: bigint,
    merkleRoot: Uint8Array,
    ctx: ReturnType<typeof createOperationContext>,
    options?: { eventIdentity?: KnowledgeAssetUpdateIdentity; signal?: AbortSignal },
  ): Promise<VmRefreshTarget[]>;
  runVmRefreshesForCg(
    localCgId: string,
    onChainId: string,
    isTargetCurrent: () => boolean,
    signal?: AbortSignal,
  ): Promise<void>;
  startVmRefreshWorker(
    localCgId: string,
    onChainId: string,
    isTargetCurrent: () => boolean,
    signal?: AbortSignal,
  ): Promise<void> | undefined;
  runVmReconcileForCg(
    localCgId: string,
    source?: 'live' | 'periodic' | 'manual',
  ): Promise<ContextGraphReconcileResult>;
  vmRefreshPersistCeiling(): number | undefined;
  chainPoller: ChainEventPoller | null;
  getVmRefreshStatus(): { heldTargets: number; storeBusyScansTotal: number };
  reconcileChainOrdinal(
    localCgId: string,
    onChainCgId: bigint,
    ordinal: number,
    headBlock: number | undefined,
    options?: Record<string, never>,
  ): Promise<OrdinalOutcome>;
}

/** One version of a KA: its VM content, and the root and version the chain records. */
export interface KaVersion {
  readonly label: string;
  readonly assertionVersion: bigint;
}

export function contentOf(ual: string, version: KaVersion, localCgId = CG) {
  const scope = createGraphKnowledgeAssetScope(ual, version.assertionVersion);
  const assertionGraph = knowledgeAssetLayerGraphUri(localCgId, MemoryLayer.VerifiableMemory, scope);
  const dataQuads: Quad[] = [{
    subject: `urn:refresh:${scope.kaNumber}`,
    predicate: 'http://schema.org/name',
    object: `"${version.label}"`,
    graph: assertionGraph,
  }];
  const root = computeFlatKCRootV10(dataQuads.map((quad) => ({ ...quad, graph: '' })), []);
  return { assertionGraph, dataQuads, root };
}

/**
 * Install one confirmed version exactly as a verified durable fetch does, or,
 * given `txHash`, as the receipt-backed confirmation of that transaction.
 */
export async function materialize(
  store: TripleStore,
  ual: string,
  kaId: bigint,
  version: KaVersion,
  localCgId = CG,
  txHash?: string,
): Promise<string> {
  const { assertionGraph, dataQuads, root } = contentOf(ual, version, localCgId);
  return materializeVerifiedGraphScopedAsset({
    store,
    asset: {
      merkleRootHex: Buffer.from(root).toString('hex'),
      contextGraphId: localCgId,
      ual,
      assertionVersion: version.assertionVersion,
      assertionGraph,
      metaGraph: `did:dkg:context-graph:${localCgId}/_meta`,
      dataQuads,
      metadataQuads: generateGraphKnowledgeAssetMetadata({
        contextGraphId: localCgId,
        ual,
        merkleRoot: root,
        publisherPeerId: 'rfc64-finalized-catalog-v1',
        accessPolicy: 'public',
        allowedPeers: [],
        timestamp: new Date('2026-09-27T08:00:00.000Z'),
        assertionVersion: version.assertionVersion,
        authorAddress: AUTHOR,
        publicTripleCount: 1,
        privateTripleCount: 0,
        assertionGraph,
      }, {
        status: 'confirmed',
        confirmation: txHash === undefined
          ? {
              kind: 'finalized-materialization',
              provenance: {
                batchId: kaId,
                materializedVersion: { blockNumber: 100, txIndex: 0 },
              },
            }
          : {
              kind: 'transaction',
              provenance: {
                txHash,
                blockNumber: 100,
                blockTimestamp: 1_790_000_000,
                publisherAddress: PUBLISHER,
                batchId: kaId,
                chainId: 'mock:31337',
              },
            },
      }),
    },
  });
}

export async function localRootHex(store: TripleStore, ual: string, localCgId = CG): Promise<string | undefined> {
  const read = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, {
    contextGraphId: localCgId,
    ual,
  });
  return read.state === 'confirmed' ? ethers.hexlify(read.envelope.merkleRoot) : undefined;
}

export async function localVersion(store: TripleStore, ual: string): Promise<string | undefined> {
  const read = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId: CG, ual });
  return read.state === 'confirmed' ? read.envelope.assertionVersion : undefined;
}

/**
 * Stage one version in the graph's workspace with its head, as a share or a
 * StorageACK copy does: the chain's content of `content` when given, else a
 * draft of its own.
 */
export async function stageWorkspaceCopy(
  store: TripleStore,
  ual: string,
  assertionVersion: string,
  shareOperationId: string,
  content?: KaVersion,
): Promise<void> {
  const graphManager = new GraphManager(store);
  const scope = createGraphKnowledgeAssetScope(ual, assertionVersion);
  const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory, scope);
  const quads = content
    ? contentOf(ual, content).dataQuads.map((quad) => ({ ...quad, graph }))
    : [{
        subject: `urn:refresh:${shareOperationId}`,
        predicate: 'http://schema.org/name',
        object: `"${shareOperationId}"`,
        graph,
      }];
  await store.insert(quads);
  await storeKnowledgeAssetOperationPublicQuads({
    store,
    graphManager,
    contextGraphId: CG,
    shareOperationId,
    kaUal: scope.ual,
    assertionVersion: scope.assertionVersion,
    quads,
    privateTripleCount: 0,
    publisherPeerId: '12D3KooWRefreshPublisher',
  });
  await storeKnowledgeAssetWorkspaceHead({
    store,
    graphManager,
    contextGraphId: CG,
    shareOperationId,
    kaUal: scope.ual,
    assertionVersion: scope.assertionVersion,
  });
}

export function refreshFixture() {
  const members: DKGAgent[] = [];
  const restores: Array<() => void | Promise<void>> = [];
  const releases = new Set<() => void>();
  function stall<T>() {
    const gate = Promise.withResolvers<T>();
    // An assertion can fail before even handing the gate to its consumer.
    void gate.promise.catch(() => {});
    releases.add(() => gate.reject(new Error('fixture retired')));
    return gate;
  }
  async function close() {
    for (const release of releases) release();
    releases.clear();
    const stopped = await Promise.allSettled(members.splice(0).map(member => member.stop()));
    for (const result of stopped) if (result.status === 'rejected') throw result.reason;
  }
  onTestFinished(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    try { await close(); } finally { for (const restore of restores) await restore(); }
  });
  const registerAgent = (agent: DKGAgent) => {
    members.push(agent);
    return agent;
  };
  /** Shorten one of the refresh lane's time bounds for this test. */
  function overrideRefreshBound(
    name: 'VM_REFRESH_CHAIN_READ_TIMEOUT_MS' | 'VM_REFRESH_PEER_STEP_TIMEOUT_MS' | 'VM_REFRESH_ATTEMPT_TIMEOUT_MS',
    value: number,
  ): void {
    const original = Object.getOwnPropertyDescriptor(DKGAgentBase, name)!;
    Object.defineProperty(DKGAgentBase, name, { ...original, value });
    restores.unshift(() => {
      Object.defineProperty(DKGAgentBase, name, original);
    });
  }
  return {
    registerAgent, stall, close,
    afterStop: (fn: () => Promise<void>) => restores.push(fn),
    overrideRefreshBound,
    bootMember: (options?: Parameters<typeof createMember>[1]) => createMember(registerAgent, options),
  };
}


/** Let the graph's refresh worker, when one runs, finish. */
export async function refreshWorkerSettled(internals: RefreshInternals, localCgId = CG): Promise<void> {
  await internals.vmRefreshWorkers.get(localCgId);
}

export function logLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => String(call[1]));
}

/**
 * A member node holding confirmed VM copies of KAs in graph 501, whose ordinal
 * cursor has already settled every registration. The chain double answers each
 * KA's current version from `chainVersions`; the peer transport materializes
 * that version, or nothing while `peerHasCurrent` is false.
 */
async function createMember(register: (agent: DKGAgent) => DKGAgent, options: {
  kaNumbers?: readonly bigint[];
  /** Connected peers, in connection order; the curator roster is empty when set. */
  peers?: readonly string[];
  /** Peers that serve the current version; every peer does when unset. */
  holders?: readonly string[];
  /** The graph's curators, asked first; overrides the default roster. */
  curators?: readonly string[];
  /** Hold the registry read until the test or fixture retires it. */
  curatorResolution?: Promise<void>;
  /** The connect step for one candidate; returns at once when unset. */
  connect?: (peerId: string, signal: AbortSignal | undefined) => Promise<void>;
  /** The transfer from one prepared peer; runs before the responder when set. */
  beforeFetch?: (peerId: string) => Promise<void>;
  /** Keep the responder on the version chosen when its transfer began. */
  captureVersionAtFetchStart?: boolean;
} = {}) {
  const kaNumbers = options.kaNumbers ?? [7n];
  const peers = options.peers ?? [PEER];
  const chain = new MockChainAdapter();
  const agent = register(await DKGAgent.create({ name: 'VmRefreshMember', chainAdapter: chain }));
  const internals = agent as unknown as RefreshInternals;
  (agent as unknown as { node: unknown }).node = {
    peerId: '12D3KooWRefreshMemberSelf',
    libp2p: {
      getPeers: () => [],
      getConnections: () => peers.map((peerId) => ({ remotePeer: { toString: () => peerId } })),
    },
  };
  agent.canReadContextGraph = async () => true;

  const kas = kaNumbers.map((kaNumber) => ({
    kaNumber,
    kaId: kaIdOf(kaNumber),
    ual: buildKnowledgeAssetUal(chain.chainId, AUTHOR, kaNumber),
  }));
  const chainVersions = new Map<bigint, KaVersion>();
  // The version before each KA's latest update, for a chain read that has not
  // seen that update yet.
  const previousVersions = new Map<bigint, KaVersion>();
  /**
   * What the chain double's reads see: the pinned view's block, and whether
   * the live root read (a lagging endpoint) or the pinned view (a confirmation
   * depth above one) still predates each KA's latest update.
   */
  const view = { blockNumber: 100, laggingRoot: false, laggingSnapshot: false };
  const versionSeen = (kaId: bigint, lagging: boolean): KaVersion | undefined =>
    (lagging ? previousVersions.get(kaId) : undefined) ?? chainVersions.get(kaId);
  for (const ka of kas) {
    const v1: KaVersion = { label: `A-${ka.kaNumber}`, assertionVersion: 1n };
    chainVersions.set(ka.kaId, v1);
    chain.__registerKC({
      kaId: ka.kaId,
      contextGraphId: ON_CHAIN_CG,
      merkleRootHex: ethers.hexlify(contentOf(ka.ual, v1).root),
      chunks: [],
    });
    await materialize(internals.store, ka.ual, ka.kaId, v1);
  }
  const uals = new Map(kas.map((ka) => [ka.ual, ka]));
  // Every registration is settled: the ordinal walk has nothing left to visit.
  internals.subscribedContextGraphs.set(CG, {
    subscribed: true,
    onChainId: CG,
    lastReconciledOrdinal: kas.length,
  });

  const rootReads = recorder(async (kaId: bigint) => {
    const version = versionSeen(kaId, view.laggingRoot);
    const ka = kas.find((candidate) => candidate.kaId === kaId);
    if (!version || !ka) throw new Error(`unknown KA ${kaId}`);
    return contentOf(ka.ual, version).root;
  });
  chain.getLatestMerkleRoot = rootReads;
  const snapshotReads = recorder(async (kaId: bigint) => {
    const version = versionSeen(kaId, view.laggingSnapshot);
    const ka = kas.find((candidate) => candidate.kaId === kaId);
    if (!version || !ka) return null;
    return {
      latestRoot: ethers.hexlify(contentOf(ka.ual, version).root),
      rootCount: version.assertionVersion,
      latestAuthor: AUTHOR,
      latestPublisher: PUBLISHER,
      blockNumber: view.blockNumber,
    };
  });
  chain.readKnowledgeAssetVersionSnapshot = snapshotReads as typeof chain.readKnowledgeAssetVersionSnapshot;
  chain.getKAContextGraphId = async () => ON_CHAIN_CG;

  const transport = { peerHasCurrent: true };
  const fetches = recorder(async (
    peerId: string,
    _localCgId: string,
    requested: readonly string[],
    fetchOptions?: { exactFetchPurpose?: 'vm-update-refresh' },
  ) => {
    void fetchOptions;
    const captured = options.captureVersionAtFetchStart
      ? new Map(requested.map((ual) => {
          const ka = uals.get(ual);
          return [ual, ka ? chainVersions.get(ka.kaId) : undefined] as const;
        }))
      : undefined;
    await options.beforeFetch?.(peerId);
    if (transport.peerHasCurrent && (options.holders === undefined || options.holders.includes(peerId))) {
      for (const ual of requested) {
        const ka = uals.get(ual);
        const version = captured ? captured.get(ual) : ka ? chainVersions.get(ka.kaId) : undefined;
        if (ka && version) await materialize(internals.store, ual, ka.kaId, version);
      }
    }
    return { result: {}, disposition: transport.peerHasCurrent ? 'found' : 'clean-absent' };
  });
  const connects = recorder(async (peerId: string, connectOptions: { signal?: AbortSignal } = {}) => {
    await options.connect?.(peerId, connectOptions.signal);
  });
  Object.assign(agent as unknown as Record<string, unknown>, {
    resolveCuratorPeerIdsForCg: async () => {
      if (options.curatorResolution) await options.curatorResolution;
      return {
        peerIds: options.curators ?? (options.peers === undefined ? [PEER] : []),
        curatorIsLocal: false,
        legacyTripleResolved: false,
      };
    },
    ensurePeerConnected: connects,
    waitForSyncProtocol: async () => true,
    ensurePeerAdmittedForRecovery: async () => true,
    syncExactKnowledgeAssetsFromPeerDetailed: fetches,
  });

  /** Move one KA's on-chain version, as a confirmed `/api/update` does. */
  const updateOnChain = (kaNumber: bigint, version: KaVersion): Uint8Array => {
    const ka = kas.find((candidate) => candidate.kaNumber === kaNumber)!;
    previousVersions.set(ka.kaId, chainVersions.get(ka.kaId)!);
    chainVersions.set(ka.kaId, version);
    return contentOf(ka.ual, version).root;
  };
  return {
    agent,
    chain,
    internals,
    kas,
    updateOnChain,
    view,
    rootReads,
    snapshotReads,
    fetches,
    transport,
    connects,
  };
}

export function nudgeOptions(metadata: KnowledgeAssetUpdateMetadata & { signal?: AbortSignal }) {
  return { eventIdentity: normalizeKnowledgeAssetUpdateIdentity(metadata), signal: metadata.signal };
}

export const ctx = createOperationContext('system');
