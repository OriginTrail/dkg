import { TEST_SNAPSHOT_STORAGE } from '../../../scripts/testing/snapshot-storage.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOperationContext, DKGEvent, contextGraphWorkspaceGraphUri, contextGraphWorkspaceMetaGraphUri, type OperationContext } from '@origintrail-official/dkg-core';
import { FileWorkspacePublicSnapshotStore, serializeWorkspacePublicSnapshotQuads, TripleStoreAsyncLiftPublisher } from '@origintrail-official/dkg-publisher';
import { withLegacyRawLiftTestSeeder } from '../../publisher/test/_helpers/legacy-raw-lift.js';
import type { Quad } from '@origintrail-official/dkg-storage';
import type {
  SyncPageFetchOptions,
  SyncPageResult,
} from '../src/sync/requester/page-fetch.js';
import { emptySwmRecoveryResult } from '../src/sync/shared-memory-completion.js';
import { emptySharedMemorySyncResult } from '../src/sync/shared-memory-diagnostics.js';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { readPeerPromotions } from '../src/rfc64/catalog-promotion-activity.js';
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

  it('refreshes the explicit recovery graph once on metadata changes and never as a local write', async () => {
    const node = await createAgent(await tempDataDir(), 'RecoveryEvents');
    const events: unknown[] = [];
    const writes: unknown[] = [];
    node.eventBus.on(DKGEvent.MEMORY_GRAPH_REFRESH, data => { events.push(data); });
    node.eventBus.on(DKGEvent.MEMORY_GRAPH_CHANGED, data => { writes.push(data); });
    const agent = node as unknown as { createSwmTargetExecutorSessionV1: () => { recoverPrivateTarget: () => Promise<unknown> } };
    let insertedMetaQuads = 1;
    agent.createSwmTargetExecutorSessionV1 = () => ({
      recoverPrivateTarget: async () => ({ ...emptySwmRecoveryResult(), insertedMetaQuads }),
    });
    await node.recoverContextGraphSwmFromPeer(REMOTE_PEER, CONTEXT_GRAPH);
    insertedMetaQuads = 0;
    await node.recoverContextGraphSwmFromPeer(REMOTE_PEER, CONTEXT_GRAPH);
    expect(events).toEqual([expect.objectContaining({ contextGraphId: CONTEXT_GRAPH, layers: ['swm'], source: 'sync' })]);
    expect(writes).toEqual([]);
  });

  it('announces a metadata-only pull once for the affected graph and ignores empty pulls', async () => {
    const node = await createAgent(await tempDataDir(), 'SnapshotEvents');
    const events: unknown[] = [];
    node.eventBus.on(DKGEvent.MEMORY_GRAPH_REFRESH, data => { events.push(data); });
    const agent = node as unknown as {
      canUseSharedMemoryForContextGraph: () => Promise<boolean>;
      createSwmTargetExecutorSessionV1: () => { syncPublicTarget: () => Promise<unknown> };
    };
    agent.canUseSharedMemoryForContextGraph = async () => true;
    let insertedMetaTriples = 2;
    agent.createSwmTargetExecutorSessionV1 = () => ({
      syncPublicTarget: async () => ({
        ...emptySharedMemorySyncResult(), insertedMetaTriples, insertedTriples: insertedMetaTriples,
      }),
    });
    await node.syncSharedMemoryFromPeer(REMOTE_PEER, [CONTEXT_GRAPH]);
    expect(events).toEqual([expect.objectContaining({
      contextGraphId: CONTEXT_GRAPH, layers: ['swm'], operation: 'shared_memory_sync', source: 'sync',
    })]);
    insertedMetaTriples = 0;
    await node.syncSharedMemoryFromPeer(REMOTE_PEER, [CONTEXT_GRAPH]);
    expect(events).toHaveLength(1);
    const writes: unknown[] = [];
    node.eventBus.on(DKGEvent.MEMORY_GRAPH_CHANGED, event => { writes.push(event); });
    const address = '0x' + '1'.repeat(40);
    const kaUal = `did:dkg:otp:20430/${address}/1`;
    const graph = contextGraphWorkspaceMetaGraphUri(CONTEXT_GRAPH);
    const op = 'urn:remote:retire';
    const dkg = 'http://dkg.io/ontology/';
    const row = (predicate: string, object: string, subject = op) => ({ subject, graph, predicate, object });
    await node.store.insert([
      row('http://www.w3.org/1999/02/22-rdf-syntax-ns#type', dkg + 'WorkspaceOperation'),
      row('http://www.w3.org/ns/prov#wasAttributedTo', 'urn:remote:author'),
      row(dkg + 'shareOperationId', '"retire"', kaUal + '#dkg-swm-head'),
      row(dkg + 'shareOperationId', '"retire"'), row(dkg + 'kaUal', kaUal),
      row(dkg + 'publisherPeerId', JSON.stringify(REMOTE_PEER)),
      row(dkg + 'publishedAt', '"2026-01-01T00:00:00Z"'),
    ]);
    const feed = () => readFeed(node);
    expect((await feed()).map(event => event.eventUri)).toEqual([op]);
    let refreshed: ReturnType<typeof feed> | undefined;
    node.eventBus.on(DKGEvent.MEMORY_GRAPH_REFRESH, event => {
      if (event.operation === 'finalized_twin_retired') refreshed = feed();
    });
    agent.createSwmTargetExecutorSessionV1 = () => ({
      syncPublicTarget: async () => {
        await node.retireFinalizedSwmTwinCandidate({
          contextGraphId: CONTEXT_GRAPH, agentAddress: address, kaNumber: 1n,
          kaUal, swmGraph: contextGraphWorkspaceGraphUri(CONTEXT_GRAPH),
        }, createOperationContext('sync'));
        return emptySharedMemorySyncResult();
      },
    });
    await node.syncSharedMemoryFromPeer(REMOTE_PEER, [CONTEXT_GRAPH]);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ contextGraphId: CONTEXT_GRAPH, layers: ['swm'], operation: 'finalized_twin_retired' });
    expect(await refreshed).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('announces a metadata-only delta after the feed can read it, once', async () => {
    const home = await tempDataDir();
    const source = await createAgent(home, 'MetaSource');
    const target = await createAgent(await tempDataDir(), 'MetaTarget');
    const snapshots = new FileWorkspacePublicSnapshotStore(join(home, 'swm-public-snapshots'), undefined, TEST_SNAPSHOT_STORAGE);
    await source.publisher.writeToWorkspace(CONTEXT_GRAPH, [
      { subject: ENTITY, predicate: 'http://schema.org/name', object: '"Existing"', graph: '' },
    ], { publisherPeerId: REMOTE_PEER });
    const graph = contextGraphWorkspaceGraphUri(CONTEXT_GRAPH);
    const data = await selectGraphQuads(source, graph);
    expect(data.length).toBeGreaterThan(0);
    await target.store.insert(data);
    expect(await readFeed(target)).toEqual([]);
    installSharedMemorySyncMock(target, source, snapshots, { metadataOnly: true });
    const reads: ReturnType<typeof readFeed>[] = [];
    const counts: unknown[] = [];
    const writes: unknown[] = [];
    target.eventBus.on(DKGEvent.MEMORY_GRAPH_CHANGED, event => { writes.push(event); });
    target.eventBus.on(DKGEvent.MEMORY_GRAPH_REFRESH, event => {
      if (event.operation !== 'shared_memory_sync') return;
      counts.push(event.counts);
      reads.push(readFeed(target));
    });
    expect(await target.syncSharedMemoryFromPeer(REMOTE_PEER, [CONTEXT_GRAPH])).toBeGreaterThan(0);
    expect(counts).toEqual([{ triples: 0 }]);
    expect(await reads[0]).toMatchObject([{ subjectUri: ENTITY, kind: 'promoted' }]);
    expect(await target.syncSharedMemoryFromPeer(REMOTE_PEER, [CONTEXT_GRAPH])).toBe(0);
    expect(reads).toHaveLength(1);
    expect(writes).toEqual([]);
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

function readFeed(node: DKGAgent) {
  const engine = new DKGQueryEngine(node.store);
  return readPeerPromotions({
    store: node.store, peerId: '12D3own',
    resolveContextGraphReadAuthority: async () => ({
      outcome: 'allowed', source: 'rfc64-public', reason: 'accepted-public-policy', grantScope: 'public', metadataBootstrap: 'eligible',
    }),
    resolveSharedMemoryReadAdmission: async () => ({ outcome: 'allowed' }),
    assertSharedMemoryQueryReadinessV1: () => {},
    query: (sparql, opts) => engine.query(sparql, opts as never),
  }, null, CONTEXT_GRAPH);
}

function installSharedMemorySyncMock(
  target: DKGAgent,
  source: DKGAgent,
  sourceSnapshots: FileWorkspacePublicSnapshotStore,
  options: { omitSnapshots?: boolean; metadataOnly?: boolean } = {},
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
    } else if (phase !== 'data' || !options.metadataOnly) {
      quads = await selectGraphQuads(source, graphUri || (
        phase === 'meta'
          ? contextGraphWorkspaceMetaGraphUri(contextGraphId)
          : contextGraphWorkspaceGraphUri(contextGraphId)
      ));
    }
    // Simulate a peer sending only the rows missing from this receiver.
    // The normal requester still verifies and writes the metadata.
    if (phase === 'meta' && options.metadataOnly) {
      const existing = await selectGraphQuads(target, graphUri || contextGraphWorkspaceMetaGraphUri(contextGraphId));
      const key = ({ subject, predicate, object }: Quad) => JSON.stringify([subject, predicate, object]);
      const held = new Set(existing.map(key));
      quads = quads.filter(row => !held.has(key(row)));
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
