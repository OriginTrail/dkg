/**
 * A core signs the next version of an asset right after an update.
 *
 * It signed version N and kept that copy to confirm it later. The author's
 * shared content of version N + 1 takes the copy's place before the core has
 * seen N on chain, so the core cannot confirm N from its own copy. The peer
 * that asks for the next signature holds N: the core fetches it from there.
 *
 * The signature handler, the chain checks and the exact fetch are the real
 * ones; only the transport to the asking peer is replaced.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, TypedEventBus, contextGraphMetaUri, createGraphKnowledgeAssetScope, decodeStorageACK,
  encodePublishIntent, encodeUpdateIntent, isStorageACKDecline, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import {
  StorageACKHandler, computeFlatKCMerkleLeafCountV10, computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata,
} from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';
import { materializeVerifiedGraphScopedAsset } from '../src/sync/requester/graph-scoped-materialization.js';

const AUTHOR = '0x1111111111111111111111111111111111111111';
const GRAPH = 'next-version-cg';
const ON_CHAIN_ID = '55';
const kaId = (BigInt(AUTHOR) << 96n) | 7n;
const ual = `did:dkg:otp:20430/${AUTHOR}/7`;
const publisherPeer = 'publisher-peer', otherPeer = 'other-peer';

const graphOf = (layer: MemoryLayer, version: number) => knowledgeAssetLayerGraphUri(GRAPH, layer, createGraphKnowledgeAssetScope(ual, version));
const contentOf = (version: number, layer = MemoryLayer.VerifiableMemory): Quad[] =>
  [{ subject: 'urn:asset', predicate: 'http://schema.org/name', object: `"version ${version}"`, graph: graphOf(layer, version) }];
const rootOf = (version: number) => computeFlatKCRootV10(contentOf(version), []);

describe('the next version of an asset right after an update', () => {
  let agent: DKGAgent | undefined;
  afterEach(async () => { vi.restoreAllMocks(); await agent?.stop().catch(() => undefined); agent = undefined; });

  /** A core whose graph is known, and whose asking peer answers an exact fetch with `answer`. */
  async function startCore(answer: (version: number, peerId: string, asset: string) => Promise<void> | void) {
    const chain = new MockChainAdapter('otp:20430') as MockChainAdapter & Record<string, any>;
    agent = await DKGAgent.create({ name: 'NextVersionCore', chainAdapter: chain, nodeRole: 'core' });
    const core = agent as DKGAgent & Record<string, any>;
    core.node = { peerId: '12D3KooWNextVersionCore', libp2p: { getPeers: () => [], getConnections: () => [publisherPeer, otherPeer].map((id) => ({ remotePeer: { toString: () => id } })) } };
    chain.isContextGraphActiveOnChain = async () => true;
    chain.getContextGraphAccessPolicy = async () => 0;
    chain.getContextGraphNameHash = async () => ethers.keccak256(ethers.toUtf8Bytes(GRAPH)).toLowerCase();
    let onChain = 0;
    const fetches = vi.fn(async (peerId: string, _graph: string, uals: readonly string[]) => { await answer(onChain, peerId, uals[0]!); return { result: {}, disposition: 'found' }; });
    Object.assign(core, {
      canReadContextGraph: async () => true, ensurePeerConnected: async () => {}, waitForSyncProtocol: async () => true,
      ensurePeerAdmittedForRecovery: async () => true, syncExactKnowledgeAssetsFromPeerDetailed: fetches,
    });
    await core.ensureStorageAckLedgerReady();
    const handler = new StorageACKHandler(core.store, {
      nodeRole: 'core', nodeIdentityId: 17n, signerWallet: ethers.Wallet.createRandom(), chainId: 31337n,
      contextGraphSharedMemoryUri: (id: string) => `did:dkg:context-graph:${id}/_shared_memory`,
      kav10Address: '0x000000000000000000000000000000000000c10a', isCgCurated: async () => false,
      // As on a node: signing a version and clearing the copy of the one before wait for each other.
      workspaceWriteLocks: core.writeLocks,
      ensureVmPromotion: (request) => core.ensureStorageAckVmPromotion(request),
      onPriorVersionAwaitingPromotion: (request) => core.promoteStorageAckPriorVersion(request),
      readKnowledgeAssetRootCount: (asset, signal) => core.readStorageAckKnowledgeAssetRootCount(asset, signal),
    }, new TypedEventBus());

    /** The peer asks for a signature for this version. Is it given? */
    async function isSigned(version: number, peerId = publisherPeer): Promise<boolean> {
      const quads = contentOf(version, version === 1 ? MemoryLayer.SharedWorkingMemory : MemoryLayer.VerifiableMemory);
      const bytes = new TextEncoder().encode(quads.map((quad) => `<${quad.subject}> <${quad.predicate}> ${quad.object} <${quad.graph}> .`).join('\n'));
      const shared = {
        contextGraphId: ON_CHAIN_ID, swmGraphId: GRAPH, publisherPeerId: peerId, stagingQuads: bytes, kaUal: ual, assertionVersion: `${version}`,
        contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, publicTripleCount: 1, privateTripleCount: 0,
      };
      const leaves = computeFlatKCMerkleLeafCountV10(quads, []);
      const from = { toString: () => peerId };
      const answered = decodeStorageACK(version === 1
        ? await handler.handler(encodePublishIntent({ ...shared, merkleRoot: rootOf(1), publicByteSize: bytes.length, isPrivate: false, kaCount: 1,
          rootEntities: [], merkleLeafCount: leaves, accessPolicy: 'public', allowedPeers: [] }), from)
        : await handler.updateHandler(encodeUpdateIntent({ ...shared, kaId: `${kaId}`, preUpdateMerkleRootCount: version - 1, newMerkleRoot: rootOf(version),
          newByteSize: bytes.length, newTokenAmount: '1000', mintAmount: 0, burnTokenIds: [], newMerkleLeafCount: leaves }), from));
      if (isStorageACKDecline(answered)) expect(answered.declineMessage).toContain(`version ${version - 1} of this Knowledge Asset is still awaiting promotion`);
      return !isStorageACKDecline(answered);
    }
    function mine(version: number) {
      onChain = version;
      if (version === 1) chain.__registerKC({ kaId, contextGraphId: BigInt(ON_CHAIN_ID), merkleRootHex: ethers.hexlify(rootOf(1)), chunks: [] });
      else Object.assign((chain as any).collections.get(kaId), { merkleRoot: rootOf(version), updateContext: { merkleRootsCount: BigInt(version) } });
    }
    /** The author's list brings newer shared content, and it takes the place of the signed copy. */
    async function newerContentArrives(version: number) {
      await core.store.dropGraph(graphOf(MemoryLayer.SharedWorkingMemory, version));
      await core.store.insert(contentOf(version, MemoryLayer.SharedWorkingMemory));
    }
    const fetched = async () => {
      await Promise.all(core.storageAckPriorVersionFlights.values());
      await Promise.all(core.storageAckPriorVersionFetches.values());
      expect(core.storageAckPriorVersionFetches.size).toBe(0);
    };
    /** `peerId` asks for the next version of `count` other assets, whose first version this core does not have. */
    function othersAsked(count: number, peerId: string) {
      for (let number = 100; number < 100 + count; number += 1) {
        chain.__registerKC({ kaId: (BigInt(AUTHOR) << 96n) | BigInt(number), contextGraphId: BigInt(ON_CHAIN_ID), merkleRootHex: ethers.hexlify(rootOf(1)), chunks: [] });
        core.promoteStorageAckPriorVersion({ contextGraphId: ON_CHAIN_ID, swmGraphId: GRAPH, kaUal: ual.replace(/7$/, `${number}`), assertionVersion: '1', requestingPeerId: peerId });
      }
    }
    /** Sign and mine every version up to `last`; the core has confirmed all but that one. */
    async function minedUpTo(last: number) {
      for (let version = 1; version <= last; version += 1) {
        if (!await isSigned(version)) { await fetched(); expect(await isSigned(version)).toBe(true); }
        mine(version);
      }
      expect(fetches).not.toHaveBeenCalled();
    }
    const confirmed = async () => {
      const found = await core.store.query(`SELECT ?version ?name WHERE {
        GRAPH <${contextGraphMetaUri(GRAPH)}> { <${ual}> <http://dkg.io/ontology/status> "confirmed" ; <http://dkg.io/ontology/assertionVersion> ?version }
        GRAPH <${graphOf(MemoryLayer.VerifiableMemory, 1)}> { ?asset ?is ?name } }`);
      return found.type === 'bindings' ? found.bindings.map(({ version, name }) => `${/\d+/.exec(version!)![0]}: ${name}`) : [];
    };
    return { core, isSigned, othersAsked, newerContentArrives, minedUpTo, fetched, fetches, confirmed };
  }

  /** What a fetch stores once it has checked the peer's answer against the chain. */
  const store = async (version: number) => {
    await materializeVerifiedGraphScopedAsset({ store: agent!.store, asset: {
      merkleRootHex: Buffer.from(rootOf(version)).toString('hex'), contextGraphId: GRAPH, ual, assertionVersion: BigInt(version),
      assertionGraph: graphOf(MemoryLayer.VerifiableMemory, version), metaGraph: contextGraphMetaUri(GRAPH), dataQuads: contentOf(version),
      metadataQuads: generateGraphKnowledgeAssetMetadata({
        contextGraphId: GRAPH, ual, merkleRoot: rootOf(version), publisherPeerId: publisherPeer, accessPolicy: 'public', allowedPeers: [], timestamp: new Date(0),
        assertionVersion: BigInt(version), authorAddress: AUTHOR, publicTripleCount: 1, privateTripleCount: 0, assertionGraph: graphOf(MemoryLayer.VerifiableMemory, version),
      }, { status: 'confirmed', confirmation: { kind: 'finalized-materialization', provenance: { batchId: kaId, materializedVersion: { blockNumber: version, txIndex: 0 } } } }),
    } });
  };

  it.each([1, 2])('is signed at the second request when version %i is only at the peer that asks', async (version) => {
    const { isSigned, newerContentArrives, minedUpTo, fetched, fetches, confirmed } = await startCore(store);
    await minedUpTo(version);
    await newerContentArrives(version + 1);
    expect(await isSigned(version + 1)).toBe(false);
    await fetched();
    expect(fetches).toHaveBeenCalledTimes(1);
    expect(fetches.mock.calls[0]!.slice(0, 3)).toEqual([publisherPeer, GRAPH, [ual]]);
    expect(await confirmed()).toEqual([`${version}: "version ${version}"`]);
    expect(await isSigned(version + 1)).toBe(true);
  });

  it.each([
    ['does not have it', () => {}],
    ['sends something else', () => { throw Object.assign(new Error('the content does not match the chain root'), { code: 'VM_CHAIN_ROOT_MISMATCH' }); }],
  ])('is refused as before when the peer that asks %s', async (_case, answer) => {
    const { isSigned, newerContentArrives, minedUpTo, fetched, fetches, confirmed } = await startCore(answer);
    await minedUpTo(2);
    await newerContentArrives(3);
    for (const requests of [1, 2]) {
      expect(await isSigned(3)).toBe(false);
      await fetched();
      // One fetch for one request, and none by itself.
      expect(fetches).toHaveBeenCalledTimes(requests);
    }
    expect(await confirmed()).toEqual(['1: "version 1"']);
  });

  it('is fetched once for requests that come together, and never from the core itself', async () => {
    let goOn = () => {};
    const { core, isSigned, newerContentArrives, minedUpTo, fetched, fetches } = await startCore(async (version) => {
      await new Promise<void>((resolve) => { goOn = resolve; });
      await store(version);
    });
    await minedUpTo(2);
    await newerContentArrives(3);
    expect(await isSigned(3, core.node.peerId)).toBe(false);
    await fetched();
    expect(fetches).not.toHaveBeenCalled();
    expect(await Promise.all([isSigned(3), isSigned(3)])).toEqual([false, false]);
    await vi.waitFor(() => expect(fetches).toHaveBeenCalled());
    expect(await isSigned(3)).toBe(false);
    goOn();
    await fetched();
    expect(fetches).toHaveBeenCalledTimes(1);
    expect(await isSigned(3)).toBe(true);
  });

  /** A fetch that ends when its time is over or the core stops. */
  const never = () => new Promise<void>(() => {});

  it('is signed while the most fetches of another peer are open, which have places of their own', async () => {
    const { core, isSigned, othersAsked, minedUpTo, fetches } = await startCore((version, peerId) => peerId === otherPeer ? never() : store(version));
    await minedUpTo(1);
    othersAsked(8, otherPeer);
    await vi.waitFor(() => expect(fetches.mock.calls.length).toBeGreaterThanOrEqual(4));
    // This core holds the version before itself, and confirms it without a fetch.
    expect(await isSigned(2)).toBe(false);
    await vi.waitFor(async () => expect(await isSigned(2)).toBe(true), 3_000);
    // At most four for one peer. The others were left out, and nothing of them stays.
    expect(fetches).toHaveBeenCalledTimes(4);
    await vi.waitFor(() => expect([core.storageAckPriorVersionFetches.size, core.storageAckPriorVersionFlights.size, core.storageAckPriorVersionQueue.size]).toEqual([4, 0, 0]), 3_000);
    // None begins once the core stops.
    core.coreHostRecordingsClosed = true;
    core.startStorageAckPriorVersionFetch('asset', {}, publisherPeer);
    expect(core.storageAckPriorVersionFetches.size).toBe(4);
  });

  it('stays signed when the held copy comes back before the fetch ends', async () => {
    let goOn = () => {};
    const { core, isSigned, newerContentArrives, minedUpTo, fetched, fetches, confirmed } = await startCore(async (version) => {
      await new Promise<void>((resolve) => { goOn = resolve; });
      await store(version);
    });
    await minedUpTo(2);
    await newerContentArrives(3);
    expect(await isSigned(3)).toBe(false);
    await vi.waitFor(() => expect(fetches).toHaveBeenCalledTimes(1));
    await newerContentArrives(2);
    await vi.waitFor(async () => expect(await isSigned(3)).toBe(true), 3_000);
    goOn();
    await fetched();
    expect(fetches).toHaveBeenCalledTimes(1);
    expect(await confirmed()).toEqual(['2: "version 2"']);
    // The copy of the version that was signed meanwhile is still there.
    const held = await core.store.query(`SELECT ?o WHERE { GRAPH <${graphOf(MemoryLayer.SharedWorkingMemory, 3)}> { ?s ?p ?o } }`);
    expect(held).toMatchObject({ bindings: [{ o: '"version 3"' }] });
  });

  it('is fetched from each peer that asks for it', async () => {
    const { isSigned, newerContentArrives, minedUpTo, fetches } = await startCore((version, peerId) => peerId === otherPeer ? never() : store(version));
    await minedUpTo(2);
    await newerContentArrives(3);
    expect(await isSigned(3, otherPeer)).toBe(false);
    await vi.waitFor(() => expect(fetches).toHaveBeenCalledTimes(1));
    await vi.waitFor(async () => expect(await isSigned(3)).toBe(true), 3_000);
    expect(fetches.mock.calls.map(([peerId]) => peerId)).toEqual([otherPeer, publisherPeer]);
  });
});
