import { describe, expect, it } from 'vitest';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  Logger,
  MemoryLayer,
  SPARQL_TERM_VALIDATION_ERROR_CODE,
  TypedEventBus,
  createGraphKnowledgeAssetScope,
  encodeWorkspacePublishRequest,
  knowledgeAssetLayerGraphUri,
  type WorkspacePublishRequestMsg,
} from '@origintrail-official/dkg-core';
import {
  GraphManager,
  LOCAL_TRUSTED_KA_CONTROLS_GRAPH,
  OxigraphStore,
  readExactGraphPaged,
  readSwmMaterializationWitness,
  writeSwmMaterializationWitness,
} from '@origintrail-official/dkg-storage';
import {
  computeFlatKCRootV10,
  readLocallyTrustedKnowledgeAssetControlEnvelope,
  readLocallyTrustedKnowledgeAssetControls,
  replaceLocallyTrustedKnowledgeAssetControlEnvelope,
  resolveKnowledgeAssetWorkspaceHead,
  storeKnowledgeAssetOperationPublicQuads,
  storageAckLedgerEntryQuads,
  workspacePublicQuadsDigest,
  OWNER_TIE_OFFER_OPERATION_PREFIX,
} from '../src/index.js';
import { readLocalControlEntry } from '../src/metadata.js';
import { workspaceOperationSubject } from '../src/workspace-metadata-subjects.js';
import { SharedMemoryHandler } from '../src/workspace-handler.js';

const CONTEXT_GRAPH = 'rootless-receiver';
const PEER_ID = '12D3KooWGraphScopedPeer';
const UAL = 'did:dkg:base:8453/0x70997970c51812dc3a010c7d01b50e0d17dc79c8/7';
const AGENT = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const DATA_GRAPH = `did:dkg:context-graph:${CONTEXT_GRAPH}`;

function nquad(subject: string, value: string): string {
  return `<${subject}> <urn:predicate:value> "${value}" <${DATA_GRAPH}> .`;
}

function v2Request(
  overrides: Partial<WorkspacePublishRequestMsg> = {},
): Uint8Array {
  const nquads = overrides.nquads ?? new TextEncoder().encode(nquad('urn:entity:1', 'one'));
  return encodeWorkspacePublishRequest({
    contextGraphId: CONTEXT_GRAPH,
    nquads,
    manifest: [],
    publisherPeerId: PEER_ID,
    shareOperationId: 'rootless-op-1',
    timestampMs: Date.now(),
    agentAddress: AGENT,
    kaNumber: '7',
    contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
    kaUal: UAL,
    assertionVersion: '1',
    publicTripleCount: 1,
    privateTripleCount: 0,
    ...overrides,
  });
}

async function graphCount(store: OxigraphStore, graph: string): Promise<number> {
  return store.countQuads(graph);
}

describe('SharedMemoryHandler graph-scoped KA receiver', () => {
  it('stores 1,000 subjects as one exact KA graph with constant-size metadata', async () => {
    const store = new OxigraphStore();
    const graphManager = new GraphManager(store);
    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    const lines = Array.from({ length: 1_000 }, (_, index) =>
      nquad(`urn:entity:${index}`, String(index))
    ).join('\n');

    const outcome = await handler.handle(v2Request({
      nquads: new TextEncoder().encode(lines),
      publicTripleCount: 1_000,
    }), PEER_ID);

    expect(outcome.applied).toBe(true);
    if (!outcome.applied) throw new Error(outcome.reason);
    expect(outcome.assetUal).toBe(UAL);
    expect(outcome.insertedTriples).toBe(1_000);

    const scope = createGraphKnowledgeAssetScope(UAL, 1);
    const swmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH,
      MemoryLayer.SharedWorkingMemory,
      scope,
    );
    expect(await graphCount(store, swmGraph)).toBe(1_000);
    expect(await graphCount(store, graphManager.sharedMemoryUri(CONTEXT_GRAPH))).toBe(0);

    const metaGraph = graphManager.sharedMemoryMetaUri(CONTEXT_GRAPH);
    const meta = await store.query(
      `CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${metaGraph}> { ?s ?p ?o } }`,
    );
    expect(meta.type).toBe('quads');
    if (meta.type !== 'quads') throw new Error('expected metadata quads');
    // Nobody signed the share: one of these rows says that nothing proves its author.
    expect(meta.quads).toHaveLength(20);
    expect(meta.quads.some((quad) => quad.predicate.endsWith('rootEntity'))).toBe(false);
    expect(meta.quads.some((quad) => quad.predicate.endsWith('workspaceOwner'))).toBe(false);
    expect(meta.quads.some(
      (quad) => quad.predicate.endsWith('accessPolicy') && quad.object === '"public"',
    )).toBe(true);
    // The current-head fence points at the immutable operation, so the digest
    // and private commitment are stored only once.
    expect(meta.quads.filter((quad) => quad.predicate.endsWith('publicQuadsDigest'))).toHaveLength(1);
  });

  it('drops the catch-up materialization witness when it replaces the graph (#2079)', async () => {
    // A gossip apply REPLACES this graph under the same `swmKaWriteLockKey` the
    // catch-up materializer uses. Catch-up's count gate cannot see a replace
    // (the count can be unchanged), so this path must drop the memo itself —
    // otherwise a TORN apply (graph replaced, head write throws) leaves
    // catch-up certifying the OLD digest against NEW content.
    //
    // Its own test rather than an assertion bolted onto another: the second
    // apply below adds metadata, which would break sibling assertions about
    // final meta state.
    const store = new OxigraphStore();
    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    expect((await handler.handle(v2Request(), PEER_ID)).applied).toBe(true);

    const swmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH,
      MemoryLayer.SharedWorkingMemory,
      createGraphKnowledgeAssetScope(UAL, 1),
    );
    await writeSwmMaterializationWitness(store, swmGraph, 'sha256:stale-witness');
    expect(await readSwmMaterializationWitness(store, swmGraph, 'sha256:stale-witness')).toBe(true);

    // A genuinely NEW version, not a replay: an identical request is fenced by
    // durable metadata and never reaches the replace, so it would prove nothing.
    // All versions of a graph-scoped KA share one assertion graph, so this
    // replaces exactly the graph the witness was seeded against.
    const replacement = await handler.handle(v2Request({
      nquads: new TextEncoder().encode(nquad('urn:entity:2', 'two')),
      shareOperationId: 'rootless-op-witness',
      assertionVersion: '2',
    }), PEER_ID);
    expect(replacement.applied).toBe(true);

    expect(await readSwmMaterializationWitness(store, swmGraph, 'sha256:stale-witness')).toBe(false);
  });

  it('stores canonical Markdown section entities received over SWM', async () => {
    const store = new OxigraphStore();
    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    const document = 'urn:document:construction-notes';
    const section = 'urn:dkg:ka-skolem:c14n0';
    const lines = [
      `<${document}> <http://dkg.io/ontology/hasSection> <${section}> <${DATA_GRAPH}> .`,
      `<${section}> <http://schema.org/name> "Safety" <${DATA_GRAPH}> .`,
    ].join('\n');

    const outcome = await handler.handle(v2Request({
      nquads: new TextEncoder().encode(lines),
      publicTripleCount: 2,
      shareOperationId: 'rootless-markdown-op',
    }), PEER_ID);

    expect(outcome.applied).toBe(true);
    if (!outcome.applied) throw new Error(outcome.reason);
    const swmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH,
      MemoryLayer.SharedWorkingMemory,
      createGraphKnowledgeAssetScope(UAL, 1),
    );
    const rows = await store.query(
      `SELECT ?section ?name WHERE { GRAPH <${swmGraph}> {
        <${document}> <http://dkg.io/ontology/hasSection> ?section .
        ?section <http://schema.org/name> ?name .
      } }`,
    );
    expect(rows).toMatchObject({
      type: 'bindings',
      bindings: [{ section, name: '"Safety"' }],
    });
  });

  it.each([
    ['head points at the signed copy', 'rootless-op-1'],
    ['head preserves the queued share', 'storage-ack-signed-copy'],
  ])('defers a newer share while %s and the copy is not yet in VM', async (_case, signedOperationId) => {
    const store = new OxigraphStore();
    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    expect((await handler.handle(v2Request(), PEER_ID)).applied).toBe(true);
    // A local self-ACK keeps the queued head but records a different signed
    // copy in the ledger; both shapes must retain the copy until promotion.
    await store.insert(storageAckLedgerEntryQuads({
      operationSubject: workspaceOperationSubject(CONTEXT_GRAPH, signedOperationId),
      namespace: CONTEXT_GRAPH,
      metaGraph: new GraphManager(store).sharedMemoryMetaUri(CONTEXT_GRAPH),
      contextGraphId: '42',
      kaUal: UAL,
      assertionVersion: 1,
      operation: 'publish',
      signedAt: new Date(),
    }));
    const next = v2Request({
      nquads: new TextEncoder().encode(nquad('urn:entity:2', 'two')),
      shareOperationId: 'rootless-op-2',
      assertionVersion: '2',
    });

    const deferred = await handler.handle(next, PEER_ID);

    expect(deferred.applied).toBe(false);
    if (deferred.applied) throw new Error('unreachable');
    expect(deferred.retryable).toBe(true);
    expect(deferred.reason).toContain('OWED_STORAGE_ACK_COPY');

    // Once v1 is in VM the share applies.
    await store.insert([
      { subject: UAL, predicate: 'http://dkg.io/ontology/status', object: '"confirmed"', graph: `${DATA_GRAPH}/_meta` },
      {
        subject: UAL,
        predicate: 'http://dkg.io/ontology/assertionVersion',
        object: '"1"^^<http://www.w3.org/2001/XMLSchema#integer>',
        graph: `${DATA_GRAPH}/_meta`,
      },
    ]);
    expect((await handler.handle(next, PEER_ID)).applied).toBe(true);
  });

  it('takes a newer share once a later version than the signed copy is published', async () => {
    const store = new OxigraphStore();
    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    expect((await handler.handle(v2Request(), PEER_ID)).applied).toBe(true);
    await store.insert([
      ...storageAckLedgerEntryQuads({
        operationSubject: workspaceOperationSubject(CONTEXT_GRAPH, 'rootless-op-1'),
        namespace: CONTEXT_GRAPH,
        metaGraph: new GraphManager(store).sharedMemoryMetaUri(CONTEXT_GRAPH),
        contextGraphId: '42',
        kaUal: UAL,
        assertionVersion: 1,
        operation: 'publish',
        signedAt: new Date(),
      }),
      { subject: UAL, predicate: 'http://dkg.io/ontology/status', object: '"confirmed"', graph: `${DATA_GRAPH}/_meta` },
      { subject: UAL, predicate: 'http://dkg.io/ontology/assertionVersion', object: '"2"^^<http://www.w3.org/2001/XMLSchema#integer>', graph: `${DATA_GRAPH}/_meta` },
    ]);

    expect(await handler.handle(v2Request({
      nquads: new TextEncoder().encode(nquad('urn:entity:3', 'three')),
      shareOperationId: 'rootless-op-3',
      assertionVersion: '3',
    }), PEER_ID)).toMatchObject({ applied: true });
  });

  it('replaces the whole KA graph without leaving prior subjects behind', async () => {
    const store = new OxigraphStore();
    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    expect((await handler.handle(v2Request(), PEER_ID)).applied).toBe(true);

    const replacement = v2Request({
      nquads: new TextEncoder().encode(nquad('urn:entity:2', 'two')),
      shareOperationId: 'rootless-op-2',
      assertionVersion: '2',
    });
    expect((await handler.handle(replacement, PEER_ID)).applied).toBe(true);

    const scope = createGraphKnowledgeAssetScope(UAL, 2);
    const swmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH,
      MemoryLayer.SharedWorkingMemory,
      scope,
    );
    const rows = await store.query(
      `SELECT ?s ?o WHERE { GRAPH <${swmGraph}> { ?s <urn:predicate:value> ?o } }`,
    );
    expect(rows.type).toBe('bindings');
    if (rows.type !== 'bindings') throw new Error('expected bindings');
    expect(rows.bindings).toEqual([{ s: 'urn:entity:2', o: '"two"' }]);

    // A new handler instance proves that replay/version fencing comes from
    // durable metadata rather than the prior process's in-memory state.
    const restartedHandler = new SharedMemoryHandler(store, new TypedEventBus());
    const replay = await restartedHandler.handle(replacement, PEER_ID);
    expect(replay.applied).toBe(true);

    const stale = await restartedHandler.handle(v2Request({
      nquads: new TextEncoder().encode(nquad('urn:entity:stale', 'stale')),
      shareOperationId: 'rootless-op-stale',
      assertionVersion: '1',
    }), PEER_ID);
    expect(stale.applied).toBe(false);
    if (stale.applied) throw new Error('unreachable');
    expect(stale.retryable).toBe(false);
    expect(stale.reason).toContain('STALE_KA_ASSERTION_VERSION');

    const conflict = await restartedHandler.handle(v2Request({
      nquads: new TextEncoder().encode(nquad('urn:entity:conflict', 'conflict')),
      shareOperationId: 'rootless-op-conflict',
      assertionVersion: '2',
    }), PEER_ID);
    expect(conflict.applied).toBe(false);
    if (conflict.applied) throw new Error('unreachable');
    expect(conflict.retryable).toBe(false);
    expect(conflict.reason).toContain('CONFLICTING_KA_ASSERTION_VERSION');

    const stillCurrent = await store.query(
      `SELECT ?s ?o WHERE { GRAPH <${swmGraph}> { ?s <urn:predicate:value> ?o } }`,
    );
    expect(stillCurrent.type).toBe('bindings');
    if (stillCurrent.type !== 'bindings') throw new Error('expected bindings');
    expect(stillCurrent.bindings).toEqual([{ s: 'urn:entity:2', o: '"two"' }]);
  });

  it('does not store a share that arrives after a later version was published', async () => {
    const store = new OxigraphStore();
    const metaGraph = `${DATA_GRAPH}/_meta`;
    await store.insert([
      { subject: UAL, predicate: 'http://dkg.io/ontology/status', object: '"confirmed"', graph: metaGraph },
      { subject: UAL, predicate: 'http://dkg.io/ontology/assertionVersion', object: '"3"^^<http://www.w3.org/2001/XMLSchema#integer>', graph: metaGraph },
    ]);
    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    const shareOf = (version: number) => handler.handle(v2Request({
      nquads: new TextEncoder().encode(nquad('urn:entity:1', `version ${version}`)),
      shareOperationId: `share-of-version-${version}`,
      assertionVersion: String(version),
    }), PEER_ID);
    const swmGraph = knowledgeAssetLayerGraphUri(CONTEXT_GRAPH, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(UAL, 2));
    const shared = async () => {
      const rows = await store.query(`SELECT ?o WHERE { GRAPH <${swmGraph}> { ?s <urn:predicate:value> ?o } }`);
      if (rows.type !== 'bindings') throw new Error('expected bindings');
      return rows.bindings.map((row) => row['o']);
    };

    // The sender must not keep it for another try.
    expect(await shareOf(2)).toMatchObject({ applied: false, retryable: false, reason: expect.stringContaining('STALE_KA_ASSERTION_VERSION: incoming=2') });
    expect(await shared()).toEqual([]);

    expect((await shareOf(3)).applied, 'the published version itself').toBe(true);
    expect((await shareOf(4)).applied, 'the next version').toBe(true);
    expect(await shared()).toEqual(['"version 4"']);
  });

  it('persists the access envelope and rejects same-version policy drift after restart', async () => {
    const store = new OxigraphStore();
    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    const request = v2Request({
      accessPolicy: 'allowList',
      allowedPeers: [' peer-b ', 'peer-a', 'peer-b'],
    });
    expect((await handler.handle(request, PEER_ID)).applied).toBe(true);

    const metaGraph = new GraphManager(store).sharedMemoryMetaUri(CONTEXT_GRAPH);
    const envelope = await store.query(
      `SELECT ?policy ?peer WHERE { GRAPH <${metaGraph}> {
        ?operation <http://dkg.io/ontology/shareOperationId> "rootless-op-1" ;
          <http://dkg.io/ontology/accessPolicy> ?policy .
        OPTIONAL { ?operation <http://dkg.io/ontology/allowedPeer> ?peer }
      } } ORDER BY ?peer`,
    );
    expect(envelope.type).toBe('bindings');
    if (envelope.type !== 'bindings') throw new Error('expected access-envelope bindings');
    expect(envelope.bindings).toEqual([
      { policy: '"allowList"', peer: '"peer-a"' },
      { policy: '"allowList"', peer: '"peer-b"' },
    ]);

    const merkleRoot = computeFlatKCRootV10([{
      subject: 'urn:entity:1',
      predicate: 'urn:predicate:value',
      object: '"one"',
      graph: '',
    }], []);
    const visibleMetaGraph = `did:dkg:context-graph:${CONTEXT_GRAPH}/_meta`;
    const trustedControlAnchor = [{
      subject: UAL,
      predicate: 'http://dkg.io/ontology/assertionVersion',
      object: '"1"^^<http://www.w3.org/2001/XMLSchema#integer>',
      graph: visibleMetaGraph,
    }, {
      subject: UAL,
      predicate: 'http://dkg.io/ontology/merkleRoot',
      object: `"${Buffer.from(merkleRoot).toString('hex')}"`,
      graph: visibleMetaGraph,
    }];
    const trustedControlEntry = `${UAL}/_local_controls/1/${Buffer.from(merkleRoot).toString('hex')}`;
    expect(await store.countQuads(LOCAL_TRUSTED_KA_CONTROLS_GRAPH)).toBe(7);
    await expect(store.query(`ASK { GRAPH <${LOCAL_TRUSTED_KA_CONTROLS_GRAPH}> {
      <${trustedControlEntry}>
        <http://dkg.io/ontology/kaUal> <${UAL}> ;
        <http://dkg.io/ontology/assertionVersion> "1"^^<http://www.w3.org/2001/XMLSchema#integer> ;
        <http://dkg.io/ontology/merkleRoot> "${Buffer.from(merkleRoot).toString('hex')}" ;
        <http://dkg.io/ontology/accessPolicy> "allowList" ;
        <http://dkg.io/ontology/publisherPeerId> "${PEER_ID}" ;
        <http://dkg.io/ontology/allowedPeer> "peer-a", "peer-b" .
    } }`)).resolves.toEqual({ type: 'boolean', value: true });
    const trustedControls = await readLocallyTrustedKnowledgeAssetControls(
      store,
      visibleMetaGraph,
      UAL,
      trustedControlAnchor,
    );
    expect(trustedControls).toEqual(expect.arrayContaining([
      expect.objectContaining({
        predicate: 'http://dkg.io/ontology/accessPolicy',
        object: '"allowList"',
      }),
      expect.objectContaining({
        predicate: 'http://dkg.io/ontology/publisherPeerId',
        object: `"${PEER_ID}"`,
      }),
      expect.objectContaining({
        predicate: 'http://dkg.io/ontology/allowedPeer',
        object: '"peer-a"',
      }),
    ]));
    await expect(readLocallyTrustedKnowledgeAssetControlEnvelope(
      store,
      visibleMetaGraph,
      UAL,
      trustedControlAnchor,
    )).resolves.toEqual({
      accessPolicy: 'allowList',
      allowedPeers: ['peer-a', 'peer-b'],
      publisherPeerId: PEER_ID,
    });

    // Preserve the durable SWM graph/head but remove only the local sidecar to
    // simulate a crash between the two commits. The exact replay below must
    // recreate the missing controls rather than succeeding on stale evidence.
    await store.deleteByPattern({ graph: LOCAL_TRUSTED_KA_CONTROLS_GRAPH });
    expect(await readLocallyTrustedKnowledgeAssetControls(
      store,
      visibleMetaGraph,
      UAL,
      trustedControlAnchor,
    )).toEqual([]);

    const restarted = new SharedMemoryHandler(store, new TypedEventBus());
    expect((await restarted.handle(v2Request({
      accessPolicy: 'allowList',
      allowedPeers: ['peer-a', 'peer-b'],
    }), PEER_ID)).applied).toBe(true);
    expect(await readLocallyTrustedKnowledgeAssetControls(
      store,
      visibleMetaGraph,
      UAL,
      trustedControlAnchor,
    )).toEqual(expect.arrayContaining([
      expect.objectContaining({
        predicate: 'http://dkg.io/ontology/accessPolicy',
        object: '"allowList"',
      }),
      expect.objectContaining({
        predicate: 'http://dkg.io/ontology/publisherPeerId',
        object: `"${PEER_ID}"`,
      }),
      expect.objectContaining({
        predicate: 'http://dkg.io/ontology/allowedPeer',
        object: '"peer-a"',
      }),
      expect.objectContaining({
        predicate: 'http://dkg.io/ontology/allowedPeer',
        object: '"peer-b"',
      }),
    ]));

    const drift = await restarted.handle(v2Request({
      accessPolicy: 'ownerOnly',
      allowedPeers: [],
    }), PEER_ID);
    expect(drift).toMatchObject({ applied: false, retryable: false });
    if (drift.applied) throw new Error('expected policy-drift rejection');
    expect(drift.reason).toContain('CONFLICTING_KA_ASSERTION_VERSION');
  });

  it('leaves the access settings alone that this node recorded for its own version with the same content', async () => {
    const store = new OxigraphStore();
    const merkleRoot = computeFlatKCRootV10([{
      subject: 'urn:entity:1', predicate: 'urn:predicate:value', object: '"one"', graph: '',
    }], []);
    const own = { accessPolicy: 'allowList' as const, allowedPeers: ['peer-a'], publisherPeerId: 'own-peer' };
    await replaceLocallyTrustedKnowledgeAssetControlEnvelope(store, UAL, { assertionVersion: '1', merkleRoot }, own);
    const root = Buffer.from(merkleRoot).toString('hex');

    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    const shared = v2Request({ accessPolicy: 'allowList', allowedPeers: ['peer-b'] });
    expect((await handler.handle(shared, PEER_ID)).applied).toBe(true);
    expect(await readLocalControlEntry(store, UAL, '1', root)).toEqual(own);

    // Also when the same share comes again.
    expect((await handler.handle(shared, PEER_ID)).applied).toBe(true);
    expect(await readLocalControlEntry(store, UAL, '1', root)).toEqual(own);
  });

  it('acknowledges an older equivalent alias without churning SWM state and refreshes controls', async () => {
    const store = new OxigraphStore();
    const graphManager = new GraphManager(store);
    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    const original = v2Request({ timestampMs: Date.parse('2026-09-10T00:00:00.000Z') });
    expect((await handler.handle(original, PEER_ID)).applied).toBe(true);

    const selectedAlias = 'rootless-storage-ack-alias';
    await storeKnowledgeAssetOperationPublicQuads({
      store,
      graphManager,
      contextGraphId: CONTEXT_GRAPH,
      shareOperationId: selectedAlias,
      kaUal: UAL,
      assertionVersion: 1,
      quads: [{
        subject: 'urn:entity:1',
        predicate: 'urn:predicate:value',
        object: '"one"',
        graph: '',
      }],
      privateTripleCount: 0,
      publisherPeerId: PEER_ID,
      accessPolicy: 'public',
      timestamp: new Date('2026-09-10T00:00:01.000Z'),
    });
    const metaGraph = graphManager.sharedMemoryMetaUri(CONTEXT_GRAPH);
    await store.insert([{
      subject: `${UAL}#dkg-swm-head`,
      predicate: 'http://dkg.io/ontology/shareOperationId',
      object: JSON.stringify(selectedAlias),
      graph: metaGraph,
    }]);
    await expect(resolveKnowledgeAssetWorkspaceHead({
      store,
      graphManager,
      contextGraphId: CONTEXT_GRAPH,
      kaUal: UAL,
    })).resolves.toMatchObject({
      shareOperationId: selectedAlias,
      shareOperationIds: ['rootless-op-1', selectedAlias],
    });

    const swmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH,
      MemoryLayer.SharedWorkingMemory,
      createGraphKnowledgeAssetScope(UAL, 1),
    );
    const snapshot = async (graph: string): Promise<string[]> => {
      const result = await store.query(
        `CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${graph}> { ?s ?p ?o } }`,
      );
      if (result.type !== 'quads') throw new Error(`expected quads for ${graph}`);
      return result.quads.map(({ subject, predicate, object }) => (
        `${subject}\u0000${predicate}\u0000${object}`
      )).sort();
    };
    const swmBefore = await snapshot(swmGraph);
    const metadataBefore = await snapshot(metaGraph);
    await store.deleteByPattern({ graph: LOCAL_TRUSTED_KA_CONTROLS_GRAPH });

    const replay = await new SharedMemoryHandler(
      store,
      new TypedEventBus(),
    ).handle(original, PEER_ID);
    expect(replay.applied).toBe(true);
    expect(await snapshot(swmGraph)).toEqual(swmBefore);
    expect(await snapshot(metaGraph)).toEqual(metadataBefore);
    expect(await store.countQuads(LOCAL_TRUSTED_KA_CONTROLS_GRAPH)).toBeGreaterThan(0);
  });

  it('keeps one KA-level transport owner across assertion versions', async () => {
    const store = new OxigraphStore();
    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    expect((await handler.handle(v2Request(), PEER_ID)).applied).toBe(true);

    const attackerPeer = '12D3KooWGraphScopedAttacker';
    const rejected = await handler.handle(v2Request({
      nquads: new TextEncoder().encode(nquad('urn:attacker:replacement', 'bad')),
      publisherPeerId: attackerPeer,
      shareOperationId: 'rootless-attacker-op',
      assertionVersion: '2',
    }), attackerPeer);
    expect(rejected).toMatchObject({ applied: false, retryable: false });
    if (rejected.applied) throw new Error('expected ownership rejection');
    expect(rejected.reason).toContain('KA_PUBLISHER_MISMATCH');

    const scope = createGraphKnowledgeAssetScope(UAL, 1);
    const swmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH,
      MemoryLayer.SharedWorkingMemory,
      scope,
    );
    const rows = await store.query(
      `SELECT ?s WHERE { GRAPH <${swmGraph}> { ?s <urn:predicate:value> ?o } }`,
    );
    expect(rows.type).toBe('bindings');
    if (rows.type !== 'bindings') throw new Error('expected bindings');
    expect(rows.bindings).toEqual([{ s: 'urn:entity:1' }]);
  });

  it('keeps the prior complete graph when the atomic swap fails, then recovers on retry', async () => {
    const store = new OxigraphStore();
    const initialHandler = new SharedMemoryHandler(store, new TypedEventBus());
    expect((await initialHandler.handle(v2Request(), PEER_ID)).applied).toBe(true);

    const replacement = v2Request({
      nquads: new TextEncoder().encode(nquad('urn:entity:2', 'two')),
      shareOperationId: 'rootless-op-atomic-retry',
      assertionVersion: '2',
    });
    const originalReplaceGraph = store.replaceGraph.bind(store);
    store.replaceGraph = async (): Promise<void> => {
      throw new Error('simulated atomic swap failure');
    };
    const failingHandler = new SharedMemoryHandler(store, new TypedEventBus());
    const failed = await failingHandler.handle(replacement, PEER_ID);
    expect(failed.applied).toBe(false);
    if (failed.applied) throw new Error('unreachable');
    expect(failed.retryable).toBe(true);
    expect(failed.reason).toContain('simulated atomic swap failure');

    const scope = createGraphKnowledgeAssetScope(UAL, 1);
    const swmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH,
      MemoryLayer.SharedWorkingMemory,
      scope,
    );
    const beforeRetry = await store.query(
      `SELECT ?s ?o WHERE { GRAPH <${swmGraph}> { ?s <urn:predicate:value> ?o } }`,
    );
    expect(beforeRetry.type).toBe('bindings');
    if (beforeRetry.type !== 'bindings') throw new Error('expected bindings');
    expect(beforeRetry.bindings).toEqual([{ s: 'urn:entity:1', o: '"one"' }]);

    store.replaceGraph = originalReplaceGraph;
    const recovered = await new SharedMemoryHandler(
      store,
      new TypedEventBus(),
    ).handle(replacement, PEER_ID);
    expect(recovered.applied).toBe(true);
    const afterRetry = await store.query(
      `SELECT ?s ?o WHERE { GRAPH <${swmGraph}> { ?s <urn:predicate:value> ?o } }`,
    );
    expect(afterRetry.type).toBe('bindings');
    if (afterRetry.type !== 'bindings') throw new Error('expected bindings');
    expect(afterRetry.bindings).toEqual([{ s: 'urn:entity:2', o: '"two"' }]);
  });

  it.each([
    ['a language tag with a character a tag may not hold', '"refused value"@en_GB'],
    ['a relative object IRI', '<relative-object>'],
    ['a literal with a relative datatype', '"42"^^<integer>'],
  ])('permanently rejects %s and writes nothing to SWM', async (_label, object) => {
    const store = new OxigraphStore();
    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    const outcome = await handler.handle(v2Request({
      nquads: new TextEncoder().encode(`<urn:entity:1> <urn:predicate:value> ${object} <${DATA_GRAPH}> .`),
      shareOperationId: 'rootless-op-malformed-term',
    }), PEER_ID);
    expect(outcome).toMatchObject({ applied: false, retryable: false });
    const swmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH,
      MemoryLayer.SharedWorkingMemory,
      createGraphKnowledgeAssetScope(UAL, 1),
    );
    expect(await graphCount(store, swmGraph)).toBe(0);
    expect(await resolveKnowledgeAssetWorkspaceHead({
      store,
      graphManager: new GraphManager(store),
      contextGraphId: CONTEXT_GRAPH,
      kaUal: UAL,
    })).toBeUndefined();
  });

  it.each([
    ['a subject in a reserved namespace', `<urn:dkg:file:shared> <urn:predicate:value> "v" <${DATA_GRAPH}> .`],
    ['a trust-level row', `<urn:entity:1> <http://dkg.io/ontology/trustLevel> "3" <${DATA_GRAPH}> .`],
  ])('permanently rejects %s and writes nothing to SWM', async (_label, line) => {
    const store = new OxigraphStore();
    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    const outcome = await handler.handle(v2Request({
      nquads: new TextEncoder().encode(line),
      shareOperationId: 'rootless-op-protocol-metadata',
    }), PEER_ID);
    expect(outcome).toMatchObject({ applied: false, retryable: false });
    const swmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH,
      MemoryLayer.SharedWorkingMemory,
      createGraphKnowledgeAssetScope(UAL, 1),
    );
    expect(await graphCount(store, swmGraph)).toBe(0);
  });

  it('permanently rejects a write the store refuses for a malformed term, unlike a store failure', async () => {
    const store = new OxigraphStore();
    const refusedTerm = async (): Promise<never> => {
      // As the store worker passes a refused term back: name, message and code.
      throw Object.assign(new Error('oxigraph.replaceGraph: invalid literal in SPARQL object position'), {
        name: 'SparqlTermValidationError',
        code: SPARQL_TERM_VALIDATION_ERROR_CODE,
      });
    };
    store.replaceGraph = refusedTerm;
    store.replaceGraphAndSubject = refusedTerm;
    store.insert = refusedTerm;
    const outcome = await new SharedMemoryHandler(store, new TypedEventBus()).handle(v2Request(), PEER_ID);
    expect(outcome).toMatchObject({ applied: false, retryable: false });
    if (outcome.applied) throw new Error('unreachable');
    expect(outcome.reason).toContain('invalid literal');
  });

  it('accepts a fully private KA with an empty public graph', async () => {
    const store = new OxigraphStore();
    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    const privateRoot = Uint8Array.from({ length: 32 }, (_, index) => index);
    const outcome = await handler.handle(v2Request({
      nquads: new Uint8Array(),
      publicTripleCount: 0,
      privateMerkleRoot: privateRoot,
      privateTripleCount: 12,
      shareOperationId: 'rootless-private-only',
    }), PEER_ID);

    expect(outcome.applied).toBe(true);
    const metaGraph = new GraphManager(store).sharedMemoryMetaUri(CONTEXT_GRAPH);
    const privateRows = await store.query(
      `SELECT ?root ?count WHERE { GRAPH <${metaGraph}> {
        ?op <http://dkg.io/ontology/privateMerkleRoot> ?root ;
          <http://dkg.io/ontology/privateTripleCount> ?count .
      } }`,
    );
    expect(privateRows.type).toBe('bindings');
    if (privateRows.type !== 'bindings') throw new Error('expected bindings');
    expect(privateRows.bindings).toEqual([{
      root: `"0x${Buffer.from(privateRoot).toString('hex')}"`,
      count: '"12"^^<http://www.w3.org/2001/XMLSchema#integer>',
    }]);
  });

  it('permanently rejects legacy and mixed root-manifest writes', async () => {
    const store = new OxigraphStore();
    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    const legacy = encodeWorkspacePublishRequest({
      contextGraphId: CONTEXT_GRAPH,
      nquads: new TextEncoder().encode(nquad('urn:legacy:1', 'legacy')),
      manifest: [{ rootEntity: 'urn:legacy:1', privateTripleCount: 0 }],
      publisherPeerId: PEER_ID,
      shareOperationId: 'legacy-op',
      timestampMs: Date.now(),
    });
    const legacyOutcome = await handler.handle(legacy, PEER_ID);
    expect(legacyOutcome.applied).toBe(false);
    if (legacyOutcome.applied) throw new Error('unreachable');
    expect(legacyOutcome.retryable).toBe(false);
    expect(legacyOutcome.reason).toContain('LEGACY_KA_READ_ONLY');

    const mixedOutcome = await handler.handle(v2Request({
      manifest: [{ rootEntity: 'urn:legacy:1', privateTripleCount: 0 }],
      shareOperationId: 'mixed-op',
    }), PEER_ID);
    expect(mixedOutcome.applied).toBe(false);
    if (mixedOutcome.applied) throw new Error('unreachable');
    expect(mixedOutcome.retryable).toBe(false);
    expect(mixedOutcome.reason).toContain('MIXED_KA_CONTENT_SCOPE');
  });

  it('refuses an owner tie offer like any request without a content scope, but warns only of one that carries content', async () => {
    const handler = new SharedMemoryHandler(new OxigraphStore(), new TypedEventBus());
    const offer: WorkspacePublishRequestMsg = {
      contextGraphId: CONTEXT_GRAPH,
      nquads: new Uint8Array(),
      manifest: [],
      publisherPeerId: PEER_ID,
      shareOperationId: `${OWNER_TIE_OFFER_OPERATION_PREFIX}1`,
      timestampMs: 1,
    };
    const refused = async (fields: Partial<WorkspacePublishRequestMsg>) => {
      const levels: string[] = [];
      Logger.setSink((entry) => { if (entry.message.startsWith('SWM write ') && entry.level !== 'info') levels.push(entry.level); });
      try {
        const outcome = await handler.handle(encodeWorkspacePublishRequest({ ...offer, ...fields }), PEER_ID);
        expect(outcome).toMatchObject({ applied: false, retryable: false, reason: expect.stringContaining('LEGACY_KA_READ_ONLY') });
        return levels;
      } finally {
        Logger.setSink(null);
      }
    };
    await expect(refused({})).resolves.toEqual(['debug']);
    for (const fields of [
      { shareOperationId: 'op-1' },
      { nquads: new TextEncoder().encode(nquad('urn:legacy:1', 'legacy')) },
      { manifest: [{ rootEntity: 'urn:legacy:1', privateTripleCount: 0 }] },
      { contentScopeVersion: 1 },
      { kaUal: 'did:dkg:evm:31337/0x0000000000000000000000000000000000000001/7' },
      { privateTripleCount: 1 },
      { subGraphName: 'reports' },
    ] satisfies Partial<WorkspacePublishRequestMsg>[]) {
      await expect(refused(fields), Object.keys(fields)[0]).resolves.toEqual(['warn']);
    }
  });

  it('permanently rejects identity, count, blank-node, and private-commitment mismatches', async () => {
    const cases: Array<[string, Partial<WorkspacePublishRequestMsg>, string]> = [
      ['identity', { kaNumber: '8' }, 'conflicts with kaUal'],
      ['count', { publicTripleCount: 2 }, 'public triple count mismatch'],
      [
        'blank',
        {
          nquads: new TextEncoder().encode(
            `_:b0 <urn:predicate:value> "blank" <${DATA_GRAPH}> .`,
          ),
        },
        'blank-node subject',
      ],
      [
        'forged-skolem',
        {
          nquads: new TextEncoder().encode(
            `<urn:dkg:ka-skolem:attacker> <urn:predicate:value> "forged" <${DATA_GRAPH}> .`,
          ),
        },
        'reserved KA skolem namespace',
      ],
      [
        'private',
        { privateTripleCount: 1, privateMerkleRoot: new Uint8Array([1, 2, 3]) },
        '32-byte privateMerkleRoot',
      ],
    ];

    for (const [name, override, expectedReason] of cases) {
      const store = new OxigraphStore();
      const handler = new SharedMemoryHandler(store, new TypedEventBus());
      const outcome = await handler.handle(v2Request({
        ...override,
        shareOperationId: `invalid-${name}`,
      }), PEER_ID);
      expect(outcome.applied, name).toBe(false);
      if (outcome.applied) throw new Error('unreachable');
      expect(outcome.retryable, name).toBe(false);
      expect(outcome.reason, name).toContain(expectedReason);
    }
  });

  it('defers a retryable inbound share while the local head is multi-valued (GH#2273)', async () => {
    const store = new OxigraphStore();
    const graphManager = new GraphManager(store);
    const handler = new SharedMemoryHandler(store, new TypedEventBus());

    const applied = await handler.handle(v2Request({}), PEER_ID);
    expect(applied.applied).toBe(true);

    // Fabricate the GH#2273 corruption exactly the way sync produces it: a bare
    // set-union of a second shareOperationId row onto the head subject.
    const metaGraph = graphManager.sharedMemoryMetaUri(CONTEXT_GRAPH);
    await store.insert([{
      subject: `${UAL}#dkg-swm-head`,
      predicate: 'http://dkg.io/ontology/shareOperationId',
      object: '"storage-ack-2273"',
      graph: metaGraph,
    }]);

    // The monotonicity gate cannot read a multi-valued head, so NOTHING is written
    // (fail closed) — but the rejection is TRANSIENT: the corruption is local state
    // the sync lane's identity-preserving repair heals, and the sender's outbox
    // retries are budget-bounded, so a permanent drop would lose a valid newer
    // share that becomes applicable the moment the head converges. Pre-fix the
    // resolver answered arbitrarily and this share was applied on top of the
    // corrupt head.
    const inbound = v2Request({
      nquads: new TextEncoder().encode(nquad('urn:entity:2', 'two')),
      shareOperationId: 'rootless-op-2',
      assertionVersion: '2',
    });
    const outcome = await handler.handle(inbound, PEER_ID);
    expect(outcome.applied).toBe(false);
    if (outcome.applied) throw new Error('unreachable');
    expect(outcome.retryable).toBe(true);
    expect(outcome.reason).toContain('CORRUPT_SWM_HEAD');

    // The corrupt head must be left byte-untouched for the repair lane: still exactly
    // two shareOperationId rows.
    const headIds = await store.query(
      `SELECT DISTINCT ?op WHERE { GRAPH <${metaGraph}> { <${UAL}#dkg-swm-head> <http://dkg.io/ontology/shareOperationId> ?op } }`,
    );
    expect(headIds.type).toBe('bindings');
    if (headIds.type !== 'bindings') throw new Error('expected bindings');
    expect(headIds.bindings).toHaveLength(2);

    // And the rejected share must not have mutated SWM CONTENT either — the
    // fail-closed decision fires BEFORE any graph write. A regression that
    // replaced the assertion graph and then reported the rejection would pass
    // the two assertions above while local data silently changed.
    const swmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH,
      MemoryLayer.SharedWorkingMemory,
      createGraphKnowledgeAssetScope(UAL, 1),
    );
    const contentRows = await store.query(
      `SELECT ?s ?o WHERE { GRAPH <${swmGraph}> { ?s <urn:predicate:value> ?o } }`,
    );
    expect(contentRows.type).toBe('bindings');
    if (contentRows.type !== 'bindings') throw new Error('expected bindings');
    expect(contentRows.bindings).toEqual([{ s: 'urn:entity:1', o: '"one"' }]);

    // The transient contract's second half: after the head is repaired (here by
    // removing the union residue the way the sync lane's identity-preserving
    // repair does), the SAME deferred payload applies cleanly — proving the
    // sender's kept-queued delivery was worth keeping.
    await store.delete([{
      subject: `${UAL}#dkg-swm-head`,
      predicate: 'http://dkg.io/ontology/shareOperationId',
      object: '"storage-ack-2273"',
      graph: metaGraph,
    }]);
    const replay = await handler.handle(inbound, PEER_ID);
    expect(replay.applied).toBe(true);
  });

  it('records the fingerprint of the stored form for a copy with escaped text', async () => {
    const store = new OxigraphStore();
    const graphManager = new GraphManager(store);
    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    const lines = [
      `<urn:entity:1> <urn:predicate:value> "Women\\u2019s Europeans \\uD83D\\uDDD3 12 October" <${DATA_GRAPH}> .`,
      `<urn:entity:1> <urn:predicate:text> "line one\\nline two\\tend" <${DATA_GRAPH}> .`,
    ].join('\n');
    const request = v2Request({
      nquads: new TextEncoder().encode(lines),
      publicTripleCount: 2,
    });

    const outcome = await handler.handle(request, PEER_ID);

    expect(outcome.applied).toBe(true);
    const swmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH,
      MemoryLayer.SharedWorkingMemory,
      createGraphKnowledgeAssetScope(UAL, 1),
    );
    const head = await resolveKnowledgeAssetWorkspaceHead({
      store,
      graphManager,
      contextGraphId: CONTEXT_GRAPH,
      kaUal: UAL,
    });
    const readBack = await readExactGraphPaged(store, swmGraph, {
      expectedQuadCount: 2,
      outputGraph: '',
    });
    expect(head?.publicQuadsDigest).toBe(workspacePublicQuadsDigest(readBack));
    // Replaying the same escaped share matches the recorded head.
    const replay = await handler.handle(request, PEER_ID);
    expect(replay.applied).toBe(true);
  });
});
