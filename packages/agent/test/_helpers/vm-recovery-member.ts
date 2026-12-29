import { vi } from 'vitest';
import { Wallet } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri, MemoryLayer, PROTOCOL_SYNC,
} from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { HARDHAT_KEYS } from '../../../chain/test/hardhat-harness.js';
import { DKGAgent } from '../../src/index.js';
import { packKnowledgeAssetIdFromIdentity } from '../../src/ka-identity.js';
import { SYNC_PAGE_SIZE } from '../../src/dkg-agent-constants.js';
import type { SyncRequestEnvelope } from '../../src/sync/auth/request-build.js';
import { registerSyncHandler } from '../../src/sync/responder/sync-handler.js';
import type { OrdinalOutcome, OrdinalRecoveryTarget, PendingOrdinalRecoveryResult } from '../../src/chain-reconciler.js';

export const GRAPH = '0x00000000000000000000000000000000000000ab/members';
export const OWNER = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
const AUTHOR = '0x00000000000000000000000000000000000000ab';
const DENIED = 'sync-denied';

export interface MemberAsset {
  readonly ordinal: number;
  readonly ual: string;
  readonly kaId: bigint;
  readonly graph: string;
  readonly rows: readonly Quad[];
  readonly metadata: readonly Quad[];
  readonly root: Uint8Array;
}

/** One exchange that the member made: which assets, and how many requests it took. */
export interface MemberExchange { readonly ordinals: readonly number[]; requests: number }

function makeAsset(ordinal: number, rowCount: number, value: (row: number) => string): MemberAsset {
  const kaNumber = ordinal + 1;
  const ual = `did:dkg:hardhat:31337/${AUTHOR}/${kaNumber}`;
  const kaId = packKnowledgeAssetIdFromIdentity({ agentAddress: AUTHOR, kaNumber });
  const graph = knowledgeAssetLayerGraphUri(GRAPH, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 1));
  const rows = Array.from({ length: rowCount }, (_, row): Quad => ({
    graph, subject: `urn:asset:${ordinal}:${String(row).padStart(4, '0')}`, predicate: 'urn:value', object: `"${value(row)}"`,
  }));
  const root = computeFlatKCRootV10(rows, []);
  const metadata = generateGraphKnowledgeAssetMetadata({
    ual, contextGraphId: GRAPH, assertionGraph: graph, assertionVersion: '1', merkleRoot: root, publisherPeerId: 'owner',
    accessPolicy: 'public', timestamp: new Date(0), publicTripleCount: rowCount, privateTripleCount: 0,
  }, { status: 'confirmed', confirmation: { kind: 'transaction', provenance: {
    txHash: transactionOf(kaId), batchId: kaId, blockNumber: 1, blockTimestamp: 0, publisherAddress: AUTHOR, chainId: '31337',
  } } });
  return { ordinal, ual, kaId, graph, rows, metadata, root };
}

const transactionOf = (kaId: bigint) => `0x${(kaId & 0xffffn).toString(16).padStart(64, '0')}`;

const agents: DKGAgent[] = [];
export async function stopMembers(): Promise<void> {
  await Promise.all(agents.splice(0).map((agent) => agent.stop().catch(() => undefined)));
}

/**
 * A member of a private graph that misses assets which the owner's node has. The owner's side is the real handler
 * over its own store; the member runs its own pass, exchange, checks and store. Only the bytes between them and the
 * chain are played, and both are counted.
 */
export async function createMember(options: {
  readonly assets: number;
  readonly rowsOf?: (ordinal: number) => number;
  readonly valueOf?: (ordinal: number, row: number) => string;
  /** Assets whose version on the chain is another one than the owner's. */
  readonly otherOnChain?: readonly number[];
  /** Assets that the owner does not have. */
  readonly absent?: readonly number[];
  /** Assets of which the owner holds another row than the one that was published. */
  readonly damaged?: readonly number[];
  /** The rows an asset has according to the chain, where that is not what the owner sends. */
  readonly countedLeaves?: number;
  readonly privateGraph?: boolean;
  readonly ownerStore?: TripleStore;
  /** What the owner's node answers instead of its own answer. */
  readonly answer?: (request: SyncRequestEnvelope, own: (asIf?: Partial<SyncRequestEnvelope>) => Promise<Uint8Array>) => Promise<Uint8Array>;
}) {
  const assets = Array.from({ length: options.assets }, (_, ordinal) => makeAsset(
    ordinal, options.rowsOf?.(ordinal) ?? 30, (row) => options.valueOf?.(ordinal, row) ?? String(row)));
  const otherOnChain = new Set(options.otherOnChain);
  const absent = new Set(options.absent);
  const damaged = new Set(options.damaged);
  const byKaId = new Map(assets.map((asset) => [asset.kaId, asset]));
  const byUal = new Map(assets.map((asset) => [asset.ual, asset]));

  const chain = new MockChainAdapter('hardhat:31337');
  await chain.ensureProfile();
  chain.setMockACKSigner(new Wallet(HARDHAT_KEYS.PUBLISHER));
  const { contextGraphId } = await chain.createOnChainContextGraph({
    accessPolicy: options.privateGraph === false ? 0 : 1, publishPolicy: 1,
  });
  /** Reads by name, and the requests they take: point reads that start together share one. */
  const chainReads = { calls: new Map<string, number>(), requests: 0 };
  let shared = false;
  const read = <T>(name: string, value: () => T, batchable = true) => async (): Promise<T> => {
    chainReads.calls.set(name, (chainReads.calls.get(name) ?? 0) + 1);
    if (!batchable) chainReads.requests += 1;
    else if (!shared) { shared = true; chainReads.requests += 1; setImmediate(() => { shared = false; }); }
    await new Promise((resolve) => { setImmediate(resolve); });
    return value();
  };
  const rootOf = (kaId: bigint) => otherOnChain.has(byKaId.get(kaId)!.ordinal) ? new Uint8Array(32).fill(0x5a) : byKaId.get(kaId)!.root;
  const on = chain as unknown as Record<string, unknown>;
  const policy = chain.getContextGraphAccessPolicy.bind(chain);
  on.getContextGraphAccessPolicy = async (id: bigint) => read('policy', () => policy(id))();
  on.getContextGraphKCAt = async (_id: bigint, ordinal: bigint) => assets[Number(ordinal)]!.kaId;
  on.getKnowledgeAssetUpdateContext = (kaId: bigint) => read('size', () => ({
    merkleRootsCount: 1n, byteSize: 837n, merkleLeafCount: options.countedLeaves ?? byKaId.get(kaId)!.rows.length,
    minted: 1n, endEpoch: 1n, tokenAmount: 0n, isImmutable: false,
  }))();
  on.getLatestMerkleRoot = (kaId: bigint) => read('root', () => rootOf(kaId))();
  on.getMerkleRootCount = (_kaId: bigint) => read('count', () => 1n)();
  on.getKAContextGraphId = (_kaId: bigint) => read('graph', () => contextGraphId)();
  on.readKnowledgeAssetChainViews = (kaIds: readonly bigint[]) => read('views together', () => new Map(kaIds.map((kaId) => (
    [kaId, { latestRoot: rootOf(kaId), rootCount: 1n, boundContextGraphId: contextGraphId }]))), false)();
  on.resolvePublishByTxHash = (txHash: string) => read('receipt', () => {
    const asset = assets.find(({ kaId }) => transactionOf(kaId) === txHash)!;
    return { batchId: asset.kaId, kaId: asset.kaId, merkleRoot: asset.root, txHash, blockNumber: 1, txIndex: 0,
      blockTimestamp: 0, publisherAddress: AUTHOR };
  }, false)();

  const ownerStore: TripleStore = options.ownerStore ?? new OxigraphStore();
  for (const asset of assets.filter(({ ordinal }) => !absent.has(ordinal))) {
    const rows = asset.rows.map((row, index) => damaged.has(asset.ordinal) && index === 0 ? { ...row, object: '"other"' } : row);
    await ownerStore.insert([...asset.metadata, ...rows]);
  }
  let owner!: (data: Uint8Array, peerId: string) => Promise<Uint8Array>;
  const authorized = vi.fn(async (_request: SyncRequestEnvelope, _peerId: string) => true);
  registerSyncHandler({
    register: (_protocol, handler) => { owner = handler; },
    protocolSync: PROTOCOL_SYNC, syncDeniedResponse: DENIED, syncPageSize: SYNC_PAGE_SIZE, sharedMemoryTtlMs: 0,
    store: ownerStore, peerId: OWNER, authorizeSyncRequest: authorized,
    parseSyncRequest: (data) => JSON.parse(new TextDecoder().decode(data)) as SyncRequestEnvelope,
    logWarn: () => {}, logDebug: () => {},
  });

  const agent = await DKGAgent.create({
    name: 'VmMember', listenHost: '127.0.0.1', chainAdapter: chain, rfc64CatalogActivation: { enabled: false } });
  agents.push(agent);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const internal = agent as any;
  const self = '12D3KooWRnKxyUg8W3ju7BpxN3e9NAsG1T4d6TuK53LZxD41f3RC';
  const remotePeer = { toString: () => OWNER };
  internal.node = { peerId: self, libp2p: { getConnections: () => [{ remotePeer }] } };
  internal.resolveCuratorPeerIdsForCg = async () => ({ peerIds: [OWNER], curatorIsLocal: false, legacyTripleResolved: false });
  internal.ensurePeerConnected = async () => undefined;
  internal.waitForSyncProtocol = async () => true;
  internal.ensurePeerAdmittedForRecovery = async () => true;
  internal.requireLocalCgMatchesOnChainSlot = async () => true;
  internal.persistContextGraphSyncStateStrict = async () => undefined;
  internal.resolveRfc64CatalogReceiverAuthorityV1 = () => ({ legacySyncAllowed: true });
  internal.subscribedContextGraphs.set(GRAPH, {
    syncMode: 'always-on', subscribed: true, synced: false, onChainId: contextGraphId.toString() });
  vi.spyOn(agent, 'isPrivateContextGraph').mockResolvedValue(options.privateGraph !== false);

  const exchanges: MemberExchange[] = [];
  const ask = internal.syncExactKnowledgeAssetsFromPeerDetailed.bind(agent);
  internal.syncExactKnowledgeAssetsFromPeerDetailed = (peerId: string, graph: string, uals: readonly string[], rest: unknown) => {
    exchanges.push({ ordinals: uals.map((ual) => byUal.get(ual)!.ordinal), requests: 0 });
    return ask(peerId, graph, uals, rest);
  };
  internal.messenger = { sendToPeer: async (peerId: string, _protocol: string, bytes: Uint8Array) => {
    if (peerId !== OWNER) throw new Error(`nobody else is asked, but ${peerId} was`);
    exchanges.at(-1)!.requests += 1;
    const request = internal.parseSyncRequest(bytes) as SyncRequestEnvelope;
    const own = (asIf: Partial<SyncRequestEnvelope> = {}) => owner(new TextEncoder().encode(JSON.stringify({ ...request, ...asIf })), self);
    return options.answer ? options.answer(request, own) : own();
  } };

  const held = async () => {
    const found: number[] = [];
    for (const { ordinal, graph, rows } of assets) if (await agent.store.countQuads(graph) === rows.length) found.push(ordinal);
    return found;
  };
  /** One pass over the graph as the scan starts it: the assets that are missing, ten at most. */
  const pass = async (from = 0): Promise<PendingOrdinalRecoveryResult> => {
    const here = new Set(await held());
    const missing: OrdinalRecoveryTarget[] = [];
    for (const { ordinal } of assets.filter((asset) => asset.ordinal >= from && !here.has(asset.ordinal)).slice(0, 10)) {
      const outcome = await internal.reconcileChainOrdinal(GRAPH, contextGraphId, ordinal, 100) as OrdinalOutcome;
      if (outcome.status !== 'pending' || !outcome.recovery) throw new Error(`asset ${ordinal} is not missing: ${outcome.status}`);
      missing.push(outcome.recovery);
    }
    return internal.recoverVmReconcileBatch(GRAPH, contextGraphId, missing, 100, () => true);
  };
  /** Passes until everything that can come is here, or `atMost` of them. */
  const passes = async (atMost: number) => {
    const wanted = assets.filter(({ ordinal }) => !absent.has(ordinal) && !damaged.has(ordinal) && !otherOnChain.has(ordinal)).length;
    let count = 0;
    while (count < atMost && (await held()).length < wanted) { await pass(); count += 1; }
    return count;
  };
  return { agent, internal, chain, chainReads, graphId: GRAPH, onChainId: contextGraphId.toString(), assets, exchanges, authorized, ownerStore, held, pass, passes,
    asked: () => exchanges.map(({ ordinals }) => ordinals), requests: () => exchanges.reduce((sum, { requests }) => sum + requests, 0) };
}
