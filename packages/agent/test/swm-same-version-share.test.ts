// SPDX-License-Identifier: Apache-2.0
/**
 * Two shares of one asset with the same version number, against a real store.
 * They come from a name that was freed when its share had expired: before the
 * first publish the next share under it is version 1 again. A member with a
 * longer time limit still serves the old one.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { OperationContext } from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { parseGraphScopedSwmRecoveryDescriptors } from '../src/sync/graph-scoped-swm-recovery.js';
import { applyVerifiedSwmRecoveryGraphAsset } from '../src/sync/requester/swm-recovery-apply.js';
import { recoverContextGraphSwm } from '../src/sync/requester/swm-recovery.js';
import { createSharedMemorySnapshotMaterializer } from '../src/sync/requester/swm-snapshot-materializer.js';
import { MemoryWorkspaceSnapshotStore } from './_helpers/memory-workspace-snapshot-store.js';
import { completeRecoveryApplyDeps, recoveryPage } from './_helpers/swm-recovery-fixture.js';
import { makeSwmSyncHarness } from './_helpers/swm-sync-harness.js';
import { swmFixtures, type SwmShare } from './swm-descriptor-fixtures.js';

const CG = 'same-version-shares';
const DKG = 'http://dkg.io/ontology/';
const UAL = 'did:dkg:hardhat:31337/0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/9';
const ctx = { operationId: 'test', operationName: 'sync' } as unknown as OperationContext;
const fx = swmFixtures(CG);
const DAY = 86_400_000;
const FIRST = new Date('2026-01-01T00:00:00.000Z');
const LATER = new Date(FIRST.getTime() + 31 * DAY);
const shared = (version: number, marker: string, sharedAt: Date, more: Partial<Parameters<typeof fx.share>[0]> = {}) =>
  fx.share({ version, operationId: `op-${marker}`, marker, ual: UAL, sharedAt, ...more });
const inGraph = (share: SwmShare): Quad[] => share.payload.map(quad => ({ ...quad, graph: share.assertionGraph }));
/** As a node without a snapshot store serves it: the content travels with the page of data. */
const inDataPage = (share: SwmShare) => {
  const graph = `did:dkg:context-graph:${CG}/_shared_memory_snapshots/_/${share.operationId}/ka`;
  return {
    served: { ...share, meta: share.meta.map(quad => quad.predicate === `${DKG}publicSnapshotRef`
      ? { ...quad, predicate: `${DKG}publicSnapshotGraph`, object: graph } : quad) },
    data: share.payload.map(quad => ({ ...quad, graph })),
  };
};
const root = (byte: number) => new Uint8Array(32).fill(byte);

describe('a share that comes back under a version number that is in use again', () => {
  const stores: OxigraphStore[] = [];
  afterEach(async () => { await Promise.all(stores.splice(0).map(store => store.close())); });

  const nodeWith = async (share: SwmShare, rows: Quad[] = [...share.meta, ...inGraph(share)]) => {
    const store = new OxigraphStore();
    stores.push(store);
    await store.insert(rows);
    return store;
  };
  const holds = async (store: OxigraphStore, share: SwmShare) => {
    const content = await store.query(`SELECT ?o WHERE { GRAPH <${share.assertionGraph}> { ?s ?p ?o } }`);
    const head = await store.query(
      `SELECT ?o WHERE { GRAPH <${fx.metaGraph}> { <${share.headSubject}> <${DKG}shareOperationId> ?o } }`);
    if (content.type !== 'bindings' || head.type !== 'bindings') throw new Error('unexpected result');
    return { content: [...new Set(content.bindings.map(row => row.o))], operations: head.bindings.map(row => row.o) };
  };
  const only = (share: SwmShare) => ({ content: [share.payload[0]!.object], operations: [`"${share.operationId}"`] });

  const lanes = {
    'catch-up of shared memory': async (store: OxigraphStore, served: SwmShare, data: Quad[] = []) => {
      await makeSwmSyncHarness({
        ctx, contextGraphId: CG, store, served, verifiedDataOverride: [],
        fetchPage: async ({ phase }, page) => phase === 'data' ? { ...page, quads: data, nextOffset: data.length } : page,
      }).run();
    },
    'recovery of a private graph': async (store: OxigraphStore, served: SwmShare, data: Quad[] = []) => {
      const publicSnapshotStore = new MemoryWorkspaceSnapshotStore();
      if (data.length === 0) await publicSnapshotStore.putSnapshot({ digest: served.digest, quads: served.payload });
      await recoverContextGraphSwm({
        ctx, remotePeerId: 'peer-curator', contextGraphId: CG, deadline: Number.MAX_SAFE_INTEGER,
        fetchSyncPages: async (...[, , , , phase]: unknown[]) => recoveryPage(phase === 'meta' ? [...served.meta] : data),
        processSharedMemoryBatch: async (dataQuads: Quad[], metaQuads: Quad[]) => ({
          verifiedData: dataQuads, verifiedMeta: metaQuads, entityCreators: [], droppedDataTriples: 0,
        }),
        ...completeRecoveryApplyDeps(store),
        store, publicSnapshotStore, ensureContextGraph: async () => {}, setCheckpoint: () => {}, deleteCheckpoint: () => {},
      });
    },
    'recovery of one asset': async (store: OxigraphStore, served: SwmShare) => {
      const [descriptor] = parseGraphScopedSwmRecoveryDescriptors({ contextGraphId: CG, metaQuads: served.meta });
      const materializer = createSharedMemorySnapshotMaterializer({
        store, writeLocks: new Map<string, Promise<void>>(), invalidateListContextGraphsCache: () => {},
      });
      const applied = await applyVerifiedSwmRecoveryGraphAsset({
        contextGraphId: CG,
        asset: { kind: 'replace', descriptor: descriptor!, replacementQuads: inGraph(served) },
        ports: {
          store, snapshotMaterializer: materializer,
          replaceMetaForGraphAssets: async assets => {
            for (const asset of assets) await materializer.replaceHeadMetadata(CG, asset);
          },
        },
      });
      const withheld = new Set(applied.withholdRows);
      await store.insert(descriptor!.metadataQuads.filter(row => !withheld.has(row)));
    },
  };

  describe.each(Object.entries(lanes))('%s', (lane, sync) => {
    it.each([1, 2])('keeps the new content of version %i when a member serves the old one', async (version) => {
      const old = shared(version, 'old', FIRST);
      const next = shared(version, 'next', LATER);
      const author = await nodeWith(next);

      await sync(author, old);
      await sync(author, old);

      expect(await holds(author, next)).toEqual(only(next));
    });

    // One asset is only recovered when its content is not here, so the same content for the same peers does not get there.
    it.each(lane === 'recovery of one asset' ? ['ownerOnly'] as const : ['ownerOnly', 'public'] as const)(
      'keeps the new share when a member serves the same content with the old one (%s)', async (accessPolicy) => {
      const old = shared(1, 'same', FIRST, { operationId: 'op-old', accessPolicy });
      const next = shared(1, 'same', LATER, { operationId: 'op-next' });
      const author = await nodeWith(next);

      await sync(author, old);
      await sync(author, old);

      expect(await holds(author, next)).toEqual(only(next));
    });

    it('brings the new content to a member that still has the old one', async () => {
      const old = shared(1, 'old', FIRST);
      const next = shared(1, 'next', LATER);
      const member = await nodeWith(old);

      await sync(member, next);

      expect(await holds(member, next)).toEqual(only(next));
    });

    it('tells two shares apart by their private part alone', async () => {
      const old = shared(1, 'same', FIRST, { operationId: 'op-old', privateTripleCount: 1, privateMerkleRoot: root(1) });
      const next = shared(1, 'same', LATER, { operationId: 'op-next', privateTripleCount: 1, privateMerkleRoot: root(2) });
      const author = await nodeWith(next);

      await sync(author, old);

      expect(await holds(author, next)).toEqual(only(next));
    });

    it('takes the old content when the new one is recorded here but its content is missing', async () => {
      const old = shared(1, 'old', FIRST);
      const next = shared(1, 'next', LATER);
      const node = await nodeWith(next, [...next.meta]);

      await sync(node, old);

      expect(await holds(node, old)).toEqual(only(old));
    });
  });

  it.each(['catch-up of shared memory', 'recovery of a private graph'] as const)(
    '%s keeps the new content when the old one comes with the page of data', async (lane) => {
      const next = shared(1, 'next', LATER);
      const author = await nodeWith(next);
      const { served, data } = inDataPage(shared(1, 'old', FIRST));

      await lanes[lane](author, served, data);

      expect(await holds(author, next)).toEqual(only(next));
    });
});
