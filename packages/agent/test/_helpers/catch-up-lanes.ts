// SPDX-License-Identifier: Apache-2.0
import { contextGraphWorkspaceGraphUri, type OperationContext } from '@origintrail-official/dkg-core';
import type { OxigraphStore, Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { recoverContextGraphSwm } from '../../src/sync/requester/swm-recovery.js';
import { createSwmRecoveryMutationRuntimeV1 } from '../../src/sync/requester/swm-recovery-apply.js';
import { MemoryWorkspaceSnapshotStore } from './memory-workspace-snapshot-store.js';
import { completeRecoveryApplyDeps, recoveryPage } from './swm-recovery-fixture.js';
import { makeSwmSyncHarness } from './swm-sync-harness.js';

const ctx = { operationId: 'test', operationName: 'sync' } as unknown as OperationContext;

/** What another node serves of a graph: the rows that describe its shares, a file for each, and the data of entity shares. */
export interface ServedShares {
  readonly meta: readonly Quad[];
  readonly files: ReadonlyMap<string, readonly Quad[]>;
  readonly entity?: Quad;
}
type Warn = (message: string) => void;
/** One round on `store`: how much of it is incomplete, and the files that the node has afterwards. */
type Lane = (store: TripleStore, contextGraphId: string, served: ServedShares, warn?: Warn) => Promise<{
  readonly incomplete: number; readonly files: ReadonlyMap<string, readonly Quad[]>;
}>;

/** One round of each way in which a node catches up with the shared memory of another. */
export const CATCH_UP_LANES: Readonly<Record<string, Lane>> = {
  'catch-up of shared memory': async (store, contextGraphId, { meta, files, entity }, warn) => {
    const harness = makeSwmSyncHarness({
      ctx, contextGraphId, store, servedMeta: meta, cachedSnapshots: files, verifiedDataOverride: entity ? [entity] : [], logWarn: warn,
    });
    const { failedPhases = 0 } = await harness.run();
    return { incomplete: failedPhases, files: harness.snapshotStore.snapshots };
  },
  'recovery of a private graph': async (store, contextGraphId, { meta, files, entity }, warn) => {
    const publicSnapshotStore = new MemoryWorkspaceSnapshotStore();
    for (const [digest, quads] of files) await publicSnapshotStore.putSnapshot({ digest, quads });
    // The store as a node's own recovery uses it.
    const recovery = createSwmRecoveryMutationRuntimeV1({ store, recordDrops: () => {}, invalidateListContextGraphsCache: () => {} });
    await recoverContextGraphSwm({
      ctx, remotePeerId: 'peer-curator', contextGraphId, deadline: Number.MAX_SAFE_INTEGER,
      fetchSyncPages: async (...[, , , , phase]: unknown[]) => recoveryPage(phase === 'meta' ? [...meta] : entity ? [entity] : []),
      processSharedMemoryBatch: async (dataQuads: Quad[], metaQuads: Quad[]) => ({
        verifiedData: dataQuads, verifiedMeta: metaQuads, droppedDataTriples: 0,
        entityCreators: entity ? [{ dataGraph: contextGraphWorkspaceGraphUri(contextGraphId), entity: entity.subject, creator: 'peer-source' }] : [],
      }),
      ...completeRecoveryApplyDeps(store as OxigraphStore),
      store: recovery.store, publicSnapshotStore, ensureContextGraph: async () => {}, setCheckpoint: () => {}, deleteCheckpoint: () => {},
      logWarn: (_ctx: OperationContext, message: string) => warn?.(message),
    });
    return { incomplete: 0, files: publicSnapshotStore.snapshots };
  },
};
