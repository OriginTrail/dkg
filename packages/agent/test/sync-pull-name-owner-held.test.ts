// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri, MemoryLayer } from '@origintrail-official/dkg-core';
import { generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';
import { SyncVerifyWorker } from '../src/sync-verify-worker.js';
import * as verification from '../src/sync-verify-worker-impl.js';
import { getSyncCheckpointKey } from '../src/sync/checkpoint/state.js';
import { classifyDurableProgress } from '../src/sync/durable-progress.js';
import { CG, PEER, createHeldProductionHarness, stopHeldProductionAgents } from './_helpers/durable-held-production.js';
import { stubLifecycleFetch } from './_helpers/sync-fetch-coalescing.js';

const SECOND = '12D3KooWRnKxyUg8W3ju7BpxN3e9NAsG1T4d6TuK53LZxD41f3RC';
const BOTH = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';

beforeEach(() => {
  // The verification itself, without the thread that a source run has no build for.
  const worker = Object.create(SyncVerifyWorker.prototype);
  worker.close = async () => undefined;
  worker.dispatch = async (method: string, ...args: never[]) => {
    const name = ({ processDurableBatch: 'processDurableBatchForWire', parseAndFilter: 'parseAndFilterNQuads' } as Record<string, string>)[method] ?? method;
    return (verification as unknown as Record<string, (...input: never[]) => unknown>)[name]!(...args);
  };
  vi.spyOn(DKGAgent.prototype as any, 'getOrCreateSyncVerifyWorker').mockReturnValue(worker);
});
afterEach(async () => { await stopHeldProductionAgents(); vi.restoreAllMocks(); });

/**
 * One asset that nobody stored here yet. PEER lists it in the graph of "reports", SECOND in the
 * graph of the context graph itself, BOTH lists it as PEER does and a second asset as SECOND does. "reports" is a sub-graph, or a context graph this node keeps.
 */
async function setup(keepsReports: boolean) {
  const h = await createHeldProductionHarness();
  await h.internal.store.delete([...h.data, ...h.meta]);
  await h.internal.store.dropGraph(h.graph);
  if (keepsReports) h.agent.setContextGraphSubscription(`${CG}/reports`, { subscribed: true, synced: true, metaSynced: true } as never);
  const atRoot = (ual: string) => {
    const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, '1'));
    return { ual, graph, data: h.data.map(quad => ({ ...quad, graph })),
      meta: generateGraphKnowledgeAssetMetadata({ ual, contextGraphId: CG, merkleRoot: h.root,
        publisherPeerId: 'publisher-peer', accessPolicy: 'public', timestamp: new Date(0), assertionVersion: '1',
        publicTripleCount: 1, privateTripleCount: 0, assertionGraph: graph,
      }, { status: 'confirmed', confirmation: { kind: 'finalized-materialization', provenance: { batchId: 0n, materializedVersion: { blockNumber: 1, txIndex: 0 } } } }) };
  };
  const root = atRoot(h.ual), other = atRoot(h.ual.replace(/7$/, '8'));
  // In the order of their graphs, as a peer serves them.
  const lists: Record<string, Array<{ ual: string; data: Quad[]; meta: Quad[] }>> = { [PEER]: [h], [SECOND]: [root], [BOTH]: [other, h] };
  const dataRequests: string[] = [];
  stubLifecycleFetch(h.agent, async call => {
    const peer = call.remotePeerId as string, listed = lists[peer]!.filter(({ ual }) => call.assetUals?.includes(ual) ?? true);
    if (call.phase === 'data') dataRequests.push(peer);
    const { phase } = call, quads = phase === 'meta' || phase === 'data' ? listed.flatMap(asset => asset[phase]) : [];
    return { quads, bytesReceived: quads.length * 100, resumedFromOffset: 0, nextOffset: quads.length,
      checkpointKey: getSyncCheckpointKey(peer, CG, false, call.phase), completed: true, timedOut: false };
  });
  const stored = async () => ({ root: await h.internal.store.countQuads(root.graph), reports: await h.internal.store.countQuads(h.graph) });
  const pull = async (...peers: string[]) => {
    const { outcome, result } = await h.agent.syncDurableRecoveryContextGraph(CG, {
      candidatePeerIds: peers, restrictToCandidatePeerIds: true, candidatesAreSyncCapable: true });
    return { outcome, ...counted(result) };
  };
  return { h, dataRequests, stored, storedOther: () => h.internal.store.countQuads(other.graph), pull };
}
const counted = (result: any) => ({ held: result.verifiedHeldAssets, rejected: result.rejectedKcs,
  ready: classifyDurableProgress(result, { complete: result.complete }).completedReadinessCleanly });
const NOTHING_HELD = { outcome: 'terminal', held: 0, rejected: 0, ready: false };

describe('an asset counts as held once it is stored for the context graph that is pulled', () => {
  it('in a sub-graph of its own', async () => {
    const { dataRequests, stored, pull } = await setup(false);
    expect(await pull(PEER)).toMatchObject({ outcome: 'terminal', ready: true });
    expect(await stored()).toEqual({ root: 0, reports: 1 });
    expect(await pull(PEER)).toEqual({ outcome: 'terminal', held: 1, rejected: 0, ready: true });
    expect(dataRequests).toEqual([PEER]);
  }, 60_000);

  it('not when a peer lists it for another kept context graph, and that peer is not asked for its data', async () => {
    const { dataRequests, stored, pull } = await setup(true);
    for (let round = 0; round < 3; round++) expect(await pull(PEER)).toEqual(NOTHING_HELD);
    expect(dataRequests).toEqual([]);
    expect(await pull(PEER, SECOND)).toEqual(NOTHING_HELD);
    expect(await stored()).toEqual({ root: 0, reports: 0 });
    // A peer that lists it for this context graph supplies it, and from then on it is held.
    expect(await pull(SECOND)).toMatchObject({ outcome: 'terminal', ready: true });
    expect(await stored()).toEqual({ root: 1, reports: 0 });
    expect(await pull(SECOND)).toEqual({ outcome: 'terminal', held: 1, rejected: 0, ready: true });
    expect(dataRequests).toEqual([SECOND]);
  }, 60_000);

  it('beside one that is listed for another kept context graph, whose peer is asked for data once', async () => {
    const { dataRequests, stored, storedOther, pull } = await setup(true);
    expect(await pull(BOTH)).toMatchObject({ outcome: 'terminal', ready: true });
    expect(await stored()).toEqual({ root: 0, reports: 0 });
    expect(await storedOther()).toBe(1);
    for (let round = 0; round < 2; round++) expect(await pull(BOTH)).toEqual({ outcome: 'terminal', held: 1, rejected: 0, ready: true });
    expect(dataRequests).toEqual([BOTH]);
  }, 60_000);

  it('not when the chain does not know the listed content', async () => {
    const { h, stored, pull } = await setup(true);
    vi.spyOn(h.chain, 'getLatestMerkleRoot').mockResolvedValue(new Uint8Array(32).fill(9));
    expect(await pull(PEER)).toEqual(NOTHING_HELD);
    expect(await stored()).toEqual({ root: 0, reports: 0 });
  }, 60_000);
});

describe('an exact fetch reports the assets that it stored', () => {
  const fetchFrom = async (keepsReports: boolean) => {
    const { h, dataRequests, stored } = await setup(keepsReports);
    const { committedExactAssetUals, result } = await h.internal.syncExactKnowledgeAssetsFromPeerDetailed(
      PEER, CG, [h.ual], { exactRecoveryTransportMode: 'legacy-only' });
    return { committed: (committedExactAssetUals ?? []).map((ual: string) => ual === h.ual), requests: dataRequests.length, ...counted(result), stored: await stored() };
  };

  it('in a sub-graph of its own', async () => {
    expect(await fetchFrom(false)).toMatchObject({ committed: [true], requests: 1, ready: true, stored: { root: 0, reports: 1 } });
  }, 60_000);

  it('and not one that was served for another kept context graph', async () => {
    expect(await fetchFrom(true)).toEqual({ committed: [], requests: 1, held: 0, rejected: 0, ready: false, stored: { root: 0, reports: 0 } });
  }, 60_000);
});
