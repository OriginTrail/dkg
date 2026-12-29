// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  MemoryLayer, contextGraphMetaUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import {
  computeFlatKCRootV10, storeKnowledgeAssetOperationPublicQuads, storeKnowledgeAssetWorkspaceHead, workspacePublicQuadsDigest,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { createSwmRecoveryMutationRuntimeV1 } from '../src/sync/requester/swm-recovery-apply.js';
import { SwmTargetExecutorSessionFactoryV1 } from '../src/sync/requester/swm-target-executor.js';
import { MemoryWorkspaceSnapshotStore } from './_helpers/memory-workspace-snapshot-store.js';

const CG = 'recovery-rounds';
const DKG = 'http://dkg.io/ontology/';
const INTEGER = 'http://www.w3.org/2001/XMLSchema#integer';
const AUTHOR = `0x${'11'.repeat(20)}`;

afterEach(() => { vi.restoreAllMocks(); });

/** One share of an asset, as the node that holds it stores it, and the rows of its publication. */
async function shareOf(n: number, name: string, sub?: string, at = '2026-12-27T00:00:00Z') {
  const ual = `did:dkg:evm:31337/${AUTHOR}/${n}`;
  const scope = createGraphKnowledgeAssetScope(ual, 1);
  const [swm, vm] = [MemoryLayer.SharedWorkingMemory, MemoryLayer.VerifiableMemory].map(layer => knowledgeAssetLayerGraphUri(CG, layer, scope, sub));
  const quads = [{ subject: `urn:thing:${n}`, predicate: 'http://schema.org/name', object: `"${name} ${n}"`, graph: '' }];
  const store = new OxigraphStore();
  const common = { store, graphManager: new GraphManager(store), contextGraphId: CG, shareOperationId: `${name}-${n}`, kaUal: ual, assertionVersion: '1', subGraphName: sub };
  await storeKnowledgeAssetOperationPublicQuads({
    ...common, quads: quads.map(quad => ({ ...quad, graph: swm! })), privateTripleCount: 0, publisherPeerId: 'peer-source', accessPolicy: 'public',
    allowedPeers: [], agentAddress: AUTHOR, timestamp: new Date(at), publicSnapshotStore: new MemoryWorkspaceSnapshotStore(),
  } as Parameters<typeof storeKnowledgeAssetOperationPublicQuads>[0]);
  await storeKnowledgeAssetWorkspaceHead(common as Parameters<typeof storeKnowledgeAssetWorkspaceHead>[0]);
  const metaGraph = `did:dkg:context-graph:${CG}${sub ? `/${sub}` : ''}/_shared_memory_meta`;
  const read = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${metaGraph}> { ?s ?p ?o } }`);
  await store.close();
  const meta: Quad[] = read.type === 'bindings' ? read.bindings.map(row => ({ subject: row['s']!, predicate: row['p']!, object: row['o']!, graph: metaGraph })) : [];
  const row = (predicate: string, object: string) => ({ subject: ual, predicate: `${DKG}${predicate}`, object, graph: contextGraphMetaUri(CG) });
  const published = [
    ...quads.map(quad => ({ ...quad, graph: vm! })), row('status', '"confirmed"'), row('assertionVersion', `"1"^^<${INTEGER}>`),
    row('merkleRoot', `"${ethers.hexlify(computeFlatKCRootV10(quads, []))}"`),
  ];
  return { ual, swm: swm!, quads, digest: workspacePublicQuadsDigest(quads), metaGraph, meta, published, stored: [...quads.map(quad => ({ ...quad, graph: swm! })), ...meta] };
}

/**
 * A member's recovery of four assets, of which a round has time for two. Two rounds go through all of them. The third
 * looks which ones are here and fetches the first two that are not again; the fourth fetches the third asset, completes,
 * and takes over what the round before it said of the first two. `before` runs before the first round, `between` before
 * the fourth. When nothing is missing the third round completes: `beforeWrite` runs between its look and its writes.
 * The last asset is new and is stored by the second round.
 */
async function recovery(sub: string | undefined, steps: {
  readonly before: (store: OxigraphStore, assets: readonly { theirs: Awaited<ReturnType<typeof shareOf>>; mine: Awaited<ReturnType<typeof shareOf>> }[]) => Promise<void>;
  readonly between?: (store: OxigraphStore, assets: readonly { theirs: Awaited<ReturnType<typeof shareOf>>; mine: Awaited<ReturnType<typeof shareOf>> }[]) => Promise<void>;
  readonly beforeWrite?: (store: OxigraphStore, assets: readonly { theirs: Awaited<ReturnType<typeof shareOf>>; mine: Awaited<ReturnType<typeof shareOf>> }[]) => Promise<void>;
  readonly isPublishOpen?: () => boolean;
}) {
  const store = new OxigraphStore();
  const start = Date.now();
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.spyOn(Date, 'now').mockImplementation(() => start + clock);
  const assets = await Promise.all([1, 2, 3, 4].map(async n => ({ theirs: await shareOf(n, 'theirs', sub), mine: await shareOf(n, 'mine', sub, '2026-12-20T00:00:00Z') })));
  const fresh = assets.at(-1)!.theirs;
  const others = assets.slice(0, -1);
  const snapshots = new MemoryWorkspaceSnapshotStore();
  for (const { theirs } of assets) await snapshots.putSnapshot(theirs);
  await steps.before(store, others);
  const none = () => undefined;
  const invalidateListContextGraphsCache = none;
  const mutation = createSwmRecoveryMutationRuntimeV1({ store, recordDrops: none, invalidateListContextGraphsCache });
  let rounds = 0;
  const executor = new SwmTargetExecutorSessionFactoryV1({
    store, writeLocks: new Map(), isPublishOpen: async () => steps.isPublishOpen?.() ?? false,
    listSubGraphs: async () => (sub ? [{ name: sub }] : []),
    createContextGraphSyncDeadline: () => { rounds += 1; return start + clock + 15; },
    privateRecoveryBudgetMs: 600_000,
    fetchSyncPages: async (_ctx, _peer, _cg, _swm, phase) => {
      if (rounds === 4 && phase === 'meta') await steps.between?.(store, others);
      const quads = phase === 'meta' ? assets.flatMap(({ theirs }) => theirs.meta) : [];
      return { quads, bytesReceived: 0, timedOut: false, resumedFromOffset: 0, nextOffset: quads.length, checkpointKey: phase, completed: true };
    },
    processSharedMemoryBatch: async (data, meta) => ({
      verifiedData: data, verifiedMeta: meta, totalFetchedDataQuads: data.length, totalFetchedMetaQuads: meta.length, droppedDataTriples: 0, emptyResponses: 0, entityCreators: [],
    }),
    publicSnapshotStore: {
      putSnapshot: input => snapshots.putSnapshot(input),
      getSnapshot: async (ref) => {
        clock += 5;
        return snapshots.getSnapshot(ref);
      },
    },
    // A graph with the author's lists has the root lane's boundary; here no asset has a row for it.
    resolveRootSnapshotAtomicCompanion: () => undefined,
    recoveryMutation: { ...mutation, ensureContextGraph: async (id) => { if (rounds === 3) await steps.beforeWrite?.(store, others); await mutation.ensureContextGraph(id); } },
    recordDrops: none, invalidateListContextGraphsCache, setCheckpoint: none, deleteCheckpoint: none, deletePublicCheckpoint: none,
    ensureOwnedMap: () => new Map(), retireFinalizedSwmTwin: async () => undefined, logInfo: none, logWarn: none, logDebug: none,
  }).createSession();
  const result = await executor.recoverPrivateTarget({ remotePeerId: 'peer-source', contextGraphId: CG });
  const shown = async ({ swm, metaGraph, ual }: Awaited<ReturnType<typeof shareOf>>) => {
    const read = async (query: string) => {
      const rows = await store.query(query);
      return rows.type === 'bindings' ? rows.bindings.map(row => row['o']!.replace(/^"|"$/g, '')) : [];
    };
    return [...await read(`SELECT ?o WHERE { GRAPH <${swm}> { ?s ?p ?o } }`), ...await read(`SELECT ?o WHERE { GRAPH <${metaGraph}> { <${ual}#dkg-swm-head> <${DKG}shareOperationId> ?o } }`)];
  };
  const state = { others: await Promise.all(others.map(({ theirs }) => shown(theirs))), fresh: await shown(fresh) };
  await store.close();
  expect(rounds).toBe(steps.beforeWrite ? 3 : 4);
  expect(state.fresh).toEqual(['theirs 4', 'theirs-4']);
  return { result, others: state.others };
}
type Assets = Parameters<Parameters<typeof recovery>[1]['before']>[1];

describe.each([['the root graph', undefined], ['a sub-graph', 'reports']])('a private recovery of several rounds, in %s', (_where, sub) => {
  const publish = (which: 'mine' | 'theirs') => async (store: OxigraphStore, assets: Assets) => {
    for (const asset of assets) {
      await store.insert(asset[which].published);
      await store.dropGraph(asset[which].swm);
      await store.deleteByPattern({ graph: asset.mine.metaGraph, subject: `${asset.mine.ual}#dkg-swm-head` });
    }
  };
  const hold = async (store: OxigraphStore, assets: Assets) => { for (const { mine } of assets) await store.insert(mine.stored); };

  it('completes beside published assets, and stores nothing of them', async () => {
    const { result, others } = await recovery(sub, { before: publish('theirs') });
    expect(result).toMatchObject({ completed: true, alreadyHeldGraphs: 4, leftForPublish: 0 });
    expect(others).toEqual([[], [], []]);
  });

  it('stores nothing of an asset whose publication ends while it runs', async () => {
    const { result, others } = await recovery(sub, { before: async () => undefined, beforeWrite: publish('theirs') });
    expect(result).toMatchObject({ completed: true, alreadyHeldGraphs: 4, leftForPublish: 0 });
    expect(others).toEqual([[], [], []]);
  });

  it('keeps the shares that this node publishes, and counts the peer\'s as missing', async () => {
    const { result, others } = await recovery(sub, { before: hold, isPublishOpen: () => true });
    expect(result).toMatchObject({ completed: true, alreadyHeldGraphs: 1, leftForPublish: 3 });
    expect(others).toEqual([1, 2, 3].map(n => [`mine ${n}`, `mine-${n}`]));
  });

  it('writes no head beside other content when the publish is refused between two rounds', async () => {
    let open = true;
    const { result, others } = await recovery(sub, { before: hold, isPublishOpen: () => open, between: async () => { open = false; } });
    expect(result).toMatchObject({ completed: true, alreadyHeldGraphs: 1, leftForPublish: 2 });
    expect(others).toEqual([['mine 1', 'mine-1'], ['mine 2', 'mine-2'], ['theirs 3', 'theirs-3']]);
  });

  it('counts the peer\'s share as missing when this node\'s own is published between two rounds', async () => {
    let open = true;
    const { result, others } = await recovery(sub, {
      before: hold, isPublishOpen: () => open, between: async (store, assets) => { open = false; await publish('mine')(store, assets); },
    });
    expect(result).toMatchObject({ completed: true, alreadyHeldGraphs: 1, leftForPublish: 2 });
    expect(others).toEqual([[], [], ['theirs 3', 'theirs-3']]);
  });
});
