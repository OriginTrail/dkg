// SPDX-License-Identifier: Apache-2.0
/**
 * The name of an expired share is free again, and its next share has the same
 * version. A member can still have the earlier one, for example with a longer
 * time limit, and serve it in a shared-memory sync. The node that made both
 * keeps the later one, on every way that a sync writes an asset.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OperationContext } from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import type { SyncPhase } from '../src/sync/auth/request-build.js';
import type { SyncPageResult } from '../src/sync/requester/page-fetch.js';
import { parseGraphScopedSwmRecoveryDescriptors } from '../src/sync/graph-scoped-swm-recovery.js';
import { recoverContextGraphSwm } from '../src/sync/requester/swm-recovery.js';
import { createSharedMemorySnapshotMaterializer } from '../src/sync/requester/swm-snapshot-materializer.js';
import { MemoryWorkspaceSnapshotStore } from './_helpers/memory-workspace-snapshot-store.js';
import { completeRecoveryApplyDeps, recoveryPage } from './_helpers/swm-recovery-fixture.js';
import { makeSwmSyncHarness } from './_helpers/swm-sync-harness.js';
import { swmFixtures, type SwmShare } from './swm-descriptor-fixtures.js';

const CG = 'own-later-share';
const DKG = 'http://dkg.io/ontology/';
const UAL = 'did:dkg:hardhat:31337/0xdddddddddddddddddddddddddddddddddddddddd/4';
const OWN = 'peer-own';
const ctx = { operationId: 'test', operationName: 'sync' } as OperationContext;
const fx = swmFixtures(CG);
const at = (day: number) => new Date(Date.UTC(2026, 0, day));
const base = { version: 1, ual: UAL, publisherPeerId: OWN };
const earlier = fx.share({ ...base, operationId: 'op-earlier', marker: 'earlier', timestamp: at(1), payloadCount: 3 });
const later = fx.share({ ...base, operationId: 'op-later', marker: 'later', timestamp: at(32) });
/** The content of the later share, with another access policy. */
const earlierPolicy = fx.share({ ...base, operationId: 'op-policy', marker: 'later', timestamp: at(1), accessPolicy: 'ownerOnly' });

const inGraph = (quads: readonly Quad[], graph: string) => quads.map(quad => ({ ...quad, graph }));
/** As a node without a snapshot store serves it: the content travels with the page of data. */
const graphBacked = (share: SwmShare) => {
  const graph = `did:dkg:context-graph:${CG}/_shared_memory_snapshots/_/${share.operationId}/ka`;
  return {
    share: { ...share, meta: share.meta.map(quad => quad.predicate === `${DKG}publicSnapshotRef`
      ? { ...quad, predicate: `${DKG}publicSnapshotGraph`, object: graph } : quad) },
    data: inGraph(share.payload, graph),
  };
};

describe('a later share of the same version, made by this node itself', () => {
  const stores: OxigraphStore[] = [];
  afterEach(async () => { await Promise.all(stores.splice(0).map(store => store.close())); });
  const nodeWith = async (...shares: SwmShare[]) => {
    const store = new OxigraphStore();
    stores.push(store);
    for (const share of shares) await store.insert([...share.meta, ...inGraph(share.payload, share.assertionGraph)]);
    return store;
  };
  /** Everything a node has of the asset: which operation the head names, the operations, and the content. */
  const held = async (store: OxigraphStore) => {
    const list = async (query: string) => {
      const result = await store.query(query);
      return result.type === 'bindings' ? result.bindings.map(row => row['v']!.replace(/^"|"$/g, '')).sort() : [];
    };
    return {
      head: await list(`SELECT ?v WHERE { GRAPH <${fx.metaGraph}> { <${later.headSubject}> <${DKG}shareOperationId> ?v } }`),
      operations: await list(`SELECT ?v WHERE { GRAPH <${fx.metaGraph}> { ?op a <${DKG}WorkspaceOperation> ; <${DKG}shareOperationId> ?v } }`),
      content: await list(`SELECT DISTINCT ?v WHERE { GRAPH <${later.assertionGraph}> { ?s ?p ?v } }`),
    };
  };
  const laterOnly = { head: ['op-later'], operations: ['op-later'], content: ['later'] };

  describe('is found', () => {
    const ask = async (store: OxigraphStore, served: SwmShare, ownPeerId?: string) => {
      const materializer = createSharedMemorySnapshotMaterializer({
        store, writeLocks: new Map(), invalidateListContextGraphsCache: () => {}, ...(ownPeerId ? { ownPeerId: () => ownPeerId } : {}),
      });
      const [descriptor] = parseGraphScopedSwmRecoveryDescriptors({ contextGraphId: CG, metaQuads: served.meta });
      const stored = await materializer.readStoredHead(descriptor!);
      const query = vi.spyOn(store, 'query');
      const answer = await materializer.isOwnLaterShareMaterialized(CG, descriptor!, stored);
      return { answer, reads: query.mock.calls.length };
    };

    it('when a member serves the earlier one', async () => {
      expect(await ask(await nodeWith(later), earlier, OWN)).toMatchObject({ answer: true });
    });

    const others = { ...base, publisherPeerId: 'peer-other', operationId: 'op-other', marker: 'other', timestamp: at(32) };
    const cases: Array<[string, () => Promise<OxigraphStore>, SwmShare, string?]> = [
      ['another node made it', () => nodeWith(fx.share(others)), earlier, OWN],
      ['the member has a later one', () => nodeWith(earlier), later, OWN],
      ['its content is not here', async () => {
        const store = await nodeWith(later);
        await store.dropGraph(later.assertionGraph);
        return store;
      }, earlier, OWN],
      ['the graph has other content', async () => {
        const store = await nodeWith(later);
        await store.insert(inGraph(earlier.payload, later.assertionGraph));
        return store;
      }, earlier, OWN],
    ];
    it.each(cases)('but not when %s', async (_, open, served, ownPeerId) => {
      expect(await ask(await open(), served, ownPeerId)).toMatchObject({ answer: false });
    });

    const free: typeof cases = [
      ['the member serves the share that is stored', () => nodeWith(later), later, OWN],
      ['the versions differ', () => nodeWith(fx.share({ ...base, version: 2, operationId: 'op-v2', marker: 'v2' })), earlier, OWN],
      ['nothing is stored', () => nodeWith(), earlier, OWN],
      ['the head names both shares', () => nodeWith(earlier, later), earlier, OWN],
      ['the node has no peer id', () => nodeWith(later), earlier],
    ];
    it.each(free)('and costs no read when %s', async (_, open, served, ownPeerId) => {
      expect(await ask(await open(), served, ownPeerId)).toEqual({ answer: false, reads: 0 });
    });
  });

  const publicSync = async (store: OxigraphStore, served: SwmShare, options: { ownPeerId?: string; data?: Quad[] } = {}) => {
    const { data = [], ownPeerId = OWN } = options;
    return makeSwmSyncHarness({
      ctx, contextGraphId: CG, store, served, ownPeerId, verifiedDataOverride: [],
      fetchPage: async ({ phase }, page) => phase === 'data' ? { ...page, quads: data, nextOffset: data.length } : page,
    }).run();
  };

  const recovery = async (store: OxigraphStore, served: SwmShare, options: { ownPeerId?: string; data?: Quad[]; boundary?: boolean } = {}) => {
    const { data = [], ownPeerId = OWN, boundary = false } = options;
    const publicSnapshotStore = new MemoryWorkspaceSnapshotStore();
    await publicSnapshotStore.putSnapshot({ digest: served.digest, quads: served.payload });
    return recoverContextGraphSwm({
      ctx, remotePeerId: 'peer-curator', contextGraphId: CG, deadline: Number.MAX_SAFE_INTEGER,
      fetchSyncPages: async (_ctx: OperationContext, _peer: string, _cg: string, _shared: boolean, phase: SyncPhase): Promise<SyncPageResult> =>
        recoveryPage(phase === 'meta' ? [...served.meta] : data),
      processSharedMemoryBatch: async (dataQuads: Quad[], metaQuads: Quad[]) => ({
        verifiedData: dataQuads, verifiedMeta: metaQuads, entityCreators: [], droppedDataTriples: 0,
      }),
      ...completeRecoveryApplyDeps(store, new Map(), ownPeerId),
      ...(boundary ? { resolveRootAtomicCompanion: () => ({
        graph: 'urn:local:boundary', subject: 'urn:boundary', predicate: 'urn:operation', object: '"applied"',
      }) as never } : {}),
      store, publicSnapshotStore,
      ensureContextGraph: async () => {}, setCheckpoint: () => {}, deleteCheckpoint: () => {},
    });
  };

  describe.each([{ way: 'a public sync', sync: publicSync }, { way: 'a private recovery', sync: recovery }])('stays through $way', ({ sync }) => {
    it('of the earlier share', async () => {
      const store = await nodeWith(later);
      // A second round changes nothing either.
      for (let round = 0; round < 2; round++) {
        await sync(store, earlier);
        expect(await held(store)).toEqual(laterOnly);
      }
    });

    it('of the earlier share with the content in the page of data', async () => {
      const store = await nodeWith(later);
      const { share, data } = graphBacked(earlier);
      await sync(store, share, { data });
      expect(await held(store)).toEqual(laterOnly);
    });

    it('of an earlier share of the same content with another access policy', async () => {
      const store = await nodeWith(later);
      await sync(store, earlierPolicy);
      expect(await held(store)).toEqual(laterOnly);
    });

    it('but another node takes what it is served', async () => {
      const store = await nodeWith(later);
      await sync(store, earlier, { ownPeerId: 'peer-other' });
      expect(await held(store)).toEqual({ head: ['op-earlier'], operations: ['op-earlier'], content: ['earlier'] });
    });
  });

  it('counts as held in both', async () => {
    expect(await publicSync(await nodeWith(later), earlier)).toMatchObject({ alreadyHeldAssets: 1, insertedTriples: 0 });
    expect(await publicSync(await nodeWith(later), graphBacked(earlier).share, { data: graphBacked(earlier).data }))
      .toMatchObject({ alreadyHeldAssets: 1, insertedTriples: 0 });
    expect(await recovery(await nodeWith(later), earlier))
      .toMatchObject({ completed: true, replacedGraphs: 0, alreadyHeldGraphs: 1, insertedDataQuads: 0, insertedMetaQuads: 0 });
  });

  it('stays through a private recovery that marks what it has applied', async () => {
    const store = await nodeWith(later);
    await recovery(store, earlierPolicy, { boundary: true });
    expect(await held(store)).toEqual(laterOnly);
  });
});
