import { FinalizedVmPublishMethods } from '../../src/vm-publish-finalized.js';
import { QueuedVmPublishMethods } from '../../src/vm-publish-queued.js';
import { expect, onTestFinished, vi } from 'vitest';
import { assertionSealFromQueuedKnowledgeAssetVmPublishRequest } from '../../src/internal/knowledge-asset-vm-publish-request.js';
import { ethers } from 'ethers';
import { TypedEventBus, generateEd25519Keypair, GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, assertionLifecycleUri, buildAssertionSealQuads, createGraphKnowledgeAssetScope, contextGraphAssertionUri, contextGraphMetaUri, knowledgeAssetLayerGraphUri, type AssertionSeal } from '@origintrail-official/dkg-core';
import { GraphManager, PrivateContentStore, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { KA_ID_PRED, VM_CURRENT_ASSERTION_PRED, computeFlatKCRootV10, computePrivateRootV10, generateGraphKnowledgeAssetMetadata, DKGPublisher, type PublishOptions } from '@origintrail-official/dkg-publisher';
import type { DKGAgent } from '../../src/dkg-agent.js';
import { PublishMethods } from '../../src/dkg-agent-publish.js';
import { applyPublishedNamedKaVmLifecycle } from '../../src/named-ka-vm-lifecycle.js';
import { confirmedPublicationCatalogConfigV1 } from '../support/confirmed-publication-harness.js';
import { makeTestKaNumberAllocator } from './ka-allocator.js';
import type { GraphScopedKnowledgeAssetVmPublishRequest } from '../../src/internal/knowledge-asset-vm-publish-request.js';
import { stageShareOfQueuedPublish } from './staged-knowledge-asset.js';


export const author = `0x${'11'.repeat(20)}`;
export const kaId = (BigInt(author) << 96n) | 7n;
export const ual = `did:dkg:evm:31337/${author}/7`;
export const contextGraphId = 'workflow';
export const name = 'asset';
export const quads: Quad[] = [{ subject: 'urn:asset', predicate: 'urn:label', object: '"new"', graph: '' }];
export const root = computeFlatKCRootV10(quads, []);
export const prior = 'cd'.repeat(32);
export const sealInput = {
  merkleRoot: root, authorAddress: author, authorAttestationR: new Uint8Array(32).fill(1),
  authorAttestationVS: new Uint8Array(32).fill(2), authorSchemeVersion: 1,
  chainId: 31337n, kav10Address: author, reservedKaId: kaId, finalizedAtIso: '2026-01-01T00:00:00.000Z',
  contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: ual, assertionVersion: '2',
  publicTripleCount: 1, privateTripleCount: 0,
} satisfies Omit<AssertionSeal, 'rootEntities'>;
export const seal: AssertionSeal = { ...sealInput, rootEntities: [] };

type HostOverrides = Partial<Pick<DKGAgent, 'update'>> &
  Partial<Pick<PublishMethods, '_loadSelectedSWMQuads' | '_resolveInlineEncryption' | '_resolveUpdateAttestationSigner'>> & {
    chain?: DKGAgent['chain'];
    getContextGraphOnChainId?: DKGAgent['getContextGraphOnChainId'];
    publisher?: Partial<Pick<DKGPublisher, 'clearPublishedKnowledgeAssetSwm' | 'clearSwmShareComplete'
      | 'clearRemainingSharedMemory' | 'stageKnowledgeAssetSharedWorkingMemoryV1' | 'updateKnowledgeAssetFromStagedSharedWorkingMemoryV1'>>;
    log?: Partial<Record<'info' | 'warn' | 'debug' | 'error', (...args: unknown[]) => void>>;
    gossip?: { publish: () => Promise<void> };
    node?: { peerId: { toString(): string } };
    createV10UpdateACKProvider?: DKGAgent['createV10UpdateACKProvider'];
    _buildPrecomputedUpdateAttestationForSeal?: PublishMethods['_buildPrecomputedUpdateAttestationForSeal'];
    retireLegacySwmAfterVerifiedVmTwin?: DKGAgent['retireLegacySwmAfterVerifiedVmTwin'];
    observeRfc64ConfirmedVmV1?: DKGAgent['observeRfc64ConfirmedVmV1'];
    publishedNamedKaVmLifecycleWriter?: (input: Parameters<typeof applyPublishedNamedKaVmLifecycle>[1]) =>
      ReturnType<typeof applyPublishedNamedKaVmLifecycle>;
  };

export function createPublishHost(store: OxigraphStore, address: string, overrides: HostOverrides): DKGAgent {
  const { publisher, ...methods } = overrides;
  return Object.setPrototypeOf({
    store, chain: {}, peerId: 'peer', defaultAgentAddress: address, localAgents: new Map(), writeLocks: new Map(),
    config: confirmedPublicationCatalogConfigV1(false), log: { warn: vi.fn(), info: vi.fn() },
    publisher: { hasSwmShareComplete: async () => true, ...publisher },
    resolveFinalizedAssertionPublishAuthor: async () => address,
    _loadSelectedSWMQuads: async () => quads,
    ...methods,
  }, PublishMethods.prototype) as unknown as DKGAgent;
}

export const queued: GraphScopedKnowledgeAssetVmPublishRequest = {
  contextGraphId, name, agentAddress: author, shareOperationId: 'share', roots: [],
  contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: ual, assertionVersion: '2',
  publicTripleCount: 1, privateTripleCount: 0, vmCurrentAssertion: prior,
  seal: { merkleRoot: ethers.hexlify(root) as `0x${string}`, authorAddress: author as `0x${string}`,
    schemeVersion: 1, reservedKaId: `${kaId}`,
    signature: { r: ethers.hexlify(seal.authorAttestationR) as `0x${string}`, vs: ethers.hexlify(seal.authorAttestationVS) as `0x${string}` } },
  sealChainId: '31337', sealKav10Address: author as `0x${string}`, sealFinalizedAtIso: seal.finalizedAtIso,
  sealMerkleRoot: ethers.hexlify(root) as `0x${string}`, intentKey: `sha256:${'ab'.repeat(32)}`,
};

export function withPrivatePayload() {
  const secret = [{ ...quads[0]!, predicate: 'urn:secret', object: '"private"' }];
  const privateRoot = computePrivateRootV10(secret)!;
  const combined = computeFlatKCRootV10(quads, [privateRoot]);
  const hex = ethers.hexlify(combined) as `0x${string}`;
  const sealed = { ...sealInput, merkleRoot: combined, privateMerkleRoot: privateRoot, privateTripleCount: 1 };
  const request: GraphScopedKnowledgeAssetVmPublishRequest = {
    ...queued, sealMerkleRoot: hex, seal: { ...queued.seal, merkleRoot: hex },
    privateTripleCount: 1, privateMerkleRoot: ethers.hexlify(privateRoot) as `0x${string}`,
  };
  return { secret, privateRoot, sealed, request };
}

export function publishUpdate(
  mode: 'direct' | 'queued', host: DKGAgent, request: GraphScopedKnowledgeAssetVmPublishRequest,
  publicPart: Quad[], privatePart: Quad[],
) {
  if (mode === 'direct') {
    return FinalizedVmPublishMethods.prototype.publishFromFinalizedAssertion.call(host, contextGraphId, name);
  }
  return QueuedVmPublishMethods.prototype.publishQueuedKnowledgeAssetVmPublish.call(host, request, {
    contextGraphId, quads: publicPart.map(q => ({ ...q, graph: 'urn:swm' })),
    privateQuads: privatePart.map(q => ({ ...q, graph: 'urn:private' })),
  } as PublishOptions);
}

export type TransferInputs = {
  current?: string | null;
  chainOwner?: string;
  kaNumber?: string;
  reservedKaId?: bigint;
  hasLocalCopy?: boolean;
  stagedPeer?: string;
};

async function materializePrevious(store: OxigraphStore, chainId: string) {
  const graph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 1));
  const old = { ...quads[0]!, object: '"old"', graph };
  const rows = generateGraphKnowledgeAssetMetadata({
    ual, contextGraphId, merkleRoot: computeFlatKCRootV10([old], []), publisherPeerId: 'peer',
    accessPolicy: 'public', timestamp: new Date(0), assertionVersion: '1', publicTripleCount: 1,
    privateTripleCount: 0, assertionGraph: graph,
  }, { status: 'confirmed', confirmation: { kind: 'transaction', provenance: {
    publisherAddress: author, chainId, batchId: kaId,
    txHash: '0x' + '12'.repeat(32), blockNumber: 1, blockTimestamp: 0,
  } } });
  await store.insert([...rows, old]);
}

export async function createTransferredAsset(mode: 'queued' | 'direct', {
  current: previous = prior, chainOwner, kaNumber = '7', reservedKaId = kaId, hasLocalCopy = true, stagedPeer = 'peer',
}: TransferInputs = {}) {
  const { secret, request } = withPrivatePayload();
  const store = new OxigraphStore();
  onTestFinished(() => store.close());
  const signer = ethers.Wallet.createRandom();
  const address = signer.address;
  const chain = new MockChainAdapter('evm:31337');
  vi.spyOn(chain, 'getEvmChainId').mockResolvedValue(31337n);
  vi.spyOn(chain, 'getKnowledgeAssetsLifecycleAddress').mockResolvedValue(author);
  const owner = vi.spyOn(chain, 'getKnowledgeAssetOwner').mockResolvedValue(chainOwner ?? address);
  const current = previous ?? undefined;
  const transferred: GraphScopedKnowledgeAssetVmPublishRequest = {
    ...request, accessPolicy: 'public', agentAddress: address, kaNumber, vmCurrentAssertion: current,
    seal: { ...request.seal, reservedKaId: `${reservedKaId}`, authorAddress: address as `0x${string}` },
  };
  const sealed = assertionSealFromQueuedKnowledgeAssetVmPublishRequest(transferred);
  if (sealed.reservedKaId === undefined) throw new Error('Missing reserved asset ID');
  const resolveSigner = vi.fn<PublishMethods['_resolveUpdateAttestationSigner']>(async requested => {
    if (ethers.getAddress(requested) !== address) throw new Error('No signing key for the requested author');
    return { kind: 'author', signer };
  });
  const marker = vi.fn(async () => {});
  const submit = vi.fn<DKGPublisher['updateKnowledgeAssetFromStagedSharedWorkingMemoryV1']>().mockResolvedValue({
    kaId, ual, merkleRoot: sealed.merkleRoot, kaManifest: [], status: 'confirmed',
    onChainResult: { txHash: '0x' + 'ab'.repeat(32), blockNumber: 10, blockTimestamp: 0, batchId: kaId,
      startKAId: kaId, endKAId: kaId, publisherAddress: address },
  });
  const staging = new DKGPublisher({
    store, chain, eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(),
    kaAllocator: makeTestKaNumberAllocator(),
  });
  const stage = vi.spyOn(staging, 'stageKnowledgeAssetSharedWorkingMemoryV1');
  const privateStore = new PrivateContentStore(store, new GraphManager(store));
  const scope = createGraphKnowledgeAssetScope(ual, '2');
  const privateWrite = vi.spyOn(PrivateContentStore.prototype, 'replaceKnowledgeAssetPrivateTriples');
  onTestFinished(() => { privateWrite.mockRestore(); });
  const load = vi.fn<PublishMethods['_loadSelectedSWMQuads']>(async (_cg, _selection, _subgraph, scope) => {
    expect(scope).toEqual({ kind: 'named-lifecycle', identity: { agentAddress: author, kaNumber: 7n } });
    return quads;
  });
  const host = createPublishHost(store, address, {
    _loadSelectedSWMQuads: load,
    chain,
    node: { peerId: { toString: () => 'peer' } },
    getContextGraphOnChainId: async () => null, createV10UpdateACKProvider: () => undefined,
    _resolveInlineEncryption: async () => ({ encryptInlinePayload: undefined, encryptInlineChunked: undefined }),
    log: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
    retireLegacySwmAfterVerifiedVmTwin: async () => {},
    observeRfc64ConfirmedVmV1: async () => {},
    publishedNamedKaVmLifecycleWriter: input => applyPublishedNamedKaVmLifecycle(store, input),
    publisher: { clearPublishedKnowledgeAssetSwm: async () => true, clearSwmShareComplete: marker,
      stageKnowledgeAssetSharedWorkingMemoryV1: stage.bind(staging),
      updateKnowledgeAssetFromStagedSharedWorkingMemoryV1: submit },
    _resolveUpdateAttestationSigner: resolveSigner,
  });
  const metaGraph = contextGraphMetaUri(contextGraphId);
  const materialize = () => materializePrevious(store, chain.chainId);
  if (current && hasLocalCopy) await materialize();
  const { rootEntities: _legacyRoots, ...payload } = sealed;
  await store.insert([
    ...buildAssertionSealQuads({ ...payload, reservedKaId: sealed.reservedKaId,
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: transferred.kaUal, assertionVersion: transferred.assertionVersion,
      publicTripleCount: transferred.publicTripleCount, privateTripleCount: transferred.privateTripleCount,
      assertionUri: contextGraphAssertionUri(contextGraphId, address, name), metaGraph }),
    { subject: assertionLifecycleUri(contextGraphId, address, name),
      predicate: KA_ID_PRED, object: `"${kaNumber}"`, graph: metaGraph },
    ...(current ? [{ subject: assertionLifecycleUri(contextGraphId, address, name),
      predicate: VM_CURRENT_ASSERTION_PRED, object: `"${current}"`, graph: metaGraph }] : []),
  ]);
  if (mode === 'queued') {
    await stageShareOfQueuedPublish(store, transferred, quads, { publisherPeerId: stagedPeer, accessPolicy: 'public' });
  }
  await privateStore.replaceKnowledgeAssetPrivateTriples(contextGraphId, scope, secret);
  privateWrite.mockClear();
  const publish = () => publishUpdate(mode, host, transferred, quads, secret);
  return { publish, materialize, resolveSigner, address, sealed, load, store, marker, submit, stage, privateWrite, owner,
    read: () => privateStore.getKnowledgeAssetPrivateTriples(contextGraphId, scope), secret };
}
