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

  it('stops a snapshot download at the first page beyond the declared row count', async () => {
    const extraPages = Array.from({ length: 20 }, (_, index) => [
      { subject: ENTITY, predicate: 'http://schema.org/extra', object: `"${index}"`, graph: '' },
    ]);
    const served = await syncPagedSnapshot({ toPages: (snapshot) => [snapshot, ...extraPages] });

    // The first page already holds every declared row and the second breaks the
    // count, so the other 19 must never be requested, let alone kept in memory.
    expect(served.requestedOffsets).toEqual([0, 3]);
    await expectSnapshotRejected(served);
  });

  it('completes a snapshot whose pages add up to exactly the declared row count', async () => {
    const served = await syncPagedSnapshot({ toPages: (snapshot) => snapshot.map((quad) => [quad]) });

    expect(served.requestedOffsets).toEqual([0, 1, 2, 3]);
    expect(served.summary).toMatchObject({ failedPeers: 0, failedPhases: 0 });
    expect(await served.targetSnapshots.getSnapshot(served.ref)).toHaveLength(3);
    expect(await getSnapshotRef(served.target, served.shareOperationId)).toBe(served.ref);
  });

  it.each([
    // The oversized claim lifts nothing: the stream ends short of it.
    { declared: String(Number.MAX_SAFE_INTEGER), requestedOffsets: [0, 3] },
    { declared: '2', requestedOffsets: [0] },
    { declared: '0', requestedOffsets: [0] },
    { declared: '-1', requestedOffsets: [0] },
  ])('keeps nothing when the peer declares $declared rows for a 3-row snapshot', async ({ declared, requestedOffsets }) => {
    const served = await syncPagedSnapshot({ toPages: (snapshot) => [snapshot], declaredCount: declared });

    expect(served.requestedOffsets).toEqual(requestedOffsets);
    await expectSnapshotRejected(served);
  });

  /** Sync one 3-row share whose snapshot arrives through the agent's real page loop. */
  async function syncPagedSnapshot(options: {
    toPages: (snapshot: Quad[]) => Quad[][];
    declaredCount?: string;
  }) {
    const sourceDataDir = await tempDataDir();
    const targetDataDir = await tempDataDir();
    const source = await createAgent(sourceDataDir, 'SnapshotPagesA');
    const target = await createAgent(targetDataDir, 'SnapshotPagesB');
    const sourceSnapshots = new FileWorkspacePublicSnapshotStore(join(sourceDataDir, 'swm-public-snapshots'), undefined, TEST_SNAPSHOT_STORAGE);
    const targetSnapshots = new FileWorkspacePublicSnapshotStore(join(targetDataDir, 'swm-public-snapshots'), undefined, TEST_SNAPSHOT_STORAGE);
    const { shareOperationId } = await source.publisher.writeToWorkspace(CONTEXT_GRAPH, ['a', 'b', 'c'].map((name) => (
      { subject: ENTITY, predicate: 'http://schema.org/name', object: `"${name}"`, graph: '' }
    )), { publisherPeerId: 'peer-a' });
    const ref = await getSnapshotRef(source, shareOperationId);
    const pages = options.toPages((await sourceSnapshots.getSnapshot(ref))!);

    installSharedMemorySyncMock(target, source, sourceSnapshots, { declaredCount: options.declaredCount });
    const requestedOffsets = serveSnapshotPages(target, pages);
    const summary = await target.syncSharedMemoryFromPeerDetailed(REMOTE_PEER, [CONTEXT_GRAPH]);
    return { target, targetSnapshots, ref, shareOperationId, requestedOffsets, summary };
  }

  async function expectSnapshotRejected(served: Awaited<ReturnType<typeof syncPagedSnapshot>>): Promise<void> {
    expect(served.summary).toMatchObject({ failedPeers: 0, failedPhases: 1, timedOutPhases: 0, insertedMetaTriples: 0 });
    expect(await served.targetSnapshots.getSnapshot(served.ref)).toBeNull();
    await expect(getSnapshotRef(served.target, served.shareOperationId)).rejects.toThrow('Missing snapshot ref');
  }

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
  options: { omitSnapshots?: boolean; declaredCount?: string } = {},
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
      const { declaredCount } = options;
      if (declaredCount !== undefined) {
        quads = quads.map((quad) => (quad.predicate === 'http://dkg.io/ontology/publicQuadsCount'
          ? { ...quad, object: quad.object.replace(/^"[^"]*"/, `"${declaredCount}"`) }
          : quad));
      }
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

/**
 * Run the snapshot phase through the agent's own page loop, answering each
 * request with the next page and then with the empty end-of-stream response.
 * Returns the row offsets the requester asked for.
 */
function serveSnapshotPages(target: DKGAgent, pages: readonly Quad[][]): number[] {
  const requestedOffsets: number[] = [];
  const agent = target as any;
  const servePhase = agent.fetchSyncPages;
  agent.fetchSyncPages = (...args: unknown[]) => (
    args[4] === 'snapshot' ? (DKGAgent.prototype.fetchSyncPages as any).apply(target, args) : servePhase(...args)
  );
  agent.buildSyncRequest = async (_contextGraphId: string, offset: number) => new TextEncoder().encode(String(offset));
  agent.messenger = {
    sendToPeer: async (_peerId: string, _protocolId: string, request: Uint8Array) => {
      const page = pages[requestedOffsets.length];
      requestedOffsets.push(Number(new TextDecoder().decode(request)));
      return new TextEncoder().encode(page ? serializeWorkspacePublicSnapshotQuads(page) : '');
    },
  };
  return requestedOffsets;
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
