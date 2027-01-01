/**
 * Real agents for the list of a member who shares public assets into a curator's graph: the shares go
 * through the share's own durable writes, observer, inventory and signed catalog.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { multiaddr } from '@multiformats/multiaddr';
import {
  MemoryLayer,
  assertCanonicalGraphScopedAuthorSealV1,
  buildAssertionSealQuads,
  buildAuthorAttestationTypedData,
  computeAuthorCatalogScopeDigestV1,
  computeSwmAuthorInventoryScopeDigestV1,
  contextGraphAssertionUri,
  contextGraphMetaUri,
  createGraphKnowledgeAssetScope,
  createOperationContext,
  knowledgeAssetLayerGraphUri,
  type AssertionSeal,
  type CanonicalGraphScopedAuthorSealV1,
  type CatalogSealDeploymentProfileV1,
  type ContextGraphIdV1,
  type Digest32V1,
  type EvmAddressV1,
  type NetworkIdV1,
  type TimestampMsV1,
} from '@origintrail-official/dkg-core';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import {
  computeFlatKCRootV10,
  generateGraphKnowledgeAssetMetadata,
  storeKnowledgeAssetOperationPublicQuads,
  storeKnowledgeAssetWorkspaceHead,
  workspacePublicQuadsDigest,
} from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { afterEach, vi } from 'vitest';
import { DKGAgent } from '../../src/index.js';
import {
  reconcileFinalizedSwmTwinFromCatalogProjection,
  type FinalizedSwmTwinCatalogProjectionEvidence,
} from '../../src/sync/requester/finalized-swm-twin-reconciliation.js';

export const MEMBER_WALLET = new ethers.Wallet(`0x${'64'.repeat(32)}`);
export const MEMBER = MEMBER_WALLET.address.toLowerCase() as EvmAddressV1;
const CURATOR = `0x${'c1'.repeat(20)}` as EvmAddressV1;
const NETWORK_ID = 'otp:20430' as NetworkIdV1;
export const CONTEXT_GRAPH_ID = `${CURATOR}/curated-public` as ContextGraphIdV1;
const KAV10 = '0x4444444444444444444444444444444444444444' as EvmAddressV1;
const DEPLOYMENT = Object.freeze({
  networkId: NETWORK_ID,
  assertedAtChainId: '20430',
  assertedAtKav10Address: KAV10,
}) as CatalogSealDeploymentProfileV1;
const PRIVATE_ROOT = `0x${'5e'.repeat(32)}` as Digest32V1;
const DELEGATION_EXPIRES_AT = '1893456000000' as TimestampMsV1;
export const INVENTORY_SCOPE_DIGEST = computeSwmAuthorInventoryScopeDigestV1({
  networkId: NETWORK_ID,
  contextGraphId: CONTEXT_GRAPH_ID,
  governanceChainId: null,
  governanceContractAddress: null,
  ownershipTransitionDigest: null,
  subGraphName: null,
  authorAddress: MEMBER,
  era: '0' as never,
});
const CATALOG_SCOPE_DIGEST = computeAuthorCatalogScopeDigestV1({
  networkId: NETWORK_ID,
  contextGraphId: CONTEXT_GRAPH_ID,
  governanceChainId: null,
  governanceContractAddress: null,
  ownershipTransitionDigest: null,
  subGraphName: null,
  authorAddress: MEMBER,
  era: '0' as never,
  bucketCount: '1' as never,
});

const agents: DKGAgent[] = [];
const tempDirs: string[] = [];

/** After each test: stop the agents and remove their folders. */
export function stopAgentsAfterEach(): void {
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const agent of agents.splice(0)) {
      try { await agent.stop(); } catch { /* best-effort */ }
    }
    await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });
}

/** Where a node keeps its data. */
export interface NodeDataV1 { readonly dataDir: string; readonly store: OxigraphStore }

export async function nodeData(name: string): Promise<NodeDataV1> {
  const dataDir = await mkdtemp(join(tmpdir(), `dkg-rfc64-${name}-`));
  tempDirs.push(dataDir);
  return { dataDir, store: new OxigraphStore() };
}

/** With the `data` of an agent that was stopped, this is the same node after a restart. */
export async function startAgent(name: string, announcementPeers: readonly string[] = [], data?: NodeDataV1): Promise<DKGAgent> {
  const { dataDir, store } = data ?? await nodeData(name);
  const agent = await DKGAgent.create({
    name,
    dataDir,
    listenHost: '127.0.0.1',
    listenPort: 0,
    bootstrapPeers: [],
    nodeRole: 'edge',
    store,
    syncSharedMemoryOnConnect: false,
    syncReconcilerEnabled: false,
    vmReconcilerEnabled: false,
    syncOnConnectEnabled: false,
    durableSyncEnabled: false,
    agentProfileHeartbeatMs: 0,
    rfc64CatalogDeploymentProfile: DEPLOYMENT,
    rfc64PublicCatalogAutoPublish: {
      peers: announcementPeers,
      catalogIssuerDelegationExpiresAt: DELEGATION_EXPIRES_AT,
    },
  });
  agents.push(agent);
  vi.spyOn(agent, 'getCustodialAgentPrivateKey').mockReturnValue(MEMBER_WALLET.privateKey);
  await agent.start();
  agent.acceptOpenContextGraphPolicyV1({
    networkId: NETWORK_ID,
    contextGraphId: CONTEXT_GRAPH_ID,
    ownerAddress: CURATOR,
  });
  return agent;
}

export async function connectBothWays(a: DKGAgent, b: DKGAgent): Promise<void> {
  const tcp = (agent: DKGAgent) => {
    const address = agent.multiaddrs.find((candidate) => candidate.includes('/tcp/'));
    if (address === undefined) throw new Error('agent has no TCP multiaddr');
    return multiaddr(address);
  };
  await a.node.libp2p.dial(tcp(b));
  await b.node.libp2p.dial(tcp(a));
}

export async function whenDelivered(author: DKGAgent, receiver: DKGAgent): Promise<void> {
  await author.whenRfc64CatalogHeadDeliveryIdleV1();
  await receiver.whenRfc64PublicCatalogReceiverIdleV1();
}

export interface SharedAssetV1 {
  readonly kaUal: CanonicalGraphScopedAuthorSealV1['kaUal'];
  readonly assertionVersion: string;
  readonly seal: CanonicalGraphScopedAuthorSealV1;
  readonly quads: readonly Quad[];
}

/** The member's share of one public asset, through the share's own durable writes and observer. */
export async function share(
  agent: DKGAgent,
  kaNumber: bigint,
  assertionCoordinate: string,
  version: string | { lifecycleAddress: EvmAddressV1 } = '1',
  settle = true,
  accessPolicy: 'public' | 'ownerOnly' = 'public',
  privateOnly = false,
  /** Another text under the same version: a share that is revised before it is published. */
  revision = '',
  /** Shares are a second apart, in the order of their numbers, unless the test says otherwise. */
  sharedAt?: Date,
): Promise<SharedAssetV1> {
  const assertionVersion = typeof version === 'string' ? version : '1';
  const lifecycleAddress = typeof version === 'string' ? KAV10 : version.lifecycleAddress;
  const quads: readonly Quad[] = privateOnly ? [] : [{
    subject: `https://example.org/member-asset-${kaNumber}`,
    predicate: 'https://schema.org/name',
    object: `"Member asset ${kaNumber}${revision}"`,
    graph: '',
  }];
  const seal = await memberSeal(kaNumber, quads, assertionVersion, privateOnly ? PRIVATE_ROOT : undefined, lifecycleAddress);
  const assertionSeal = assertionSealFromCanonical(seal);
  const shareOperationId = `${assertionCoordinate}-share-${assertionVersion}${revision}`;
  const assertionUri = contextGraphAssertionUri(CONTEXT_GRAPH_ID, MEMBER, assertionCoordinate);
  // A new version's seal replaces the assertion's previous one.
  await agent.store.deleteByPattern({ graph: contextGraphMetaUri(CONTEXT_GRAPH_ID), subject: assertionUri });
  await agent.store.insert(buildAssertionSealQuads({
    assertionUri,
    metaGraph: contextGraphMetaUri(CONTEXT_GRAPH_ID),
    merkleRoot: assertionSeal.merkleRoot,
    authorAddress: assertionSeal.authorAddress,
    authorAttestationR: assertionSeal.authorAttestationR,
    authorAttestationVS: assertionSeal.authorAttestationVS,
    authorSchemeVersion: assertionSeal.authorSchemeVersion,
    chainId: assertionSeal.chainId,
    kav10Address: assertionSeal.kav10Address,
    reservedKaId: assertionSeal.reservedKaId!,
    finalizedAtIso: assertionSeal.finalizedAtIso,
    contentScopeVersion: assertionSeal.contentScopeVersion!,
    kaUal: assertionSeal.kaUal!,
    assertionVersion: assertionSeal.assertionVersion!,
    publicTripleCount: assertionSeal.publicTripleCount!,
    privateTripleCount: assertionSeal.privateTripleCount!,
    ...(assertionSeal.privateMerkleRoot ? { privateMerkleRoot: assertionSeal.privateMerkleRoot } : {}),
  }));
  const graphManager = new GraphManager(agent.store);
  await storeKnowledgeAssetOperationPublicQuads({
    store: agent.store,
    graphManager,
    contextGraphId: CONTEXT_GRAPH_ID,
    shareOperationId,
    kaUal: seal.kaUal,
    assertionVersion: seal.assertionVersion,
    quads,
    privateTripleCount: privateOnly ? 1 : 0,
    ...(privateOnly ? { privateMerkleRoot: ethers.getBytes(PRIVATE_ROOT) } : {}),
    publisherPeerId: agent.peerId,
    accessPolicy,
    agentAddress: MEMBER,
    timestamp: sharedAt ?? new Date(Date.parse(seal.assertionFinalizedAt) + Number(kaNumber) * 1000),
  });
  await storeKnowledgeAssetWorkspaceHead({
    store: agent.store,
    graphManager,
    contextGraphId: CONTEXT_GRAPH_ID,
    kaUal: seal.kaUal,
    assertionVersion: seal.assertionVersion,
    shareOperationId,
  });
  await agent.afterDurableSwmPromotionV1({
    contextGraphId: CONTEXT_GRAPH_ID,
    assertionCoordinate,
    lifecycleAgentAddress: MEMBER,
    shareOperationId,
    ctx: createOperationContext('share'),
  });
  if (settle) await agent.awaitInFlightRfc64SwmInventoryObserversV1();
  return Object.freeze({ kaUal: seal.kaUal, assertionVersion: seal.assertionVersion, seal, quads });
}

/** The curator's confirmed publication of the member's asset, as the member's node stores it. */
export async function writeCuratorPublication(agent: DKGAgent, asset: SharedAssetV1): Promise<void> {
  const vmGraph = knowledgeAssetLayerGraphUri(
    CONTEXT_GRAPH_ID,
    MemoryLayer.VerifiableMemory,
    createGraphKnowledgeAssetScope(asset.kaUal, asset.assertionVersion),
  );
  await agent.store.insert([
    ...asset.quads.map((quad) => ({ ...quad, graph: vmGraph })),
    ...generateGraphKnowledgeAssetMetadata({
      contextGraphId: CONTEXT_GRAPH_ID,
      ual: asset.kaUal,
      merkleRoot: ethers.getBytes(asset.seal.assertionMerkleRoot),
      publisherPeerId: 'curator-publisher',
      accessPolicy: 'public',
      allowedPeers: [],
      timestamp: new Date(asset.seal.assertionFinalizedAt),
      assertionVersion: asset.assertionVersion,
      authorAddress: MEMBER,
      publicTripleCount: asset.quads.length,
      privateTripleCount: 0,
      assertionGraph: vmGraph,
    }, {
      status: 'confirmed',
      confirmation: {
        kind: 'finalized-materialization',
        provenance: {
          batchId: BigInt(asset.seal.reservedKaId),
          materializedVersion: { blockNumber: 124, txIndex: 0 },
        },
      },
    }),
  ]);
}

function twinEvidence(asset: SharedAssetV1): FinalizedSwmTwinCatalogProjectionEvidence {
  return Object.freeze({
    contextGraphId: CONTEXT_GRAPH_ID,
    kaUal: asset.kaUal,
    assertionVersion: asset.assertionVersion,
    publicQuadsDigest: workspacePublicQuadsDigest(asset.quads),
    publicQuadsCount: asset.quads.length,
    privateTripleCount: 0,
    expectedMerkleRoot: asset.seal.assertionMerkleRoot,
  });
}

/** The finalization handler's own twin step on the member's node: retire the twin, then finish it. */
export async function finalizationRetiresTwin(agent: DKGAgent, asset: SharedAssetV1): Promise<void> {
  const handler = agent.getOrCreateFinalizationHandler() as unknown as {
    reconcileConfirmedGraphScopedSwmTwin: (
      evidence: FinalizedSwmTwinCatalogProjectionEvidence,
      ctx: ReturnType<typeof createOperationContext>,
    ) => Promise<void>;
  };
  await handler.reconcileConfirmedGraphScopedSwmTwin(twinEvidence(asset), createOperationContext('publish'));
}

/** Only the twin's shared-memory copy goes, without the step that finishes a retirement. */
export async function retireTwinOnly(agent: DKGAgent, asset: SharedAssetV1): Promise<string> {
  const ctx = createOperationContext('publish');
  return reconcileFinalizedSwmTwinFromCatalogProjection({
    store: agent.store,
    writeLocks: (agent as unknown as { writeLocks: Map<string, Promise<void>> }).writeLocks,
    evidence: twinEvidence(asset),
    retire: (candidate) => agent.retireFinalizedSwmTwinCandidate(candidate, ctx),
  });
}

export function inventoryRows(agent: DKGAgent): readonly string[] {
  return (agent.readRfc64SwmAuthorInventorySnapshotV1({
    inventoryScopeDigest: INVENTORY_SCOPE_DIGEST,
    authorAddress: MEMBER,
  })?.rows ?? []).map((row) => row.kaUal).sort();
}

export function memberCatalog(agent: DKGAgent) {
  return agent.readRfc64AppliedCatalogHeadV1({
    catalogScopeDigest: CATALOG_SCOPE_DIGEST,
    authorAddress: MEMBER,
  });
}

export function projectionRepair(agent: DKGAgent) {
  return agent.readRfc64SwmCatalogProjectionSupervisorStatusV1()?.repairs.find(
    (repair) => repair.contextGraphId === CONTEXT_GRAPH_ID && repair.authorAddress === MEMBER,
  );
}

/** Holds the next signature the agent's author signer makes until released. */
export function holdNextInventorySignature(agent: DKGAgent) {
  let release!: () => void;
  let markEntered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  const createSigner = agent.createRfc64CatalogAuthorSignerV1.bind(agent);
  vi.spyOn(agent, 'createRfc64CatalogAuthorSignerV1').mockImplementationOnce((authorAddress, signal) => {
    const signer = createSigner(authorAddress, signal);
    return Object.freeze({
      ...signer,
      signMessage: async (message: Uint8Array) => {
        markEntered();
        await gate;
        return signer.signMessage(message);
      },
    });
  });
  return { entered, release };
}

/** The graph's authoring lane, as a finalized private graph's: its catalog keeps finalized rows. */
export function asFinalizedPrivateLane(agent: DKGAgent) {
  return asPrivateLane(agent, { projectionTargetPolicy: 'monotonic-union', acceptsFinalizedVmRepair: true });
}

export function asPrivateLane(agent: DKGAgent, fields: Record<string, unknown>) {
  type LaneDecision = { status: string; lane?: Record<string, unknown> };
  const lanes = agent as unknown as {
    resolveRfc64CatalogAuthoringLaneDecisionV1: (contextGraphId: string, subGraphName: string | null) => LaneDecision;
  };
  const decide = lanes.resolveRfc64CatalogAuthoringLaneDecisionV1.bind(agent);
  return vi.spyOn(lanes, 'resolveRfc64CatalogAuthoringLaneDecisionV1').mockImplementation((contextGraphId, subGraphName) => {
    const decision = decide(contextGraphId, subGraphName);
    return decision.status !== 'active' ? decision : {
      ...decision,
      lane: { ...decision.lane, kind: 'private', ...fields },
    };
  });
}

export function neverExpires(agent: DKGAgent): void {
  (agent as unknown as { config: { sharedMemoryTtlMs?: number } }).config.sharedMemoryTtlMs = 0;
}

/** The clean-up of shared memory; the shares of these tests are older than its limit. Answers how many it removed. */
export async function expireShares(agent: DKGAgent): Promise<number> {
  await agent.store.insert([{
    subject: `did:dkg:context-graph:${CONTEXT_GRAPH_ID}`, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
    object: 'https://dkg.network/ontology#ContextGraph', graph: contextGraphMetaUri(CONTEXT_GRAPH_ID),
  }]);
  return agent.cleanupExpiredSharedMemory();
}

/** The asset's shared copy once more, under another operation, which the head names from now on. */
export async function storeSharedCopy(agent: DKGAgent, asset: SharedAssetV1, shareOperationId: string): Promise<void> {
  const copy = {
    store: agent.store,
    graphManager: new GraphManager(agent.store),
    contextGraphId: CONTEXT_GRAPH_ID,
    shareOperationId,
    kaUal: asset.kaUal,
    assertionVersion: asset.assertionVersion,
  };
  await storeKnowledgeAssetOperationPublicQuads({
    ...copy,
    quads: asset.quads,
    privateTripleCount: 0,
    publisherPeerId: agent.peerId,
    accessPolicy: 'public',
    agentAddress: MEMBER,
    timestamp: new Date(),
  });
  await storeKnowledgeAssetWorkspaceHead(copy);
}

const sharedGraph = (asset: SharedAssetV1): string => knowledgeAssetLayerGraphUri(
  CONTEXT_GRAPH_ID, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(asset.kaUal, asset.assertionVersion));

export async function sharedCopy(agent: DKGAgent, asset: SharedAssetV1): Promise<boolean> {
  return agent.store.hasGraph(sharedGraph(asset));
}

/** The text a node holds for a share. Another text under the same version is in the same place. */
export async function sharedText(agent: DKGAgent, asset: SharedAssetV1): Promise<readonly string[]> {
  const found = await agent.store.query(`SELECT ?text WHERE { GRAPH <${sharedGraph(asset)}> { ?asset ?property ?text } }`);
  return found.type === 'bindings' ? found.bindings.map(({ text }) => text!) : [];
}

export function healCounts(agent: DKGAgent) {
  return agent.readRfc64SwmCatalogProjectionSupervisorStatusV1()?.finalizedRowHeal;
}

/** `promise`, or a rejection once `ms` passed without it settling. */
export function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { setTimeout(() => reject(new Error(`not settled within ${ms} ms`)), ms).unref?.(); }),
  ]);
}

/** Holds the next signature any wallet makes, below the signer's own cancellation, until released. */
export function holdNextWalletSignature() {
  let release!: () => void;
  let markEntered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  const sign = ethers.BaseWallet.prototype.signMessage;
  const spy = vi.spyOn(ethers.BaseWallet.prototype, 'signMessage').mockImplementationOnce(async function (this: ethers.BaseWallet, message) {
    markEntered();
    await gate;
    return sign.call(this, message);
  });
  return { entered, release, restore: () => spy.mockRestore() };
}

export function captured(agent: DKGAgent, level: 'info' | 'warn'): string[] {
  const lines: string[] = [];
  const log = (agent as unknown as { log: Record<'info' | 'warn', (ctx: unknown, message: string) => void> }).log;
  const original = log[level].bind(log);
  vi.spyOn(log, level).mockImplementation((ctx, message) => {
    lines.push(message);
    original(ctx, message);
  });
  return lines;
}

export function causes(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (let current = error; current instanceof Error && chain.length < 8; current = current.cause) {
    chain.push(current);
  }
  return chain;
}

async function memberSeal(
  kaNumber: bigint,
  publicQuads: readonly Quad[],
  assertionVersion: string,
  privateRoot: Digest32V1 | undefined,
  lifecycleAddress: EvmAddressV1,
): Promise<CanonicalGraphScopedAuthorSealV1> {
  const kaId = ((BigInt(MEMBER) << 96n) | kaNumber).toString();
  const assertionMerkleRoot = ethers.hexlify(computeFlatKCRootV10([...publicQuads], privateRoot ? [ethers.getBytes(privateRoot)] : [])) as Digest32V1;
  const typedData = buildAuthorAttestationTypedData({
    chainId: BigInt(DEPLOYMENT.assertedAtChainId),
    kav10Address: lifecycleAddress,
    merkleRoot: ethers.getBytes(assertionMerkleRoot),
    authorAddress: MEMBER,
    reservedKaId: BigInt(kaId),
  });
  const signature = ethers.Signature.from(await MEMBER_WALLET.signTypedData(
    typedData.domain,
    typedData.types,
    typedData.message,
  ));
  const seal = {
    assertionMerkleRoot,
    authorAddress: MEMBER,
    authorAttestationR: signature.r,
    authorAttestationVS: signature.yParityAndS,
    authorSchemeVersion: '1',
    assertedAtChainId: DEPLOYMENT.assertedAtChainId,
    assertedAtKav10Address: lifecycleAddress,
    reservedKaId: kaId,
    assertionFinalizedAt: '2026-07-19T12:34:56.789Z',
    contentScopeVersion: '2',
    kaUal: `did:dkg:${NETWORK_ID}/${MEMBER}/${kaNumber}`,
    assertionVersion,
    publicTripleCount: String(publicQuads.length),
    privateTripleCount: privateRoot ? '1' : '0',
    privateMerkleRoot: privateRoot ?? null,
  } as unknown as CanonicalGraphScopedAuthorSealV1;
  assertCanonicalGraphScopedAuthorSealV1(seal);
  return seal;
}

function assertionSealFromCanonical(seal: CanonicalGraphScopedAuthorSealV1): AssertionSeal {
  return {
    merkleRoot: ethers.getBytes(seal.assertionMerkleRoot),
    authorAddress: seal.authorAddress,
    authorAttestationR: ethers.getBytes(seal.authorAttestationR),
    authorAttestationVS: ethers.getBytes(seal.authorAttestationVS),
    authorSchemeVersion: 1,
    chainId: BigInt(seal.assertedAtChainId),
    kav10Address: seal.assertedAtKav10Address,
    reservedKaId: BigInt(seal.reservedKaId),
    finalizedAtIso: seal.assertionFinalizedAt,
    contentScopeVersion: 2,
    kaUal: seal.kaUal,
    assertionVersion: seal.assertionVersion,
    publicTripleCount: Number(seal.publicTripleCount),
    privateTripleCount: Number(seal.privateTripleCount),
    ...(seal.privateMerkleRoot ? { privateMerkleRoot: ethers.getBytes(seal.privateMerkleRoot) } : {}),
    rootEntities: [],
  };
}
