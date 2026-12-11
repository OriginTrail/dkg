import { FrozenSharedMemoryManifestRun } from '../src/sync/requester/frozen-shared-memory-manifest.js';
import { TEST_SNAPSHOT_STORAGE } from '../../../scripts/testing/snapshot-storage.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { contextGraphWorkspaceGraphUri, contextGraphWorkspaceMetaGraphUri, type OperationContext } from '@origintrail-official/dkg-core';
import { FileWorkspacePublicSnapshotStore, serializeWorkspacePublicSnapshotQuads, TripleStoreAsyncLiftPublisher } from '@origintrail-official/dkg-publisher';
import { withLegacyRawLiftTestSeeder } from '../../publisher/test/_helpers/legacy-raw-lift.js';
import type { Quad } from '@origintrail-official/dkg-storage';
import type {
  SyncPageFetchOptions,
  SyncPageResult,
} from '../src/sync/requester/page-fetch.js';
import { DKGAgent } from '../src/index.js';

const CONTEXT_GRAPH = 'swm-snapshot-sync';
const ENTITY = 'urn:swm:snapshot-sync:entity';
const REMOTE_PEER = '12D3KooWSnapshotSyncRemote';

describe('SWM snapshot catch-up sync', () => {
  const tempDirs: string[] = [];
  const agents: DKGAgent[] = [];

  afterEach(async () => {
    await Promise.all(agents.splice(0).map(async (agent) => {
      await agent.stop().catch(() => {});
      await agent.store.close().catch(() => {});
    }));
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it.each([false, true])('measures continuation replay with a run-owned manifest (frozen=%s)', async frozen => {
    const nodeADataDir = await tempDataDir(); const nodeBDataDir = await tempDataDir();
    const nodeA = await createAgent(nodeADataDir, 'MeasuredA'); const nodeB = await createAgent(nodeBDataDir, 'MeasuredB');
    const snapshots = new FileWorkspacePublicSnapshotStore(join(nodeADataDir, 'swm-public-snapshots'), undefined, TEST_SNAPSHOT_STORAGE);
    const payload = Array.from({ length: 256 }, (_, i) => ({
      subject: ENTITY, predicate: `urn:field:${i}`, object: `"payload-${i}"`, graph: '',
    }));
    const write = await nodeA.publisher.writeToWorkspace(CONTEXT_GRAPH, payload, { publisherPeerId: 'peer-a' });
    const options = { omitSnapshots: true }; installSharedMemorySyncMock(nodeB, nodeA, snapshots, options);
    const manifestRun = frozen ? new FrozenSharedMemoryManifestRun() : undefined;
    const rounds = [];
    for (let pass = 0; pass < 3; pass++) {
      if (pass === 2) options.omitSnapshots = false;
      rounds.push(await nodeB.syncSharedMemoryFromPeerDetailed(REMOTE_PEER, [CONTEXT_GRAPH], { manifestRun }));
    }
    console.log('GH2078 measured replay/snapshot bytes', JSON.stringify(rounds.map(r => ({ replay: r.replayPhaseBytesReceived, snapshot: r.snapshotPhaseBytesReceived, coverage: r.swmCoverage }))));
    expect(rounds[2]!.snapshotPhaseBytesReceived).toBeGreaterThan(0);
    expect(rounds[2]!.swmCoverage).toMatchObject({ manifestComplete: true,
      snapshotsTotal: 1, snapshotsResolved: 1, missingCount: 0, materializationFailures: 0 });
    expect(rounds[2]!.failedPeers).toBe(0);
    expect(rounds[2]!.failedPhases).toBe(0);
    const targetSnapshots = new FileWorkspacePublicSnapshotStore(join(nodeBDataDir, 'swm-public-snapshots'), undefined, TEST_SNAPSHOT_STORAGE);
    const ref = await getSnapshotRef(nodeB, write.shareOperationId);
    const recovered = await targetSnapshots.getSnapshot(ref);
    expect(recovered).toHaveLength(payload.length);
    expect(recovered).toEqual(expect.arrayContaining(payload));

    expect(rounds[0]!.replayPhaseBytesReceived).toBeGreaterThan(0);
    expect(rounds.slice(1).map(round => round.replayPhaseBytesReceived)).toEqual(frozen ? [0, 0] : [rounds[0]!.replayPhaseBytesReceived, rounds[0]!.replayPhaseBytesReceived]);
    if (manifestRun) {
      const fresh = await nodeB.syncSharedMemoryFromPeerDetailed(REMOTE_PEER, [CONTEXT_GRAPH], { manifestRun, freshSnapshot: true });
      expect(fresh.replayPhaseBytesReceived).toBeGreaterThan(0);
      const afterFresh = await nodeB.syncSharedMemoryFromPeerDetailed(REMOTE_PEER, [CONTEXT_GRAPH], { manifestRun });
      expect(afterFresh.replayPhaseBytesReceived).toBeGreaterThan(0); // a fresh call clears rather than repopulates the frozen walk
      const otherRun = new FrozenSharedMemoryManifestRun();
      const independent = await nodeB.syncSharedMemoryFromPeerDetailed(REMOTE_PEER, [CONTEXT_GRAPH], { manifestRun: otherRun });
      expect(independent.replayPhaseBytesReceived).toBeGreaterThan(0); otherRun.close();
    }
    manifestRun?.close();
  });

  it('syncs disk public snapshots before inserting publicSnapshotRef metadata', async () => {
    const nodeADataDir = await tempDataDir();
    const nodeBDataDir = await tempDataDir();
    const nodeA = await createAgent(nodeADataDir, 'SnapshotSyncA');
    const nodeB = await createAgent(nodeBDataDir, 'SnapshotSyncB');
    const sourceSnapshots = new FileWorkspacePublicSnapshotStore(join(nodeADataDir, 'swm-public-snapshots'), undefined, TEST_SNAPSHOT_STORAGE);
    const targetSnapshots = new FileWorkspacePublicSnapshotStore(join(nodeBDataDir, 'swm-public-snapshots'), undefined, TEST_SNAPSHOT_STORAGE);

    const write = await nodeA.publisher.writeToWorkspace(CONTEXT_GRAPH, [
      { subject: ENTITY, predicate: 'http://schema.org/name', object: '"Synced Snapshot"', graph: '' },
      { subject: `${ENTITY}/.well-known/genid/child`, predicate: 'http://schema.org/value', object: '"Nested"', graph: '' },
    ], { publisherPeerId: 'peer-a' });

    installSharedMemorySyncMock(nodeB, nodeA, sourceSnapshots);

    const inserted = await nodeB.syncSharedMemoryFromPeer(REMOTE_PEER, [CONTEXT_GRAPH]);
    expect(inserted).toBeGreaterThan(0);

    await expect(targetSnapshots.getSnapshot(await getSnapshotRef(nodeB, write.shareOperationId))).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ subject: ENTITY, predicate: 'http://schema.org/name', object: '"Synced Snapshot"', graph: '' }),
        expect.objectContaining({ subject: `${ENTITY}/.well-known/genid/child`, predicate: 'http://schema.org/value', object: '"Nested"', graph: '' }),
      ]),
    );

    const metaGraph = contextGraphWorkspaceMetaGraphUri(CONTEXT_GRAPH);
    const legacyPayloads = await nodeB.store.query(
      `SELECT ?payload WHERE { GRAPH <${metaGraph}> { ?s <http://dkg.io/ontology/publicStagedQuads> ?payload } }`,
    );
    expect(legacyPayloads.type).toBe('bindings');
    if (legacyPayloads.type === 'bindings') {
      expect(legacyPayloads.bindings).toHaveLength(0);
    }

    const asyncPublisher = withLegacyRawLiftTestSeeder(new TripleStoreAsyncLiftPublisher(nodeB.store, {
      publicSnapshotStore: targetSnapshots,
    }), nodeB.store, {
      now: () => Date.now(),
      idGenerator: () => 'swm-snapshot-legacy-job',
    });
    const jobId = await asyncPublisher.seedLegacyRawLift({
      swmId: 'swm-main',
      shareOperationId: write.shareOperationId,
      roots: [ENTITY],
      contextGraphId: CONTEXT_GRAPH,
      namespace: 'aloha',
      scope: 'person-profile',
      transitionType: 'CREATE',
      authority: { type: 'owner', proofRef: 'proof:owner:1' },
    });
    const payload = await asyncPublisher.inspectPreparedPayload(jobId);
    // GH #1122 — the async lift preserves caller root IRIs (parity with sync):
    // the prepared payload carries the verbatim caller subjects (root + its
    // skolemized child), not a dkg:<cg>:<ns>:<scope>/… rewrite.
    expect(payload?.publishOptions.quads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: ENTITY,
          predicate: 'http://schema.org/name',
          object: '"Synced Snapshot"',
          graph: '',
        }),
        expect.objectContaining({
          subject: `${ENTITY}/.well-known/genid/child`,
          predicate: 'http://schema.org/value',
          object: '"Nested"',
          graph: '',
        }),
      ]),
    );
  });

  it('does not insert dangling publicSnapshotRef metadata when remote snapshots are unavailable', async () => {
    const nodeADataDir = await tempDataDir();
    const nodeBDataDir = await tempDataDir();
    const nodeA = await createAgent(nodeADataDir, 'SnapshotSyncMissingA');
    const nodeB = await createAgent(nodeBDataDir, 'SnapshotSyncMissingB');
    const sourceSnapshots = new FileWorkspacePublicSnapshotStore(join(nodeADataDir, 'swm-public-snapshots'), undefined, TEST_SNAPSHOT_STORAGE);

    await nodeA.publisher.writeToWorkspace(CONTEXT_GRAPH, [
      { subject: ENTITY, predicate: 'http://schema.org/name', object: '"Missing Snapshot"', graph: '' },
    ], { publisherPeerId: 'peer-a' });

    installSharedMemorySyncMock(nodeB, nodeA, sourceSnapshots, { omitSnapshots: true });

    const detailed = await (nodeB as unknown as {
      syncSharedMemoryFromPeerDetailed(peerId: string, contextGraphIds: string[]): Promise<{
        failedPeers: number;
        failedPhases: number;
        completedPhases: number;
        insertedDataTriples: number;
        insertedMetaTriples: number;
        insertedTriples: number;
      }>;
    }).syncSharedMemoryFromPeerDetailed(REMOTE_PEER, [CONTEXT_GRAPH]);
    // The peer is reachable and its verified data phase can be retained, but
    // the immutable snapshot is incomplete. Keep the snapshot phase failed so
    // lifecycle readiness retries, while never making its metadata visible.
    expect(detailed.failedPeers).toBe(0);
    expect(detailed.failedPhases).toBe(1);
    expect(detailed.completedPhases).toBe(1);
    expect(detailed.insertedDataTriples).toBe(1);
    expect(detailed.insertedMetaTriples).toBe(0);
    expect(detailed.insertedTriples).toBe(1);

    const metaGraph = contextGraphWorkspaceMetaGraphUri(CONTEXT_GRAPH);
    // RFC ka-metadata-trim Phase 2: the snapshot pointer is the digest row
    // (no more `dkg:publicSnapshotRef`); a failed sync must leave NEITHER.
    const refs = await nodeB.store.query(
      `SELECT ?ref WHERE { GRAPH <${metaGraph}> { ?s <http://dkg.io/ontology/publicSnapshotRef> ?ref } }`,
    );
    expect(refs.type).toBe('bindings');
    if (refs.type === 'bindings') {
      expect(refs.bindings).toHaveLength(0);
    }
    const digests = await nodeB.store.query(
      `SELECT ?digest WHERE { GRAPH <${metaGraph}> { ?s <http://dkg.io/ontology/publicQuadsDigest> ?digest } }`,
    );
    expect(digests.type).toBe('bindings');
    if (digests.type === 'bindings') {
      expect(digests.bindings).toHaveLength(0);
    }
  });

  async function tempDataDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-swm-snapshot-sync-'));
    tempDirs.push(dir);
    return dir;
  }

  async function createAgent(dataDir: string, name: string): Promise<DKGAgent> {
    const agent = await DKGAgent.create({
      name,
      dataDir,
      sharedMemoryPublicSnapshotStorage: TEST_SNAPSHOT_STORAGE,
      listenHost: '127.0.0.1',
      rfc64CatalogActivation: { enabled: false },
    });
    (agent as unknown as {
      resolveRfc64CatalogReceiverAuthorityV1: () => { legacySyncAllowed: boolean };
    }).resolveRfc64CatalogReceiverAuthorityV1 = () => ({ legacySyncAllowed: true });
    agents.push(agent);
    return agent;
  }
});

function installSharedMemorySyncMock(
  target: DKGAgent,
  source: DKGAgent,
  sourceSnapshots: FileWorkspacePublicSnapshotStore,
  options: { omitSnapshots?: boolean } = {},
): void {
  (target as unknown as { canUseSharedMemoryForContextGraph: () => Promise<boolean> }).canUseSharedMemoryForContextGraph = async () => true;
  (target as unknown as {
    fetchSyncPages: (
      ctx: OperationContext,
      remotePeerId: string,
      contextGraphId: string,
      includeSharedMemory: boolean,
      phase: 'data' | 'meta' | 'snapshot',
      graphUri: string,
      deadline: number,
      options?: SyncPageFetchOptions,
    ) => Promise<SyncPageResult>;
  }).fetchSyncPages = async (_ctx, _remotePeerId, contextGraphId, _includeSharedMemory, phase, graphUri, _deadline, fetchOptions = {}) => {
    const { snapshotRef } = fetchOptions;
    let quads: Quad[] = [];
    if (phase === 'snapshot') {
      quads = options.omitSnapshots || !snapshotRef
        ? []
        : (await sourceSnapshots.getSnapshot(snapshotRef)) ?? [];
    } else {
      quads = await selectGraphQuads(source, graphUri || (
        phase === 'meta'
          ? contextGraphWorkspaceMetaGraphUri(contextGraphId)
          : contextGraphWorkspaceGraphUri(contextGraphId)
      ));
    }
    return {
      quads,
      bytesReceived: phase === 'snapshot'
        ? Buffer.byteLength(serializeWorkspacePublicSnapshotQuads(quads), 'utf8')
        : Buffer.byteLength(JSON.stringify(quads), 'utf8'),
      resumedFromOffset: 0,
      nextOffset: quads.length,
      checkpointKey: `mock:${phase}:${snapshotRef ?? 'graph'}`,
      completed: true,
      timedOut: false,
    };
  };
}

async function selectGraphQuads(agent: DKGAgent, graph: string): Promise<Quad[]> {
  const result = await agent.store.query(
    `SELECT ?s ?p ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } } ORDER BY ?s ?p ?o`,
  );
  if (result.type !== 'bindings') return [];
  return result.bindings.map((row) => ({
    subject: row['s'],
    predicate: row['p'],
    object: row['o'],
    graph,
  }));
}

async function getSnapshotRef(agent: DKGAgent, shareOperationId: string): Promise<string> {
  const metaGraph = contextGraphWorkspaceMetaGraphUri(CONTEXT_GRAPH);
  // Read-both (RFC ka-metadata-trim Phase 2): `dkg:publicSnapshotRef` is no
  // longer written — for store-backed rows the ref IS `dkg:publicQuadsDigest`
  // (`putSnapshot` returns `ref === digest`). A legacy explicit ref row,
  // when present, still wins.
  const result = await agent.store.query(
    `SELECT ?ref ?digest WHERE {
      GRAPH <${metaGraph}> {
        ?s <http://dkg.io/ontology/shareOperationId> "${shareOperationId}" ;
           <http://dkg.io/ontology/publicQuadsDigest> ?digest .
        OPTIONAL { ?s <http://dkg.io/ontology/publicSnapshotRef> ?ref }
      }
    } LIMIT 1`,
  );
  if (result.type !== 'bindings') throw new Error('Unexpected snapshot ref query result');
  const ref = (result.bindings[0]?.['ref'] ?? result.bindings[0]?.['digest'])?.replace(/^"|"$/g, '');
  if (!ref) throw new Error(`Missing snapshot ref for ${shareOperationId}`);
  return ref;
}
