// SPDX-License-Identifier: Apache-2.0
/**
 * This node publishes the share that it stores, and the result is not known yet. A sync that serves another share of the
 * asset leaves the stored one: only that can be recorded as published once the transaction is mined.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OperationContext } from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { recoverContextGraphSwm } from '../src/sync/requester/swm-recovery.js';
import { sharedMemoryRoundFoundNothingMissing } from '../src/sync/shared-memory-diagnostics.js';
import { MemoryWorkspaceSnapshotStore } from './_helpers/memory-workspace-snapshot-store.js';
import { completeRecoveryApplyDeps, recoveryPage } from './_helpers/swm-recovery-fixture.js';
import { makeSwmSyncHarness } from './_helpers/swm-sync-harness.js';
import { swmFixtures, type SwmShare } from './swm-descriptor-fixtures.js';

const CG = 'sync-beside-open-publish';
const DKG = 'http://dkg.io/ontology/';
const UAL = 'did:dkg:hardhat:31337/0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/9';
const ctx = { operationId: 'test', operationName: 'sync' } as unknown as OperationContext;
const fx = swmFixtures(CG);
const FIRST = new Date('2026-01-01T00:00:00.000Z');
const LATER = new Date('2026-02-01T00:00:00.000Z');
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

describe('a sync beside an open publish', () => {
  let store: OxigraphStore;
  const isPublishOpen = vi.fn<(contextGraphId: string, kaUal: string) => Promise<boolean>>();
  beforeEach(() => { store = new OxigraphStore(); isPublishOpen.mockReset().mockResolvedValue(true); });
  afterEach(() => store.close());

  const nodeWith = (share: SwmShare) => store.insert([...share.meta, ...inGraph(share)]);
  const holds = async (share: SwmShare) => {
    const content = await store.query(`SELECT ?o WHERE { GRAPH <${share.assertionGraph}> { ?s ?p ?o } }`);
    const head = await store.query(`SELECT ?p ?o WHERE { GRAPH <${fx.metaGraph}> { <${share.headSubject}> ?p ?o } }`);
    if (content.type !== 'bindings' || head.type !== 'bindings') throw new Error('unexpected result');
    return { content: content.bindings.map(row => row.o), operations: head.bindings.filter(row => row.p === `${DKG}shareOperationId`).map(row => row.o) };
  };
  const only = (share: SwmShare) => ({ content: share.payload.map(({ object }) => object), operations: [`"${share.operationId}"`] });

  /** Each says whether its round found nothing missing here. */
  const lanes = {
    'catch-up of shared memory': async (served: SwmShare, data: Quad[] = []) => {
      const summary = await makeSwmSyncHarness({
        ctx, contextGraphId: CG, store, served, verifiedDataOverride: [], isPublishOpen,
        fetchPage: async ({ phase }, page) => phase === 'data' ? { ...page, quads: data, nextOffset: data.length } : page,
      }).run();
      return sharedMemoryRoundFoundNothingMissing(summary);
    },
    'recovery of a private graph': async (served: SwmShare, data: Quad[] = []) => {
      const publicSnapshotStore = new MemoryWorkspaceSnapshotStore();
      if (data.length === 0) await publicSnapshotStore.putSnapshot({ digest: served.digest, quads: served.payload });
      const deps = completeRecoveryApplyDeps(store);
      deps.snapshotMaterializer.isPublishOpen = isPublishOpen;
      const result = await recoverContextGraphSwm({
        ctx, remotePeerId: 'peer-curator', contextGraphId: CG, deadline: Number.MAX_SAFE_INTEGER,
        fetchSyncPages: async (...[, , , , phase]: unknown[]) => recoveryPage(phase === 'meta' ? [...served.meta] : data),
        processSharedMemoryBatch: async (_data: Quad[], verifiedMeta: Quad[]) => ({ verifiedData: [], verifiedMeta, entityCreators: [], droppedDataTriples: 0 }),
        ...deps, store, publicSnapshotStore, ensureContextGraph: async () => {}, setCheckpoint: () => {}, deleteCheckpoint: () => {},
      });
      expect(result).toMatchObject({ completed: true });
      return sharedMemoryRoundFoundNothingMissing({ alreadyHeldAssets: result.alreadyHeldGraphs, supersededUnprovenAssets: result.leftForPublish });
    },
  };

  describe.each(Object.entries(lanes))('%s', (_lane, sync) => {
    const old = shared(1, 'old', FIRST);

    it.each([
      { what: 'a later share', next: shared(1, 'next', LATER) },
      { what: 'the next version', next: shared(2, 'next', LATER) },
    ])('leaves the stored share in place of $what, until the result is known', async ({ next }) => {
      await nodeWith(old);

      for (let round = 0; round < 2; round++) {
        expect(await sync(next)).toBe(false);
        expect(await holds(old)).toEqual(only(old));
      }
      expect(isPublishOpen).toHaveBeenCalledWith(CG, UAL);

      isPublishOpen.mockResolvedValue(false);
      await sync(next);
      expect(await holds(next)).toEqual(only(next));
    });

    it('leaves it when the content of the other one comes with the page of data', async () => {
      const next = shared(1, 'next', LATER);
      const { served, data } = inDataPage(next);
      await nodeWith(old);

      expect(await sync(served, data)).toBe(false);
      expect(await holds(old)).toEqual(only(old));

      isPublishOpen.mockResolvedValue(false);
      await sync(served, data);
      expect(await holds(next)).toEqual(only(next));
    });

    it('leaves it when only the private part differs', async () => {
      const [one, two] = [1, 2].map(byte => shared(1, 'same', byte === 1 ? FIRST : LATER, {
        operationId: `op-${byte}`, privateTripleCount: 1, privateMerkleRoot: root(byte) })) as [SwmShare, SwmShare];
      await nodeWith(one);

      expect(await sync(two)).toBe(false);
      expect(await holds(one)).toEqual(only(one));
    });

    it('leaves it when there is no answer to whether it is being published', async () => {
      await nodeWith(old);
      isPublishOpen.mockRejectedValue(new Error('no answer'));

      expect(await sync(shared(1, 'next', LATER))).toBe(false);

      expect(await holds(old)).toEqual(only(old));
    });

    it('does not ask when nothing would be replaced', async () => {
      await sync(old);
      expect(await holds(old)).toEqual(only(old));
      expect(await sync(old)).toBe(true);
      expect(await sync(shared(1, 'older', new Date(FIRST.getTime() - 1)))).toBe(true);

      expect(await holds(old)).toEqual(only(old));
      expect(isPublishOpen).not.toHaveBeenCalled();
    });
  });
});
