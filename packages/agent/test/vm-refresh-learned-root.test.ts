/**
 * A confirmed copy that the chain has just named another root for is not done.
 *
 * The walk settles an asset from its confirmed copy without a chain read and does not come back to it. An update that
 * follows the first version within seconds is often seen while the asset is still open: by the pass's own read of the
 * latest root, or by the fetch whose peer still sends the version before. The copy then goes to the refresh that the
 * update's event would start, at once and one time.
 *
 * The pass, the refresh worker, the chain comparison of a fetched asset and the store are the real ones. Only the
 * transport to the peer is replaced.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, buildKnowledgeAssetUal, createRpcTimeoutError, normalizeKnowledgeAssetUpdateIdentity } from '@origintrail-official/dkg-chain';
import { MemoryLayer, buildUpdateAuthorAttestationTypedData, contextGraphMetaUri, createGraphKnowledgeAssetScope, createOperationContext, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import {
  computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata, readConfirmedGraphKnowledgeAssetMetadataEnvelope,
  storeKnowledgeAssetOperationPublicQuads, storeKnowledgeAssetWorkspaceHead,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, type Quad } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';
import { DKGAgentBase } from '../src/dkg-agent-base.js';
import { packKnowledgeAssetIdFromIdentity } from '../src/ka-identity.js';
import { runQueuedPublish } from '../src/late-publish-record.js';
import { materializeVerifiedGraphScopedAsset } from '../src/sync/requester/graph-scoped-materialization.js';
import { VmLearnedRoots, vmLearnedRootsOf } from '../src/vm-learned-roots.js';
import { VM_REFRESH_TIMES, VmRefreshQueue } from '../src/vm-refresh.js';

const CG = '501';
const wallet = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const AUTHOR = wallet.address.toLowerCase();
const PUBLISHER = '0x2222222222222222222222222222222222222222';
const PEER = '12D3KooWLearnedRootPeer';
const kaId = packKnowledgeAssetIdFromIdentity({ agentAddress: AUTHOR, kaNumber: 7n });
const ual = buildKnowledgeAssetUal('mock:31337', AUTHOR, 7n);
const ctx = createOperationContext('system');

const graphOf = (layer: MemoryLayer, version: number) => knowledgeAssetLayerGraphUri(CG, layer, createGraphKnowledgeAssetScope(ual, version));
const contentOf = (version: number, layer = MemoryLayer.VerifiableMemory): Quad[] =>
  [{ subject: 'urn:asset', predicate: 'http://schema.org/name', object: `"version ${version}"`, graph: graphOf(layer, version) }];
const rootOf = (version: number) => computeFlatKCRootV10(contentOf(version).map((quad) => ({ ...quad, graph: '' })), []);
const rootHexOf = (version: number) => ethers.hexlify(rootOf(version));

/** One version as a peer sends it. */
const assetOf = (version: number, blockNumber = 100) => ({
  merkleRootHex: rootHexOf(version).slice(2), contextGraphId: CG, ual, assertionVersion: BigInt(version),
  assertionGraph: graphOf(MemoryLayer.VerifiableMemory, version), metaGraph: contextGraphMetaUri(CG), dataQuads: contentOf(version),
  metadataQuads: generateGraphKnowledgeAssetMetadata({
    contextGraphId: CG, ual, merkleRoot: rootOf(version), publisherPeerId: 'rfc64-finalized-catalog-v1', accessPolicy: 'public', allowedPeers: [],
    timestamp: new Date(0), assertionVersion: BigInt(version), authorAddress: AUTHOR, publicTripleCount: 1, privateTripleCount: 0,
    assertionGraph: graphOf(MemoryLayer.VerifiableMemory, version),
  }, { status: 'confirmed', confirmation: { kind: 'finalized-materialization', provenance: { batchId: kaId, materializedVersion: { blockNumber, txIndex: 0 } } } }),
});

let agent: DKGAgent | undefined;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await agent?.stop().catch(() => undefined);
  agent = undefined;
});

/** A member of a graph with one registered asset that the walk has not settled yet. */
async function startMember() {
  const chain = new MockChainAdapter('mock:31337') as MockChainAdapter & Record<string, any>;
  agent = await DKGAgent.create({ name: 'LearnedRootMember', chainAdapter: chain });
  const node = agent as DKGAgent & Record<string, any>;
  node.node = { peerId: '12D3KooWLearnedRootSelf', libp2p: { getPeers: () => [], getConnections: () => [{ remotePeer: { toString: () => PEER } }] } };
  /** `onChain` is the latest version; the pinned view shows `pinned`, when set. */
  const state = { onChain: 1, pinned: undefined as number | undefined, viewBlock: 100, head: 100 };
  chain.__registerKC({ kaId, contextGraphId: BigInt(CG), merkleRootHex: rootHexOf(1), chunks: [] });
  chain.getDKGKnowledgeAssetsAddress = async () => AUTHOR;
  chain.getBlockNumber = async () => state.head;
  chain.getContextGraphAccessPolicy = async () => 0;
  chain.isContextGraphActiveOnChain = async () => true;
  chain.getMerkleRootCount = async () => BigInt(state.onChain);
  chain.getLatestMerkleRootPublisher = async () => PUBLISHER;
  const rootReads = vi.fn(async () => rootOf(state.onChain));
  chain.getLatestMerkleRoot = rootReads;
  const viewReads = vi.fn(async () => ({
    knowledgeAssetId: kaId, latestRoot: rootHexOf(state.pinned ?? state.onChain), rootCount: BigInt(state.pinned ?? state.onChain),
    latestAuthor: AUTHOR, latestPublisher: PUBLISHER, blockNumber: state.viewBlock,
  }));
  chain.readKnowledgeAssetVersionSnapshot = viewReads;
  node.subscribedContextGraphs.set(CG, { subscribed: true, synced: true, onChainId: CG, lastReconciledOrdinal: 0 });
  const store = (version: number, blockNumber?: number) => materializeVerifiedGraphScopedAsset({ store: node.store, asset: assetOf(version, blockNumber) });

  /** What the peer does with each request, in turn; the last one repeats. */
  const answers: Array<() => Promise<unknown>> = [async () => undefined];
  const fetches = vi.fn(async (_peer: string, _graph: string, _uals: readonly string[], options?: { onWorkStarted?: () => void }) => {
    options?.onWorkStarted?.();
    let failed = false;
    try { await (answers.length > 1 ? answers.shift()! : answers[0]!)(); } catch { failed = true; }
    return {
      admission: 'work-started', disposition: failed ? 'incomplete' : 'found',
      result: { fetchedDataTriples: 0, fetchedMetaTriples: 0, insertedTriples: 0, failedPeers: failed ? 1 : 0, failedPhases: 0, deferredBackpressure: 0 },
    };
  });
  Object.assign(node, {
    canReadContextGraph: async () => true, ensurePeerConnected: async () => {}, waitForSyncProtocol: async () => true, ensurePeerAdmittedForRecovery: async () => true,
    resolveCuratorPeerIdsForCg: async () => ({ peerIds: [PEER], curatorIsLocal: false, legacyTripleResolved: false }),
    syncExactKnowledgeAssetsFromPeerDetailed: fetches,
  });
  const info = vi.spyOn(node.log, 'info');
  return {
    node, state, rootReads, viewReads, fetches, answers, store,
    /** The peer sends `version`, and the real comparison with the chain accepts or refuses it. */
    sends: (version: number) => async () => {
      const authority = (DKGAgentBase as any).createDurableRecoveryCapabilities(node).resolveOrdinaryAuthority(ctx, {});
      await authority.authenticate(assetOf(version), Date.now() + 5_000);
      await store(version);
    },
    /** A share of version 1 without a head, which a store lane removes in the meantime. */
    leftoverShare: () => node.store.insert(contentOf(1, MemoryLayer.SharedWorkingMemory)),
    shareGoes: () => node.store.dropGraph(graphOf(MemoryLayer.SharedWorkingMemory, 1)),
    stage: async (version: number) => {
      const quads = contentOf(version, MemoryLayer.SharedWorkingMemory);
      const shared = { store: node.store, graphManager: new GraphManager(node.store), contextGraphId: CG, shareOperationId: `share-${version}`, kaUal: ual, assertionVersion: `${version}` };
      await node.store.insert(quads);
      await storeKnowledgeAssetOperationPublicQuads({ ...shared, quads, privateTripleCount: 0, publisherPeerId: PEER });
      await storeKnowledgeAssetWorkspaceHead(shared);
    },
    pass: async () => { await node.runVmReconcileForCg(CG, 'live'); await node.vmRefreshWorkers.get(CG); },
    event: async (version: number, blockNumber = 99) => {
      const queued = await node.handleKAUpdatedNudge(kaId, rootOf(version), ctx, { eventIdentity: normalizeKnowledgeAssetUpdateIdentity({
        blockNumber, blockHash: `0x${'ab'.repeat(32)}`, txHash: `0x${'cd'.repeat(32)}`, logIndex: 3 }) });
      await node.vmReconcileScheduling?.waitForIdle(CG);
      await node.vmRefreshWorkers.get(CG);
      return queued;
    },
    held: async () => {
      const read = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(node.store, { contextGraphId: CG, ual });
      return read.state === 'confirmed' ? Number(read.envelope.assertionVersion) : undefined;
    },
    lines: (part: string) => info.mock.calls.map((call: unknown[]) => String(call[1])).filter((line: string) => line.includes(part)),
  };
}

describe('a confirmed copy whose asset the chain has named another root for', () => {
  it('is settled once and never asked for again while it is the latest version', async () => {
    const { node, store, pass, rootReads, viewReads, fetches, held } = await startMember();
    await store(1);
    for (let passes = 0; passes < 3; passes += 1) await pass();
    expect([rootReads.mock.calls.length, viewReads.mock.calls.length, fetches.mock.calls.length]).toEqual([0, 0, 0]);
    expect([await held(), node.vmRefreshQueue.size]).toEqual([1, 0]);
  });

  it('is settled without a refresh when the pass that fetched it read the same root', async () => {
    const { node, state, answers, sends, leftoverShare, shareGoes, store, pass, fetches, held, lines } = await startMember();
    await store(1);
    await leftoverShare();
    state.onChain = 2;
    answers.splice(0, 1, async () => { await sends(2)(); await shareGoes(); });
    await pass();
    expect([await held(), fetches.mock.calls.length, node.vmRefreshQueue.size]).toEqual([2, 1, 0]);
    expect(lines('VM refresh')).toEqual([]);
    expect(vmLearnedRootsOf(node).take(CG, ual, kaId)).toEqual([]);
  });

  /** The pass finds version 2 on the chain, and its peer still has version 1. */
  async function seenByThePass() {
    const member = await startMember();
    await member.store(1);
    await member.leftoverShare();
    member.state.onChain = 2;
    member.answers.splice(0, 1, async () => { await member.shareGoes(); throw new Error('the peer has version 1'); }, member.sends(2));
    return member;
  }

  it('is refreshed without the event when the pass read the new root', async () => {
    const { node, pass, fetches, held, lines } = await seenByThePass();
    await pass();
    expect(await held()).toBe(2);
    // One by the pass, one by the refresh.
    expect(fetches).toHaveBeenCalledTimes(2);
    expect(node.vmRefreshQueue.size).toBe(0);
    expect(lines('VM refresh:')).toEqual([
      `VM refresh: ${ual} in "${CG}" does not hold the chain's latest root; refresh queued`,
      expect.stringContaining('now holds the current version'),
    ]);
  });

  it('is refreshed without the event when only the fetch met the new root', async () => {
    const { state, answers, sends, store, pass, fetches, held } = await startMember();
    // Nothing is here at first. While the pass asks a peer, another lane brings version 1 and the chain moves on.
    answers.splice(0, 1, async () => { await store(1); state.onChain = 2; await sends(1)(); }, sends(2));
    await pass();
    expect(await held()).toBe(2);
    expect(fetches).toHaveBeenCalledTimes(2);
  });

  it('is refreshed when the staged new version came with an older block than the copy was stored at', async () => {
    const { state, store, stage, pass, held, fetches } = await startMember();
    await store(1, 100);
    await stage(2);
    // The pass took its head from an endpoint that is behind; the view of the refresh is of a later block.
    Object.assign(state, { onChain: 2, head: 90, viewBlock: 101 });
    await pass();
    expect([await held(), fetches.mock.calls.length]).toEqual([2, 0]);
  });

  it('is not fetched again when the event comes afterwards', async () => {
    const { node, pass, event, fetches, rootReads, viewReads, held } = await seenByThePass();
    await pass();
    const before = [rootReads.mock.calls.length, viewReads.mock.calls.length];
    // The pass reads the root once. The refresh reads what it reads for an event.
    expect(before).toEqual([3, 1]);
    await event(2);
    expect(await held()).toBe(2);
    expect(fetches).toHaveBeenCalledTimes(2);
    // The event alone is checked against one read of the root and one view, as for any copy that is current already.
    expect([rootReads.mock.calls.length - before[0]!, viewReads.mock.calls.length - before[1]!]).toEqual([1, 1]);
    expect(node.vmRefreshQueue.size).toBe(0);
  });

  it('goes the way of any other retry while nobody has the new version', async () => {
    const { node, answers, sends, pass, event, fetches, held } = await seenByThePass();
    answers.splice(1, 1, async () => { throw new Error('the peer has version 1'); });
    for (let passes = 0; passes < 4; passes += 1) await pass();
    expect(await held()).toBe(1);
    expect(fetches).toHaveBeenCalledTimes(2);
    const [waiting] = node.vmRefreshQueue.snapshot();
    expect(waiting).toMatchObject({ failures: 1, merkleRoot: rootHexOf(2) });
    expect(waiting.nextAttemptAt - Date.now()).toBeGreaterThan(10_000);
    // The event is news: it asks at once.
    answers.splice(0, answers.length, sends(2));
    await event(2);
    expect(await held()).toBe(2);
    expect(fetches).toHaveBeenCalledTimes(3);
    expect(node.vmRefreshQueue.size).toBe(0);
  });

  it('is retried, and not taken as current, while the view of the fetch does not show the new root', async () => {
    const { node, state, pass, held, fetches } = await seenByThePass();
    state.pinned = 1;
    await pass();
    expect([await held(), fetches.mock.calls.length]).toEqual([1, 1]);
    expect(node.vmRefreshQueue.snapshot()).toMatchObject([{ failures: 1 }]);
  });

  it('is never replaced by an older version when an old root was the last one read', async () => {
    const { node, state, store, pass, held, fetches } = await startMember();
    await store(2);
    state.onChain = 2;
    vmLearnedRootsOf(node).note(CG, ual, rootHexOf(1));
    await pass();
    expect([await held(), fetches.mock.calls.length, node.vmRefreshQueue.size]).toEqual([2, 0, 0]);
  });

  it('is refreshed when the event of the update had gone by before the copy was confirmed', async () => {
    const { node, state, answers, sends, store, pass, event, fetches, held } = await startMember();
    answers.splice(0, 1, sends(2));
    state.onChain = 2;
    expect(await event(2)).toEqual([]);
    await store(1);
    await pass();
    expect([await held(), fetches.mock.calls.length, node.vmRefreshQueue.size]).toEqual([2, 1, 0]);
    // It is settled now, and the root of the event is no reason to look again.
    await pass();
    expect(fetches).toHaveBeenCalledTimes(1);
  });

  it('waits for the event when its own look at the copy fails', async () => {
    const { node, pass, event, fetches, held, lines } = await seenByThePass();
    vi.spyOn(node, 'readVmRefreshLocalState').mockRejectedValueOnce(new Error('the store is busy'));
    await pass();
    expect([await held(), fetches.mock.calls.length]).toEqual([1, 1]);
    expect(lines('waits for the event of its update: the store is busy')).toHaveLength(1);
    await event(2);
    expect([await held(), fetches.mock.calls.length]).toEqual([2, 2]);
  });
});

describe('the times of a refresh', () => {
  /** One second after another, from `t0` on: the worker gets a turn in each, as the queue asks for it. */
  const turn = async (node: Record<string, any>) => { node.startVmRefreshWorker(CG, CG, () => true); await node.vmRefreshWorkers.get(CG); };

  // The event is seen after 12 s. The only peer gets version 2 when `has` seconds have passed.
  it.each([[3, 12, 1], [20, 32, 2], [30, 32, 2], [60, 62, 3], [80, 122, 4], [90, 122, 4], [200, 242, 5]])(
    'a peer that has the version after %i s brings it after %i s', async (has, readable, asked) => {
      const { node, state, store, answers, sends, event, held, fetches } = await startMember();
      vi.useFakeTimers({ toFake: ['Date'] });
      const t0 = Date.now();
      await store(1);
      Object.assign(state, { onChain: 2, head: 101, viewBlock: 101 });
      answers.splice(0, 1, async () => { await sends(Date.now() - t0 >= has * 1_000 ? 2 : 1)(); });
      let at = 12;
      for (; at < 400; at += 1) {
        vi.setSystemTime(t0 + at * 1_000);
        if (at === 12) await event(2, 101);
        await turn(node);
        if (await held() === 2) break;
      }
      expect([at, fetches.mock.calls.length]).toEqual([readable, asked]);
    });

  /** The asset is updated every `gap` s for ten minutes, and each event is seen at once. How often is a peer asked? */
  async function steadyUpdates(gap: number, serves: (version: number, sends: (version: number) => () => Promise<void>) => Promise<void>) {
    const { node, state, store, answers, sends, held, fetches } = await startMember();
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.now();
    await store(1);
    answers.splice(0, 1, () => serves(state.onChain, sends));
    const heldAt: number[] = [];
    for (let t = 0; t < 600; t += 1) {
      vi.setSystemTime(t0 + t * 1_000);
      if (t % gap === 0) {
        const version = state.onChain + 1;
        Object.assign(state, { onChain: version, head: 100 + version, viewBlock: 100 + version });
        await node.handleKAUpdatedNudge(kaId, rootOf(version), ctx, { eventIdentity: normalizeKnowledgeAssetUpdateIdentity({
          blockNumber: 100 + version, blockHash: `0x${'ab'.repeat(32)}`, txHash: `0x${version.toString(16).padStart(64, '0')}`, logIndex: 3 }) });
      }
      await turn(node);
      heldAt.push((await held())!);
    }
    return { fetched: fetches.mock.calls.length, heldAt, node, turn: async (t: number) => { vi.setSystemTime(t0 + t * 1_000); await turn(node); return held(); }, latest: state.onChain };
  }

  it.each([[12, 12], [30, 12], [120, 5]])('an asset updated every %i s is fetched %i times in ten minutes', async (gap, count) => {
    const run = await steadyUpdates(gap, (version, sends) => sends(version)());
    expect(run.fetched).toBe(count);
    // Neither the first update is held up nor two that follow it closely, and the last one is not lost.
    expect([run.heldAt[0], run.heldAt[gap], run.heldAt[2 * gap]]).toEqual([2, 3, 4]);
    expect(await run.turn(661)).toBe(run.latest);
    expect(run.node.vmRefreshQueue.size).toBe(0);
  });

  it('an update that is seen during the third refresh within a minute waits like one that is seen after it', async () => {
    const { node, state, store, answers, sends, event, held, fetches } = await startMember();
    vi.useFakeTimers({ toFake: ['Date'] });
    await store(1);
    Object.assign(state, { onChain: 2, head: 101, viewBlock: 101 });
    /** While the peer sends a version, the chain gets the next one, and its event comes. */
    const andThen = (version: number) => async () => {
      await sends(version)();
      Object.assign(state, { onChain: version + 1, head: 100 + version, viewBlock: 100 + version });
      await node.handleKAUpdatedNudge(kaId, rootOf(version + 1), ctx);
    };
    answers.splice(0, 1, andThen(2), andThen(3), andThen(4), sends(5));
    await event(2, 101);
    await turn(node);
    for (const [seconds, version, asked] of [[0, 3, 2], [0, 4, 3], [59, 4, 3], [1, 5, 4]] as const) {
      vi.setSystemTime(Date.now() + seconds * 1_000);
      await turn(node);
      expect([await held(), fetches.mock.calls.length]).toEqual([version, asked]);
    }
  });

  it('an asset updated every 12 s is asked for at most 13 times in ten minutes when the peer is always one version behind', async () => {
    const run = await steadyUpdates(12, (version, sends) => sends(version - 1)());
    expect(run.fetched).toBeLessThanOrEqual(13);
  });
});

describe('a refresh beside an update that this node publishes itself', () => {
  const TX = `0x${'e1'.repeat(32)}`;
  /** The holder of version 1 sends version 2 with `agent.update`. `whileOpen` runs once the chain has it, and before the node knows. */
  async function ownUpdate(whileOpen: () => Promise<void>, timesOut = false) {
    const member = await startMember();
    const { node, state } = member;
    vi.useFakeTimers({ toFake: ['Date'] });
    await member.store(1);
    Object.assign(node, { _resolveInlineEncryption: async () => ({}), createV10UpdateACKProvider: () => undefined, getContextGraphOnChainId: async () => CG });
    const { chain } = node;
    chain.getEvmChainId = async () => 31337n;
    chain.getKnowledgeAssetsLifecycleAddress = async () => `0x${'11'.repeat(20)}`;
    chain.getKnowledgeAssetOwner = async () => wallet.address;
    chain.updateKnowledgeCollectionV10 = async (params: { onBroadcast?: (tx: unknown) => Promise<void> }) => {
      await params.onBroadcast?.({ txHash: TX });
      Object.assign(state, { onChain: 2, head: 101, viewBlock: 101 });
      if (timesOut) throw createRpcTimeoutError('no receipt in time', { txHash: TX });
      await whileOpen.call(undefined);
      return { success: true, hash: TX, blockNumber: 101, txIndex: 0, publisherAddress: wallet.address };
    };
    const typed = buildUpdateAuthorAttestationTypedData({ chainId: 31337n, kav10Address: `0x${'11'.repeat(20)}`, kaId,
      newMerkleRoot: rootOf(2), authorAddress: wallet.address, schemeVersion: 1 });
    const signature = ethers.Signature.from(await wallet.signTypedData(typed.domain, typed.types, typed.message));
    const send = () => node.update(kaId, CG, contentOf(2).map((quad) => ({ ...quad, graph: '' })), [], { accessPolicy: 'ownerOnly', precomputedUpdateAttestation: {
      expectedNewMerkleRoot: rootOf(2), authorAddress: wallet.address, schemeVersion: 1,
      signature: { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) } } });
    const copy = async () => {
      const read = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(node.store, { contextGraphId: CG, ual });
      return read.state === 'confirmed' ? [Number(read.envelope.assertionVersion), read.envelope.transactionHash] : undefined;
    };
    /** The refresh gets a turn after `seconds`. */
    const after = async (seconds: number) => {
      vi.setSystemTime(Date.now() + seconds * 1_000);
      node.startVmRefreshWorker(CG, CG, () => true);
      await node.vmRefreshWorkers.get(CG);
    };
    return { ...member, send, copy, after };
  }

  it('leaves the asset alone for as long as the update takes, and finds its copy afterwards', async () => {
    const seen: unknown[] = [];
    const own: Awaited<ReturnType<typeof ownUpdate>> = await ownUpdate(async () => {
      expect(await own.event(2, 101)).toHaveLength(1);
      const reads = own.rootReads.mock.calls.length + own.viewReads.mock.calls.length;
      // Past the wait for a staged version, and far past it.
      for (const seconds of [11, 61, 121, 241, 481, 961, 1_921]) {
        await own.after(seconds);
        seen.push([...(await own.copy())!, own.rootReads.mock.calls.length + own.viewReads.mock.calls.length - reads]);
      }
    });
    await expect(own.send()).resolves.toMatchObject({ status: 'confirmed' });
    expect(seen).toEqual(Array.from({ length: 7 }, () => [1, undefined, 0]));
    // The copy is the one that the update wrote, with its transaction.
    expect(await own.copy()).toEqual([2, TX]);
    expect(own.lines('this node publishes the update itself')).toHaveLength(7);
    await own.after(3_600);
    expect([await own.copy(), own.node.vmRefreshQueue.size, own.fetches.mock.calls.length]).toEqual([[2, TX], 0, 0]);
  });

  it('leaves a sent transaction to the lane that records it for 25 minutes, then brings the version itself', async () => {
    const own = await ownUpdate(async () => {}, true);
    await expect(own.send()).rejects.toMatchObject({ txHash: TX });
    await own.event(2, 101);
    for (const seconds of [11, 61, 121, 241, 481]) {
      await own.after(seconds);
      expect(await own.copy()).toEqual([1, undefined]);
    }
    await own.after(961);
    expect((await own.copy())![0]).toBe(2);
  });

  /** This node publishes the asset, and that does not end. The event of version 2 comes, and a peer has it. */
  async function besideHangingPublish() {
    const member = await startMember();
    const { node, state, store, answers, sends, event } = member;
    vi.useFakeTimers({ toFake: ['Date'] });
    await store(1);
    let end = () => {};
    const hanging = runQueuedPublish(node as DKGAgent, ual, () => new Promise<void>((resolve) => { end = resolve; }));
    answers.splice(0, 1, sends(2));
    Object.assign(state, { onChain: 2, head: 101, viewBlock: 101 });
    const start = Date.now();
    await event(2, 101);
    const at = async (minute: number) => {
      vi.setSystemTime(start + minute * 60_000);
      node.startVmRefreshWorker(CG, CG, () => true);
      await node.vmRefreshWorkers.get(CG);
    };
    return { ...member, at, end: async () => { end(); await hanging; } };
  }

  it('waits 15 retries for a publish that hangs, more than two hours, says so, and then brings the version', async () => {
    const { node, at, end, held, lines } = await besideHangingPublish();
    const warn = vi.spyOn(node.log, 'warn');
    let minute = 1;
    for (; minute < 240 && await held() === 1; minute += 1) await at(minute);
    expect(await held()).toBe(2);
    expect(minute).toBeGreaterThan(120);
    expect(lines('waits for its publish, which still runs').map((line: string) => /\((\d+) of 15 retries\)/.exec(line)?.[1]))
      .toEqual(Array.from({ length: 16 }, (_, retries) => `${retries}`));
    expect(warn.mock.calls.map((call: unknown[]) => call[1])).toEqual([expect.stringContaining("no longer waits for this node's own publish, which still runs after 15 retries")]);
    await end();
  });

  it('still waits for a publish after the computer has slept for ten hours in the middle of it', async () => {
    const { node, at, end, held } = await besideHangingPublish();
    await at(1);
    await at(601);
    await at(612);
    expect([await held(), node.vmRefreshQueue.size]).toEqual([1, 1]);
    await end();
  });

  it('gives way when the update starts while the refresh is under way', async () => {
    const { node, state, store, answers, event, pass, held, lines } = await startMember();
    await store(1);
    state.onChain = 2;
    let end = () => {};
    const update = new Promise<void>((resolve) => { end = resolve; });
    let running: Promise<void> | undefined;
    answers.splice(0, 1, async () => { running = runQueuedPublish(node as DKGAgent, ual, () => update); });
    await event(2);
    await pass();
    expect(lines('this node has begun to publish the asset itself')).toHaveLength(1);
    expect(node.vmRefreshQueue.snapshot()).toMatchObject([{ failures: 1 }]);
    end();
    await running;
    expect(await held()).toBe(1);
  });

  it('and a core that holds the confirmation copy end with the same version, whichever comes first', async () => {
    const candidate = { operationSubject: 'urn:op', namespace: CG, kaUal: ual, assertionVersion: 2n, signedAtMs: 0, contextGraphId: CG, registered: true };
    for (const refreshFirst of [true, false]) {
      const { node, state, store, stage, event, held, fetches } = await startMember();
      vi.useFakeTimers({ toFake: ['Date'] });
      await store(1);
      await stage(2);
      Object.assign(state, { onChain: 2, head: 101, viewBlock: 101 });
      await event(2, 101);
      const refresh = async () => { vi.setSystemTime(Date.now() + 11_000); node.startVmRefreshWorker(CG, CG, () => true); await node.vmRefreshWorkers.get(CG); };
      const promote = async () => expect(await node.reconcileStorageAckCopy(candidate, CG)).toBe(true);
      for (const step of refreshFirst ? [refresh, promote] : [promote, refresh]) { await step(); expect(await held()).toBe(2); }
      expect([node.vmRefreshQueue.size, fetches.mock.calls.length]).toEqual([0, 0]);
      vi.useRealTimers();
      await node.stop();
    }
  });
});

describe('a root read from the chain in the refresh queue', () => {
  const learned = { localCgId: CG, ual, kaId, merkleRoot: rootHexOf(2) };
  const byEvent = (version = 2) => ({ ...learned, merkleRoot: rootHexOf(version), eventKind: 'legacy-block' as const, blockNumber: 99 });
  const queueWith = (maxEntries = 4) => {
    const clock = { now: 1_000 };
    return { clock, queue: new VmRefreshQueue({ maxEntries, baseBackoffMs: 60_000, maxBackoffMs: 600_000, maxAgeMs: 86_400_000, now: () => clock.now }) };
  };

  it('is due at once, one time', () => {
    const { queue } = queueWith();
    expect(queue.offerLearned(learned)).toBe('recorded');
    expect(queue.offerLearned(learned)).toBe('held');
    expect(queue.due(CG, 5)).toMatchObject([{ merkleRoot: rootHexOf(2), failures: 0 }]);
  });

  it('starts the held target of an event now, and leaves its block and update as they are', () => {
    const { queue } = queueWith();
    queue.offer(byEvent(), 30_000);
    expect(queue.hasDue(CG)).toBe(false);
    expect(queue.offerLearned(learned)).toBe('held');
    expect(queue.due(CG, 5)).toEqual([{ ...byEvent(), failures: 0 }]);
    expect(queue.oldestBlockNumber()).toBe(99);
  });

  it('keeps the retry schedule of a target that failed', () => {
    const { queue } = queueWith();
    queue.offer(byEvent());
    queue.settle(byEvent(), { outcome: 'retry', retryReason: 'no-current-copy' });
    expect(queue.offerLearned({ ...learned, merkleRoot: rootHexOf(3) })).toBe('held');
    expect(queue.snapshot()).toMatchObject([{ failures: 1, nextAttemptAt: 61_000 }]);
  });

  it('is not put off by the event of the same update, and an event of another update waits as usual', () => {
    const { queue } = queueWith();
    queue.offerLearned(learned);
    expect(queue.offer(byEvent(), 30_000)).toBe('recorded');
    expect(queue.due(CG, 5)).toMatchObject([{ blockNumber: 99, checkVersion: true }]);
    queue.clear();
    queue.offerLearned(learned);
    queue.offer(byEvent(3), 30_000);
    expect(queue.snapshot()).toMatchObject([{ merkleRoot: rootHexOf(3), nextAttemptAt: 31_000 }]);
  });

  const missed = { outcome: 'retry', retryReason: 'no-current-copy' } as const;
  it.each([90_000, 300_000, 36_000_000])('an update %i ms after the last miss of the one before is due at once, and no retry comes later than the usual one', (later) => {
    for (const [outcome, usual] of [[missed, [60_000, 120_000, 240_000]], [{ outcome: 'retry', retryReason: 'failed' } as const, [60_000, 120_000, 240_000]]] as const) {
      const clock = { now: 1_000 };
      const queue = new VmRefreshQueue({ maxEntries: 4, baseBackoffMs: 60_000, maxBackoffMs: 600_000, maxAgeMs: 86_400_000, ...VM_REFRESH_TIMES, now: () => clock.now });
      queue.offer(byEvent(2));
      const early = [20_000, 30_000, 60_000].map((delay) => {
        const waits = queue.settle(byEvent(2), missed)! - clock.now;
        clock.now += delay;
        return waits;
      });
      clock.now += later - 60_000;
      queue.offer({ ...byEvent(3), blockNumber: 100 });
      expect(queue.due(CG, 1)).toMatchObject([{ merkleRoot: rootHexOf(3) }]);
      for (const longest of usual) {
        const next = queue.settle({ ...byEvent(3), blockNumber: 100 }, outcome)!;
        expect(next - clock.now).toBeLessThanOrEqual(longest);
        clock.now = next;
      }
      expect(early).toEqual([20_000, 30_000, 60_000]);
    }
  });

  it('is refused by a full queue, and the memory of roots is bounded and gives each root once', () => {
    const { queue } = queueWith(1);
    queue.offer({ ...byEvent(), ual: 'another' });
    expect(queue.offerLearned(learned)).toBe('full');
    const roots = new VmLearnedRoots(2);
    for (const asset of ['a', 'b', 'c']) roots.note(CG, asset, `0x${asset}`);
    roots.note(CG, 'c', '0xCC');
    expect([roots.take(CG, 'a', 1n), roots.take(CG, 'C', 1n), roots.take(CG, 'c', 1n)]).toEqual([[], ['0xcc'], []]);
    // The event of an update names no graph: each graph that settles the asset gets its root.
    for (const id of [1n, 2n, 3n]) roots.noteUpdate(id, `0x0${id}`);
    roots.note(CG, 'c', '0xCC');
    expect([roots.take(CG, 'c', 3n), roots.take('other', 'c', 3n), roots.take(CG, 'c', 1n)]).toEqual([['0xcc', '0x03'], ['0x03'], []]);
  });
});
