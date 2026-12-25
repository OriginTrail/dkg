import {
  createGraphKnowledgeAssetScope,
  isRfc64LegacySwmBoundaryRetirementInProgressError,
  isSwmMerkleExcludedQuad,
} from '@origintrail-official/dkg-core';
import {
  GraphManager,
  canonicalSharedMemoryScopeWriteGraph,
  invalidateSwmMaterializationWitness,
  resolveSharedMemoryScopeGraphs,
  type Quad,
  type SharedMemoryGraphScope,
  type TripleStore,
} from '@origintrail-official/dkg-storage';

import {
  tryReplaceGraphWithDurableRootCompanionAtomically,
  type DurableRootAtomicCompanionResolver,
} from './durable-root-atomic-companion.js';
import { swmKaWriteLockKey, withKeyedLocks } from './keyed-lock.js';
import { toHex } from './metadata.js';
import {
  resolveKnowledgeAssetOperationPublicQuads,
  resolveKnowledgeAssetWorkspaceHead,
  storeKnowledgeAssetOperationPublicQuads,
  storeKnowledgeAssetWorkspaceHead,
  tryResolveKnowledgeAssetWorkspaceHead,
} from './workspace-resolution.js';
import { workspacePublicQuadsDigest } from './workspace-snapshot-store.js';
import { workspaceHeadIncludesShareOperationId } from './workspace-operation-equivalence.js';
import type { WorkspacePublicSnapshotStore } from './workspace-snapshot-store.js';

export interface StageKnowledgeAssetSharedWorkingMemoryInputV1 {
  readonly contextGraphId: string;
  readonly kaUal: string;
  readonly assertionVersion: string | number | bigint;
  readonly shareOperationId: string;
  readonly quads: readonly Quad[];
  readonly privateMerkleRoot?: Uint8Array;
  readonly privateTripleCount?: number;
  readonly publisherPeerId?: string;
  readonly accessPolicy?: 'public' | 'ownerOnly' | 'allowList';
  readonly allowedPeers?: readonly string[];
  readonly agentAddress?: string;
  readonly subGraphName?: string;
  readonly timestamp?: Date;
  /** Validate and reuse an already-promoted queued intent without restaging it. */
  readonly reuseExistingOperation?: true;
}

export interface StagedKnowledgeAssetSharedWorkingMemoryV1 {
  readonly contextGraphId: string;
  readonly shareOperationId: string;
  readonly kaUal: string;
  readonly assertionVersion: string;
  readonly subGraphName?: string;
  readonly swmGraph: string;
  readonly tripleCount: number;
  /** Exact immutable public operation snapshot consumed by this reference. */
  readonly publicQuadsDigest: string;
}

interface StageKnowledgeAssetSharedWorkingMemoryStorageInputV1
  extends StageKnowledgeAssetSharedWorkingMemoryInputV1 {
  readonly store: TripleStore;
  readonly writeLocks: Map<string, Promise<void>>;
  readonly graphManager: GraphManager;
  readonly publicSnapshotStore?: WorkspacePublicSnapshotStore;
  readonly resolveDurableRootAtomicCompanion?: DurableRootAtomicCompanionResolver;
}

/** How long one staging waits in all while the node retires legacy SWM markers in front of it. */
export const KNOWLEDGE_ASSET_STAGING_ADMISSION_WAIT_MS = 30_000;

/** How often it waits at most: the markers' fence can go up again before the staging gets to write. */
const STAGING_ADMISSION_WAITS = 3;

/**
 * Stage one complete graph-scoped SWM snapshot, waiting for a fence that
 * refuses it. The refusal comes before the staging writes anything, so the
 * whole stage can be repeated. The wait is outside the asset's write lock:
 * a receiver lease holds the fence while it takes that same lock to retire a
 * finalized copy, so a staging that waited inside would hold up what it waits
 * for. When the wait is over and the fence is still up, or the asset was shared
 * with other content meanwhile, the refusal is thrown as before.
 */
export async function stageKnowledgeAssetSharedWorkingMemoryStorageV1(
  input: StageKnowledgeAssetSharedWorkingMemoryStorageInputV1,
): Promise<StagedKnowledgeAssetSharedWorkingMemoryV1> {
  const awaitAdmission = input.resolveDurableRootAtomicCompanion?.awaitAdmission;
  let leftMs = KNOWLEDGE_ASSET_STAGING_ADMISSION_WAIT_MS;
  for (let waits = 0; ; waits += 1) {
    try {
      return await stageUnderWriteLock(input);
    } catch (refusal) {
      if (
        awaitAdmission === undefined
        || !isRfc64LegacySwmBoundaryRetirementInProgressError(refusal)
        || waits === STAGING_ADMISSION_WAITS
        || leftMs <= 0
      ) throw refusal;
      const { ual } = createGraphKnowledgeAssetScope(input.kaUal, input.assertionVersion);
      const contentBefore = await readHeadContent(input, ual);
      const startedAt = performance.now();
      await awaitAdmission({ contextGraphId: input.contextGraphId, kaUal: ual, limitMs: leftMs });
      leftMs -= performance.now() - startedAt;
      // The caller read its content before this wait. A share that landed during it is newer, and
      // staging over it would lose it; the caller's next attempt reads the new content.
      if (await readHeadContent(input, ual) !== contentBefore) throw refusal;
    }
  }
}

/** Which content the asset's SWM head names now; comparable, not parseable. */
async function readHeadContent(
  input: StageKnowledgeAssetSharedWorkingMemoryStorageInputV1,
  kaUal: string,
): Promise<string> {
  const resolution = await tryResolveKnowledgeAssetWorkspaceHead({
    store: input.store,
    graphManager: input.graphManager,
    contextGraphId: input.contextGraphId,
    kaUal,
    subGraphName: input.subGraphName,
  });
  if (resolution.status !== 'resolved') return resolution.status;
  const { assertionVersion, publicQuadsDigest, privateMerkleRoot } = resolution.head;
  return JSON.stringify([assertionVersion, publicQuadsDigest, privateMerkleRoot?.toLowerCase()]);
}

/**
 * Stage one complete graph-scoped SWM snapshot under the publisher-owned
 * canonical per-store lock domain. The returned reference names immutable
 * operation bytes, so chain and network work never runs while holding the
 * local storage lock.
 */
async function stageUnderWriteLock(
  input: StageKnowledgeAssetSharedWorkingMemoryStorageInputV1,
): Promise<StagedKnowledgeAssetSharedWorkingMemoryV1> {
  const scope = createGraphKnowledgeAssetScope(input.kaUal, input.assertionVersion);
  const lockKey = swmKaWriteLockKey(
    input.contextGraphId,
    input.subGraphName,
    scope.ual,
  );
  return withKeyedLocks(input.writeLocks, [lockKey], async () => {
    const publicQuads = input.quads.filter((quad) => !isSwmMerkleExcludedQuad(quad));
    const graphManager = input.graphManager;
    const swmBucket = graphManager.sharedMemoryUri(input.contextGraphId, input.subGraphName);
    const sharedMemoryScope: SharedMemoryGraphScope = {
      kind: 'named-lifecycle',
      identity: {
        agentAddress: scope.agentAddress,
        kaNumber: BigInt(scope.kaNumber),
      },
    };
    const swmGraph = canonicalSharedMemoryScopeWriteGraph(swmBucket, sharedMemoryScope);
    const publicQuadsDigest = workspacePublicQuadsDigest(publicQuads);
    if (input.reuseExistingOperation) {
      // A queued UPDATE already owns durable operation bytes and an access
      // envelope. Rewriting either would invalidate its retry intent or restore
      // stale work over a newer promotion. Validate under the writer lock and
      // leave every graph, operation row and original timestamp untouched.
      const head = await resolveKnowledgeAssetWorkspaceHead({
        store: input.store,
        graphManager,
        contextGraphId: input.contextGraphId,
        kaUal: scope.ual,
        subGraphName: input.subGraphName,
      });
      const normalizePeers = (peers: readonly string[] = []): string => JSON.stringify(
        [...new Set(peers.map((peer) => peer.trim()).filter(Boolean))].sort(),
      );
      const privateMerkleRoot = input.privateMerkleRoot === undefined
        ? undefined
        : `0x${toHex(input.privateMerkleRoot)}`;
      const stale = (): Error & { code: 'PUBLISH_INTENT_STALE' } => Object.assign(
        new Error(`Queued SWM operation ${input.shareOperationId} no longer matches its immutable intent`),
        { code: 'PUBLISH_INTENT_STALE' as const },
      );
      if (
        !head
        || !workspaceHeadIncludesShareOperationId(head, input.shareOperationId)
        || head.assertionVersion !== scope.assertionVersion
        || head.publicQuadsDigest !== publicQuadsDigest
        || head.publicTripleCount !== publicQuads.length
        || head.privateTripleCount !== (input.privateTripleCount ?? 0)
        || head.privateMerkleRoot?.toLowerCase() !== privateMerkleRoot
        || head.publisherPeerId !== input.publisherPeerId?.trim()
        || input.accessPolicy === undefined
        || head.access.kind !== 'persisted'
        || head.access.accessPolicy !== input.accessPolicy
        || normalizePeers(head.access.allowedPeers) !== normalizePeers(input.allowedPeers)
      ) {
        throw stale();
      }
      // The resolver checks stored bytes against their recorded digest/count.
      // Let operational read failures propagate; they are not evidence of drift.
      const snapshot = await resolveKnowledgeAssetOperationPublicQuads({
        store: input.store,
        graphManager,
        contextGraphId: input.contextGraphId,
        shareOperationId: input.shareOperationId,
        kaUal: scope.ual,
        assertionVersion: scope.assertionVersion,
        subGraphName: input.subGraphName,
        publicSnapshotStore: input.publicSnapshotStore,
      });
      if (
        snapshot.publicQuadsDigest !== publicQuadsDigest
        || snapshot.quads.length !== publicQuads.length
        || snapshot.publisherPeerId !== head.publisherPeerId
      ) {
        throw stale();
      }
      // A queued root operation can predate late-boundary tracking. Reusing
      // its immutable intent must therefore establish the marker from the
      // exact verified snapshot bytes before returning. The graph and marker
      // are one transaction; a graph-then-marker sequence would reopen the
      // crash window this boundary exists to close.
      const companion = input.subGraphName === undefined
        ? input.resolveDurableRootAtomicCompanion?.(Object.freeze({
            contextGraphId: input.contextGraphId,
            kaUal: scope.ual,
            assertionVersion: scope.assertionVersion,
            shareOperationId: input.shareOperationId,
          }))
        : undefined;
      if (companion !== undefined) {
        const replaced = await tryReplaceGraphWithDurableRootCompanionAtomically(
          input.store,
          swmGraph,
          snapshot.quads.map((quad) => ({ ...quad, graph: swmGraph })),
          companion,
        );
        await invalidateSwmMaterializationWitness(input.store, swmGraph, {
          source: 'publisher.stageKnowledgeAssetSharedWorkingMemoryV1.reuseWitnessInvalidate',
        }).catch(() => {});
        if (!replaced) {
          throw Object.assign(
            new Error(`Graph-scoped update requires atomic SWM replacement at ${swmGraph}`),
            { code: 'ATOMIC_GRAPH_REPLACE_UNSUPPORTED', graphUri: swmGraph },
          );
        }
      }
      return Object.freeze({
        contextGraphId: input.contextGraphId,
        shareOperationId: input.shareOperationId,
        kaUal: scope.ual,
        assertionVersion: scope.assertionVersion,
        ...(input.subGraphName === undefined ? {} : { subGraphName: input.subGraphName }),
        swmGraph,
        tripleCount: publicQuads.length,
        publicQuadsDigest,
      });
    }
    const priorSwmGraphs = await resolveSharedMemoryScopeGraphs(
      input.store,
      swmBucket,
      sharedMemoryScope,
    );
    const companion = input.subGraphName === undefined
      ? input.resolveDurableRootAtomicCompanion?.(Object.freeze({
          contextGraphId: input.contextGraphId,
          kaUal: scope.ual,
          assertionVersion: scope.assertionVersion,
          shareOperationId: input.shareOperationId,
        }))
      : undefined;
    const replaced = await tryReplaceGraphWithDurableRootCompanionAtomically(
      input.store,
      swmGraph,
      publicQuads.map((quad) => ({ ...quad, graph: swmGraph })),
      companion,
    );
    await invalidateSwmMaterializationWitness(input.store, swmGraph, {
      source: 'publisher.stageKnowledgeAssetSharedWorkingMemoryV1.witnessInvalidate',
    }).catch(() => {});
    if (!replaced) {
      throw Object.assign(
        new Error(`Graph-scoped update requires atomic SWM replacement at ${swmGraph}`),
        { code: 'ATOMIC_GRAPH_REPLACE_UNSUPPORTED', graphUri: swmGraph },
      );
    }
    for (const graph of priorSwmGraphs) {
      if (graph !== swmGraph) await input.store.dropGraph(graph);
    }
    await storeKnowledgeAssetOperationPublicQuads({
      store: input.store,
      graphManager,
      contextGraphId: input.contextGraphId,
      shareOperationId: input.shareOperationId,
      kaUal: scope.ual,
      assertionVersion: scope.assertionVersion,
      quads: publicQuads,
      ...(input.privateMerkleRoot === undefined
        ? {}
        : { privateMerkleRoot: input.privateMerkleRoot }),
      ...(input.privateTripleCount === undefined
        ? {}
        : { privateTripleCount: input.privateTripleCount }),
      ...(input.publisherPeerId === undefined
        ? {}
        : { publisherPeerId: input.publisherPeerId }),
      ...(input.accessPolicy === undefined ? {} : { accessPolicy: input.accessPolicy }),
      ...(input.allowedPeers === undefined ? {} : { allowedPeers: input.allowedPeers }),
      ...(input.agentAddress === undefined ? {} : { agentAddress: input.agentAddress }),
      ...(input.subGraphName === undefined ? {} : { subGraphName: input.subGraphName }),
      ...(input.timestamp === undefined ? {} : { timestamp: input.timestamp }),
      ...(input.publicSnapshotStore === undefined
        ? {}
        : { publicSnapshotStore: input.publicSnapshotStore }),
    });
    await storeKnowledgeAssetWorkspaceHead({
      store: input.store,
      graphManager,
      contextGraphId: input.contextGraphId,
      kaUal: scope.ual,
      assertionVersion: scope.assertionVersion,
      shareOperationId: input.shareOperationId,
      ...(input.subGraphName === undefined ? {} : { subGraphName: input.subGraphName }),
    });
    return Object.freeze({
      contextGraphId: input.contextGraphId,
      shareOperationId: input.shareOperationId,
      kaUal: scope.ual,
      assertionVersion: scope.assertionVersion,
      ...(input.subGraphName === undefined ? {} : { subGraphName: input.subGraphName }),
      swmGraph,
      tripleCount: publicQuads.length,
      publicQuadsDigest,
    });
  });
}
