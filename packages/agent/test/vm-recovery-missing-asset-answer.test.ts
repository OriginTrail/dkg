// SPDX-License-Identifier: Apache-2.0
/**
 * From a peer's ASSET_MISSING to the pause, and out of it, in one piece: the
 * agent's own pass, look, requester and store. Only the wire, the peer's
 * admission, the graph's authority, the chain and the clock are stand-ins.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@origintrail-official/dkg-core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@origintrail-official/dkg-core')>(), exchangeExperimentalExactBatch: vi.fn(),
}));

import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  MemoryLayer, PROTOCOL_STORAGE_ACK, createGraphKnowledgeAssetScope, exchangeExperimentalExactBatch,
  knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata, storeKnowledgeAssetWorkspaceHead } from '@origintrail-official/dkg-publisher';
import { GraphManager, quadToNQuad, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { DKGAgent } from '../src/index.js';
import { buildReconciledKnowledgeAssetUal, packKnowledgeAssetIdFromIdentity } from '../src/ka-identity.js';
import { EXACT_BATCH_FRAME_KIND as K, EXACT_BATCH_STREAM_PROTOCOL, type ExactBatchFrame } from '../src/sync/exact-batch-stream-contract.js';
import { VmRecoveryMissingAssets, VM_MISSING_ASSET_FRESH_MS as HOUR } from '../src/vm-recovery-missing-assets.js';
import type { VmRecoveryHostInternals } from './_helpers/vm-recovery-host.js';

const CG = 'missing-asset-answer';
const PEER = '12D3KooWZZHolderCore';
const encode = (text: string) => new TextEncoder().encode(text);
let agent: DKGAgent | undefined;

beforeEach(() => {
  vi.stubEnv('DKG_EXACT_BATCH_STREAM_ENABLED', '1');
  vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
});
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks();
  vi.mocked(exchangeExperimentalExactBatch).mockReset();
  await agent?.stop();
  agent = undefined;
});

/** A node that lacks one asset, and one peer that answers for it with whatever `frames` gives. */
async function node() {
  const chain = new MockChainAdapter();
  const { contextGraphId } = await chain.createOnChainContextGraph({ accessPolicy: 0, publishPolicy: 1 });
  const kaId = packKnowledgeAssetIdFromIdentity({ agentAddress: '0x9277a1a194fcadbb60d8df0c472e7909ead50e33', kaNumber: 408n });
  const ual = buildReconciledKnowledgeAssetUal(chain.chainId, await chain.getDKGKnowledgeAssetsAddress(), kaId);
  const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 1));
  const data: Quad[] = [{ graph, subject: 'urn:asset', predicate: 'urn:value', object: '"here"' }];
  const root = computeFlatKCRootV10(data, []);
  chain.__registerKC({ kaId, contextGraphId, merkleRootHex: ethers.hexlify(root), chunks: [],
    merkleLeafCount: data.length, byteSize: 1_024n });
  const wallet = ethers.Wallet.createRandom();
  chain.signMessage = async (digest: Uint8Array) => {
    const signature = ethers.Signature.from(await wallet.signMessage(digest));
    return { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) };
  };
  const meta = generateGraphKnowledgeAssetMetadata({ ual, contextGraphId: CG, assertionGraph: graph, assertionVersion: '1',
    merkleRoot: root, publisherPeerId: PEER, accessPolicy: 'public', timestamp: new Date(0), publicTripleCount: 1, privateTripleCount: 0 },
  { status: 'confirmed', confirmation: { kind: 'finalized-materialization', provenance: {
    batchId: kaId, materializedVersion: { blockNumber: 1, txIndex: 0 } } } });
  const missing = (): ExactBatchFrame[] => [{ kind: K.REFUSE, assetIndex: 255, sequence: 0, payload: encode('ASSET_MISSING') }];
  const served = (): ExactBatchFrame[] => [
    { kind: K.META, assetIndex: 0, sequence: 0, payload: encode(`${meta.map(quadToNQuad).join('\n')}\n`) },
    { kind: K.DATA, assetIndex: 0, sequence: 0, payload: encode(`${data.map(quadToNQuad).join('\n')}\n`) },
    { kind: K.ASSET_END, assetIndex: 0, sequence: 1, payload: new Uint8Array() },
    { kind: K.BATCH_END, assetIndex: 255, sequence: 1, payload: new Uint8Array() },
  ];
  const peer = { frames: missing, asked: 0, missing, served };
  vi.mocked(exchangeExperimentalExactBatch).mockImplementation(async (_router, _peer, _start, options, consume) => {
    peer.asked += 1;
    const frames = peer.frames();
    return consume({ signal: new AbortController().signal, assetUals: options.assetUals, windowSize: 2,
      next: async () => frames.shift(), send: async () => {} } as never);
  });

  agent = await DKGAgent.create({ name: 'MissingAssetAnswer', chainAdapter: chain });
  const internals = agent as unknown as VmRecoveryHostInternals & {
    store: TripleStore; router: unknown; subscribedContextGraphs: Map<string, unknown>;
  };
  internals.node = { peerId: '12D3KooWMissingAssetLocal', libp2p: { getConnections: () => [{ remotePeer: { toString: () => PEER } }] } };
  internals.router ??= {};
  internals.subscribedContextGraphs.set(CG, {
    subscribed: false, coreHosted: true, onChainId: contextGraphId.toString(), lastReconciledOrdinal: 0,
  });
  internals.peerCapabilityRegistry.observe(PEER, { source: 'identify-snapshot', protocols: [PROTOCOL_STORAGE_ACK] });
  internals.resolveCuratorPeerIdsForCg = async () => ({ peerIds: [PEER], curatorIsLocal: false, legacyTripleResolved: false });
  internals.ensurePeerConnected = async () => undefined;
  internals.waitForSyncProtocol = async () => true;
  internals.ensurePeerAdmittedForRecovery = async () => true;
  internals.getSyncReconcilerConnectionKey = () => 'connection';
  internals.vmReconcileRotationNow = () => Date.now();
  agent.canReadContextGraph = async () => true;
  agent.requireLocalCgMatchesOnChainSlot = async () => true;
  vi.spyOn(agent, 'getPeerProtocols').mockResolvedValue([EXACT_BATCH_STREAM_PROTOCOL]);
  vi.spyOn(agent, 'resolveRegisteredContextGraphAuthority')
    .mockResolvedValue({ kind: 'public', onChainId: contextGraphId.toString() } as never);
  const look = vi.spyOn(internals, 'reconcileChainOrdinal');
  const pass = (after = 0) => {
    vi.setSystemTime(Date.now() + after);
    return agent!.runVmReconcileForCg(CG, 'periodic');
  };
  const rests = () => agent!.createVmReconcileDeps(CG, 0, {
    kind: 'subscription', onChainId: contextGraphId.toString(), cursor: { watermark: 0, ahead: new Map() }, sub: {},
  } as never).restingOrdinals!(CG, contextGraphId)(0);
  /** Asked over two hours, the asset has its first pause. */
  const untilPaused = async () => {
    await pass();
    expect(peer.asked).toBe(1);
    expect(rests()).toBe(false);
    for (let sweep = 0; sweep < 12 && !rests(); sweep += 1) await pass(HOUR / 6);
    expect(rests()).toBe(true);
    look.mockClear();
    peer.asked = 0;
  };
  return { ual, internals, look, pass, peer, rests, untilPaused };
}

it('turns the ASSET_MISSING of a peer into a pause, and asks again after it', async () => {
  const n = await node();
  await n.untilPaused();
  await n.pass(HOUR / 60);
  expect(n.look).not.toHaveBeenCalled();
  expect(n.peer.asked).toBe(0);

  const forgotten = vi.spyOn(VmRecoveryMissingAssets.prototype, 'forget');
  n.peer.frames = n.peer.served;
  expect(await n.pass(HOUR)).toMatchObject({ watermarkAfter: 1 });
  expect(n.peer.asked).toBe(1);
  expect(forgotten).toHaveBeenCalledWith(expect.objectContaining({ localCgId: CG, ordinal: 0 }));
});

it('looks at the asset in the next pass when a share of it was stored here meanwhile', async () => {
  const n = await node();
  await n.untilPaused();
  await storeKnowledgeAssetWorkspaceHead({ store: n.internals.store, graphManager: new GraphManager(n.internals.store),
    contextGraphId: CG, kaUal: n.ual, assertionVersion: 1, shareOperationId: 'late-share' });
  expect(n.rests()).toBe(false);
  await n.pass();
  expect(n.look).toHaveBeenCalled();
});

it('does not end the pause for a write about another asset', async () => {
  const n = await node();
  await n.untilPaused();
  await storeKnowledgeAssetWorkspaceHead({ store: n.internals.store, graphManager: new GraphManager(n.internals.store),
    contextGraphId: CG, kaUal: n.ual.replace(/408$/, '409'), assertionVersion: 1, shareOperationId: 'other-share' });
  expect(n.rests()).toBe(true);
});
