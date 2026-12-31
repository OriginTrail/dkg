import { describe, it, expect, vi } from 'vitest';
import {
  encodePublishRequest,
  DKG_ONTOLOGY,
  SYSTEM_CONTEXT_GRAPHS,
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  MemoryLayer,
  createGraphKnowledgeAssetScope,
  createOperationContext,
  knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { GraphManager, PrivateContentStore } from '@origintrail-official/dkg-storage';
import { MockChainAdapter, NoChainAdapter, type ChainAdapter } from '@origintrail-official/dkg-chain';
import {
  computeFlatKCRootV10,
  generateKCMetadata,
  storeKnowledgeAssetOperationPublicQuads,
  storeKnowledgeAssetWorkspaceHead,
} from '@origintrail-official/dkg-publisher';
import { GossipPublishHandler } from '../src/gossip-publish-handler.js';
import { DKGAgent } from '../src/index.js';
import { buildAgentProfile } from '../src/profile.js';
import type { ContextGraphDiscoveryMetadata, ContextGraphSub } from '../src/index.js';

const CONTEXT_GRAPH = 'test-gossip-handler';

function makePublishMessage(opts: {
  ual?: string;
  contextGraphId?: string;
  nquads?: string;
  kas?: Array<{ tokenId: number; rootEntity: string; privateMerkleRoot: Uint8Array; privateTripleCount: number }>;
  subGraphName?: string;
}): Uint8Array {
  return encodePublishRequest({
    ual: opts.ual ?? '',
    nquads: new TextEncoder().encode(opts.nquads ?? '<http://s> <http://p> <http://o> .'),
    contextGraphId: opts.contextGraphId ?? CONTEXT_GRAPH,
    kas: opts.kas ?? [],
    ...(opts.subGraphName === undefined ? {} : { subGraphName: opts.subGraphName }),
    publisherIdentity: new Uint8Array(32),
    publisherAddress: '0x1111111111111111111111111111111111111111',
    startKAId: 0,
    endKAId: 0,
    chainId: 'mock:31337',
    publisherSignatureR: new Uint8Array(0),
    publisherSignatureVs: new Uint8Array(0),
  });
}

/**
 * An embedded store that records the name of every store method the handler
 * calls, so a test can tell a refusal before the store from one by the store.
 */
function recordingStore(): { store: OxigraphStore; calls: string[] } {
  const calls: string[] = [];
  const inner = new OxigraphStore();
  const store = new Proxy(inner, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function' || typeof property !== 'string') return value;
      return (...args: unknown[]) => {
        calls.push(property);
        return value.apply(target, args);
      };
    },
  });
  return { store, calls };
}

function createHandler(store?: OxigraphStore, callbacks?: Partial<{
  contextGraphExists: (id: string) => Promise<boolean>;
  getContextGraphOwner: (id: string) => Promise<string | null>;
  setContextGraphSubscription: (id: string, next: ContextGraphSub) => void;
  recordDiscoveredContextGraph: (id: string, metadata: ContextGraphDiscoveryMetadata) => void;
  getContextGraphOnChainId: (id: string) => Promise<string | null>;
  isKnownRegistered: (id: string) => Promise<boolean>;
}>, chain?: ChainAdapter) {
  const s = store ?? new OxigraphStore();
  const subscriptions = new Map<string, ContextGraphSub>();
  return {
    store: s,
    subscriptions,
    handler: new GossipPublishHandler(
      s,
      chain,
      subscriptions,
      {
        contextGraphExists: callbacks?.contextGraphExists ?? (async () => false),
        getContextGraphOwner: callbacks?.getContextGraphOwner ?? (async () => null),
        setContextGraphSubscription: callbacks?.setContextGraphSubscription ?? ((id, next) => { subscriptions.set(id, next); }),
        recordDiscoveredContextGraph: callbacks?.recordDiscoveredContextGraph ?? ((id, metadata) => {
          subscriptions.set(id, {
            ...metadata,
            subscribed: false,
            synced: false,
            metaSynced: false,
          });
        }),
        ...(callbacks?.getContextGraphOnChainId
          ? { getContextGraphOnChainId: callbacks.getContextGraphOnChainId }
          : {}),
        ...(callbacks?.isKnownRegistered ? { isKnownRegistered: callbacks.isKnownRegistered } : {}),
      },
    ),
  };
}

describe('a publish in the old format, on a node with a chain', () => {
  const { AGENTS, ONTOLOGY } = SYSTEM_CONTEXT_GRAPHS;
  const GRAPH_URI = `did:dkg:context-graph:${CONTEXT_GRAPH}`;
  const manifest = {
    ual: 'did:dkg:mock:31337/0x3333333333333333333333333333333333333333/9',
    kas: [{ tokenId: 1, rootEntity: 'http://s', privateMerkleRoot: new Uint8Array(0), privateTripleCount: 0 }],
  };
  const PUBLISHER = '12D3KooWPublisher';
  const chain = new MockChainAdapter();
  const known = { isKnownRegistered: async () => true };
  const free = { isKnownRegistered: async () => false };
  const quadsIn = async (store: OxigraphStore) => {
    const result = await store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } }');
    return result.type === 'bindings' ? result.bindings : [];
  };
  const forms: Array<[string, Parameters<typeof makePublishMessage>[0], string]> = [
    ['with a UAL and a manifest', manifest, GRAPH_URI],
    ['with a UAL only', { ual: manifest.ual }, GRAPH_URI],
    ['with triples only', {}, GRAPH_URI],
    ['into a sub-graph', { ...manifest, subGraphName: 'invoices' }, `${GRAPH_URI}/invoices`],
    ['that names no graph', { ...manifest, contextGraphId: '' }, GRAPH_URI],
  ];

  it.each(forms)('%s is stored in a graph without a registration', async (_label, message, graph) => {
    const { store, handler } = createHandler(undefined, free, chain);
    await handler.handlePublishMessage(makePublishMessage(message), CONTEXT_GRAPH, undefined, PUBLISHER);
    expect(await quadsIn(store)).toContainEqual({ g: graph, s: 'http://s', p: 'http://p', o: 'http://o' });
  });

  it.each(forms)('%s is not stored in a registered graph', async (_label, message) => {
    const { store, subscriptions, handler } = createHandler(undefined, known, chain);
    const verify = vi.spyOn(handler as unknown as { verifyGossipOnChain(): Promise<boolean> }, 'verifyGossipOnChain')
      .mockResolvedValue(true);
    await handler.handlePublishMessage(makePublishMessage(message), CONTEXT_GRAPH, undefined, PUBLISHER);
    await expect(quadsIn(store)).resolves.toEqual([]);
    expect(subscriptions.size).toBe(0);
    expect(verify).not.toHaveBeenCalled();
  });

  it('in a graph with a member list and no registration is stored from a member only', async () => {
    const { store, handler } = createHandler(undefined, free, chain);
    const members = {
      subject: GRAPH_URI, predicate: DKG_ONTOLOGY.DKG_ALLOWED_PEER, object: `"${PUBLISHER}"`, graph: `${GRAPH_URI}/_meta`,
    };
    await store.insert([members]);
    for (const sender of ['12D3KooWOther', undefined]) {
      await handler.handlePublishMessage(makePublishMessage(manifest), CONTEXT_GRAPH, undefined, sender);
      expect(await quadsIn(store)).toHaveLength(1);
    }
    await handler.handlePublishMessage(makePublishMessage(manifest), CONTEXT_GRAPH, undefined, PUBLISHER);
    expect(await quadsIn(store)).toContainEqual({ g: GRAPH_URI, s: 'http://s', p: 'http://p', o: 'http://o' });
  });

  it('is ignored from the registration on, and what the graph holds by then stays', async () => {
    let registered = false;
    const { store, handler } = createHandler(undefined, { isKnownRegistered: async () => registered }, chain);
    await handler.handlePublishMessage(makePublishMessage(manifest), CONTEXT_GRAPH, undefined, PUBLISHER);
    const before = await quadsIn(store);
    expect(before).toContainEqual({ g: GRAPH_URI, s: 'http://s', p: 'http://p', o: 'http://o' });

    registered = true;
    await handler.handlePublishMessage(makePublishMessage({
      ual: `${manifest.ual}9`, nquads: '<http://later> <http://p> <http://o> .', kas: [{ ...manifest.kas[0]!, rootEntity: 'http://later' }],
    }), CONTEXT_GRAPH, undefined, PUBLISHER);
    expect(await quadsIn(store)).toEqual(before);
  });

  it('is decided without a question to the chain', async () => {
    const asked: string[] = [];
    const watched = new Proxy(chain, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value === 'function') asked.push(String(property));
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const getContextGraphOnChainId = vi.fn(async () => '1');
    for (const registration of [known, free]) {
      const { handler } = createHandler(undefined, { ...registration, getContextGraphOnChainId }, watched);
      await handler.handlePublishMessage(makePublishMessage(manifest), CONTEXT_GRAPH, undefined, PUBLISHER);
    }
    expect(asked).toEqual([]);
    expect(getContextGraphOnChainId).not.toHaveBeenCalled();
  });

  it('is still stored in the ontology and, for an agent profile, in the agent registry', async () => {
    const { store, handler } = createHandler(undefined, known, chain);
    await handler.handlePublishMessage(makePublishMessage({ contextGraphId: ONTOLOGY }), ONTOLOGY);
    await expect(quadsIn(store)).resolves.toMatchObject([{ g: `did:dkg:context-graph:${ONTOLOGY}`, s: 'http://s' }]);

    const { quads, rootEntity } = buildAgentProfile({
      peerId: 'peer-1', name: 'Agent', skills: [], agentAddress: '0x1111111111111111111111111111111111111111',
      lastSeen: new Date().toISOString(),
    });
    await handler.handlePublishMessage(makePublishMessage({
      ual: manifest.ual,
      contextGraphId: AGENTS,
      nquads: quads.map(({ subject, predicate, object }) => (
        `<${subject}> <${predicate}> ${object.startsWith('"') ? object : `<${object}>`} .`
      )).join('\n'),
      kas: [{ ...manifest.kas[0]!, rootEntity }],
    }), AGENTS, undefined, 'peer-1');
    expect((await quadsIn(store)).filter((row) => row['g'] === `did:dkg:context-graph:${AGENTS}`).length)
      .toBeGreaterThan(0);
  });

  it.each([AGENTS, ONTOLOGY])('is stored in no other graph when it comes over the topic of %s', async (system) => {
    const { store, handler } = createHandler(undefined, known, chain);
    await handler.handlePublishMessage(makePublishMessage({ contextGraphId: CONTEXT_GRAPH }), system);
    await expect(quadsIn(store)).resolves.toEqual([]);
    // The same holds for a graph named in the triples.
    await handler.handlePublishMessage(makePublishMessage({
      contextGraphId: system, nquads: `<http://s> <http://p> <http://o> <${GRAPH_URI}> .`,
    }), system);
    expect((await quadsIn(store)).map((row) => row['g'])).not.toContain(GRAPH_URI);
  });

  it.each([['without a chain', undefined], ['with no chain configured', new NoChainAdapter()]] as const)(
    'is the only format of a node %s, which still stores it',
    async (_label, noChain) => {
      const { store, handler } = createHandler(undefined, known, noChain);
      await handler.handlePublishMessage(makePublishMessage({}), CONTEXT_GRAPH);
      await expect(quadsIn(store)).resolves.toMatchObject([{ g: GRAPH_URI, s: 'http://s' }]);
    },
  );
});

describe('GossipPublishHandler', () => {
  it.each([
    ['without a chain', undefined],
    ['with a chain', new MockChainAdapter()],
  ])('materializes a graph-scoped KA into one exact VM graph without root metadata (%s)', async (_label, chain) => {
    const { store, handler } = createHandler(undefined, undefined, chain);
    const author = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
    const kaNumber = 41n;
    const packedKaId = (BigInt(author) << 96n) | kaNumber;
    const ual = `did:dkg:base:8453/${author}/${kaNumber}`;
    const scope = createGraphKnowledgeAssetScope(ual, 1);
    const vmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH,
      MemoryLayer.VerifiableMemory,
      scope,
    );
    const publicQuads: Quad[] = [{
      subject: 'urn:rootless:subject',
      predicate: 'urn:rootless:predicate',
      object: '"value"',
      graph: '',
    }];
    const graphManager = new GraphManager(store);
    await storeKnowledgeAssetOperationPublicQuads({
      store,
      graphManager,
      contextGraphId: CONTEXT_GRAPH,
      shareOperationId: 'gossip-head',
      kaUal: ual,
      assertionVersion: '1',
      quads: publicQuads,
      privateTripleCount: 0,
      publisherPeerId: '12D3KooWPublisher',
      accessPolicy: 'public',
    });
    await storeKnowledgeAssetWorkspaceHead({
      store,
      graphManager,
      contextGraphId: CONTEXT_GRAPH,
      shareOperationId: 'gossip-head',
      kaUal: ual,
      assertionVersion: '1',
    });
    const data = encodePublishRequest({
      ual,
      nquads: new TextEncoder().encode(
        `<urn:rootless:subject> <urn:rootless:predicate> "value" <${vmGraph}> .`,
      ),
      contextGraphId: CONTEXT_GRAPH,
      kas: [],
      publisherIdentity: new Uint8Array(32),
      publisherAddress: author,
      startKAId: packedKaId,
      endKAId: packedKaId,
      chainId: 'base:8453',
      publisherSignatureR: new Uint8Array(0),
      publisherSignatureVs: new Uint8Array(0),
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      assertionVersion: '1',
      publicTripleCount: 1,
      privateTripleCount: 0,
      accessPolicy: 'public',
      allowedPeers: [],
    });

    await handler.handlePublishMessage(data, CONTEXT_GRAPH, undefined, '12D3KooWPublisher');

    expect(await store.countQuads(vmGraph)).toBe(1);
    const rootGraph = `did:dkg:context-graph:${CONTEXT_GRAPH}`;
    expect(await store.countQuads(rootGraph)).toBe(0);
    const metaGraph = `${rootGraph}/_meta`;
    const metadata = await store.query(
      `CONSTRUCT { <${ual}> ?p ?o } WHERE { GRAPH <${metaGraph}> { <${ual}> ?p ?o } }`,
    );
    expect(metadata.type).toBe('quads');
    if (metadata.type !== 'quads') throw new Error('expected graph-scoped metadata');
    expect(metadata.quads.some((quad) => quad.predicate.endsWith('rootEntity'))).toBe(false);
    expect(metadata.quads.some((quad) => quad.predicate.endsWith('tokenId'))).toBe(false);
    expect(metadata.quads).toEqual(expect.arrayContaining([
      expect.objectContaining({
        predicate: 'http://dkg.io/ontology/assertionGraph',
        object: vmGraph,
      }),
      expect.objectContaining({
        predicate: 'http://dkg.io/ontology/contentScopeVersion',
      }),
    ]));

    await store.deleteByPattern({
      graph: metaGraph,
      subject: ual,
      predicate: 'http://dkg.io/ontology/status',
    });
    await store.insert([{
      subject: ual,
      predicate: 'http://dkg.io/ontology/status',
      object: '"confirmed"',
      graph: metaGraph,
    }]);
    await handler.handlePublishMessage(data, CONTEXT_GRAPH, undefined, '12D3KooWPublisher');
    const statusAfterReplay = await store.query(
      `SELECT ?status WHERE { GRAPH <${metaGraph}> { ` +
        `<${ual}> <http://dkg.io/ontology/status> ?status } }`,
    );
    expect(statusAfterReplay.type).toBe('bindings');
    expect(statusAfterReplay.type === 'bindings'
      ? statusAfterReplay.bindings[0]?.status
      : undefined).toBe('"confirmed"');
  });

  it.each([
    { label: 'public-only', kaNumber: 51n, privateTripleCount: 0, accessPolicy: 'public' as const },
    { label: 'private', kaNumber: 52n, privateTripleCount: 1, accessPolicy: 'ownerOnly' as const },
  ])('materializes $label gossip through a matching legacy-default workspace head', async ({
    kaNumber,
    privateTripleCount,
    accessPolicy,
  }) => {
    const { store, handler } = createHandler();
    const author = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
    const packedKaId = (BigInt(author) << 96n) | kaNumber;
    const ual = `did:dkg:base:8453/${author}/${kaNumber}`;
    const scope = createGraphKnowledgeAssetScope(ual, 1);
    const vmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH,
      MemoryLayer.VerifiableMemory,
      scope,
    );
    const publicQuads: Quad[] = [{
      subject: `urn:legacy-default:${kaNumber}`,
      predicate: 'urn:rootless:predicate',
      object: '"value"',
      graph: '',
    }];
    const privateMerkleRoot = privateTripleCount > 0
      ? new Uint8Array(32).fill(7)
      : undefined;
    const graphManager = new GraphManager(store);
    await storeKnowledgeAssetOperationPublicQuads({
      store,
      graphManager,
      contextGraphId: CONTEXT_GRAPH,
      shareOperationId: `legacy-default-${kaNumber}`,
      kaUal: ual,
      assertionVersion: '1',
      quads: publicQuads,
      privateTripleCount,
      ...(privateMerkleRoot ? { privateMerkleRoot } : {}),
      publisherPeerId: '12D3KooWPublisher',
    });
    await storeKnowledgeAssetWorkspaceHead({
      store,
      graphManager,
      contextGraphId: CONTEXT_GRAPH,
      shareOperationId: `legacy-default-${kaNumber}`,
      kaUal: ual,
      assertionVersion: '1',
    });
    const data = encodePublishRequest({
      ual,
      nquads: new TextEncoder().encode(
        `<urn:legacy-default:${kaNumber}> <urn:rootless:predicate> "value" <${vmGraph}> .`,
      ),
      contextGraphId: CONTEXT_GRAPH,
      kas: [],
      publisherIdentity: new Uint8Array(32),
      publisherAddress: author,
      startKAId: packedKaId,
      endKAId: packedKaId,
      chainId: 'base:8453',
      publisherSignatureR: new Uint8Array(0),
      publisherSignatureVs: new Uint8Array(0),
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      assertionVersion: '1',
      publicTripleCount: 1,
      privateTripleCount,
      ...(privateMerkleRoot ? { privateMerkleRoot } : {}),
      accessPolicy,
      allowedPeers: [],
    });

    await handler.handlePublishMessage(data, CONTEXT_GRAPH, undefined, '12D3KooWPublisher');

    expect(await store.countQuads(vmGraph)).toBe(1);
    await expect(store.query(
      `ASK { GRAPH <did:dkg:context-graph:${CONTEXT_GRAPH}/_meta> { <${ual}> `
        + `<http://dkg.io/ontology/accessPolicy> "${accessPolicy}" } }`,
    )).resolves.toMatchObject({ type: 'boolean', value: true });
  });

  it('matches an escaped payload against a head recorded in the stored form', async () => {
    const { store, handler } = createHandler();
    const author = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
    const kaNumber = 42n;
    const packedKaId = (BigInt(author) << 96n) | kaNumber;
    const ual = `did:dkg:base:8453/${author}/${kaNumber}`;
    const scope = createGraphKnowledgeAssetScope(ual, 1);
    const vmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH,
      MemoryLayer.VerifiableMemory,
      scope,
    );
    const graphManager = new GraphManager(store);
    // A StorageACK receiver records the copy in the form the store returns it in.
    await storeKnowledgeAssetOperationPublicQuads({
      store,
      graphManager,
      contextGraphId: CONTEXT_GRAPH,
      shareOperationId: 'escaped-head',
      kaUal: ual,
      assertionVersion: '1',
      quads: [{
        subject: 'urn:escaped:subject',
        predicate: 'urn:escaped:predicate',
        object: '"Women\u2019s \u{1F5D3} 12 October"',
        graph: '',
      }],
      privateTripleCount: 0,
      publisherPeerId: '12D3KooWPublisher',
      accessPolicy: 'public',
    });
    await storeKnowledgeAssetWorkspaceHead({
      store,
      graphManager,
      contextGraphId: CONTEXT_GRAPH,
      shareOperationId: 'escaped-head',
      kaUal: ual,
      assertionVersion: '1',
    });
    // The publisher gossips the same copy with its text escaped.
    const data = encodePublishRequest({
      ual,
      nquads: new TextEncoder().encode(
        `<urn:escaped:subject> <urn:escaped:predicate> "Women\\u2019s \\uD83D\\uDDD3 12 October" <${vmGraph}> .`,
      ),
      contextGraphId: CONTEXT_GRAPH,
      kas: [],
      publisherIdentity: new Uint8Array(32),
      publisherAddress: author,
      startKAId: packedKaId,
      endKAId: packedKaId,
      chainId: 'base:8453',
      publisherSignatureR: new Uint8Array(0),
      publisherSignatureVs: new Uint8Array(0),
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      assertionVersion: '1',
      publicTripleCount: 1,
      privateTripleCount: 0,
      accessPolicy: 'public',
      allowedPeers: [],
    });

    await handler.handlePublishMessage(data, CONTEXT_GRAPH, undefined, '12D3KooWPublisher');

    expect(await store.countQuads(vmGraph)).toBe(1);
  });

  it('uses durable owner and allow-list metadata instead of relay-supplied values', async () => {
    const { store, handler } = createHandler();
    const author = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
    const kaNumber = 43n;
    const packedKaId = (BigInt(author) << 96n) | kaNumber;
    const ual = `did:dkg:base:8453/${author}/${kaNumber}`;
    const scope = createGraphKnowledgeAssetScope(ual, 1);
    const vmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH,
      MemoryLayer.VerifiableMemory,
      scope,
    );
    const publicQuads: Quad[] = [{
      subject: 'urn:rootless:trusted',
      predicate: 'urn:rootless:predicate',
      object: '"value"',
      graph: '',
    }];
    const graphManager = new GraphManager(store);
    await storeKnowledgeAssetOperationPublicQuads({
      store,
      graphManager,
      contextGraphId: CONTEXT_GRAPH,
      shareOperationId: 'trusted-access-head',
      kaUal: ual,
      assertionVersion: '1',
      quads: publicQuads,
      privateTripleCount: 0,
      publisherPeerId: '12D3KooWDurableOwner',
      accessPolicy: 'allowList',
      allowedPeers: ['12D3KooWTrustedReader'],
    });
    await storeKnowledgeAssetWorkspaceHead({
      store,
      graphManager,
      contextGraphId: CONTEXT_GRAPH,
      shareOperationId: 'trusted-access-head',
      kaUal: ual,
      assertionVersion: '1',
    });
    const data = encodePublishRequest({
      ual,
      nquads: new TextEncoder().encode(
        `<urn:rootless:trusted> <urn:rootless:predicate> "value" <${vmGraph}> .`,
      ),
      contextGraphId: CONTEXT_GRAPH,
      kas: [],
      publisherIdentity: new Uint8Array(32),
      publisherAddress: author,
      startKAId: packedKaId,
      endKAId: packedKaId,
      chainId: 'base:8453',
      publisherSignatureR: new Uint8Array(0),
      publisherSignatureVs: new Uint8Array(0),
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      assertionVersion: '1',
      publicTripleCount: 1,
      privateTripleCount: 0,
      accessPolicy: 'allowList',
      allowedPeers: ['12D3KooWAttacker'],
    });

    await handler.handlePublishMessage(data, CONTEXT_GRAPH, undefined, '12D3KooWRelay');

    const metaGraph = `did:dkg:context-graph:${CONTEXT_GRAPH}/_meta`;
    const durable = await store.query(
      `ASK { GRAPH <${metaGraph}> { <${ual}> ` +
        `<http://dkg.io/ontology/publisherPeerId> "12D3KooWDurableOwner" ; ` +
        `<http://dkg.io/ontology/accessPolicy> "allowList" ; ` +
        `<http://dkg.io/ontology/allowedPeer> "12D3KooWTrustedReader" . } }`,
    );
    expect(durable).toMatchObject({ type: 'boolean', value: true });
    const attacker = await store.query(
      `ASK { GRAPH <${metaGraph}> { <${ual}> ` +
        `<http://dkg.io/ontology/allowedPeer> "12D3KooWAttacker" } }`,
    );
    expect(attacker).toMatchObject({ type: 'boolean', value: false });
  });

  it.each([
    ['keeps a newer share that arrives while the publish is checked', '2', ['"newer"']],
    ['drops the share of the published version', '1', []],
    ['keeps other content that the author shared under the same number since', '1', ['"later"'], 'later'],
  ])('%s', async (_, sharedVersion, left, since = 'newer') => {
    const author = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
    const packedKaId = (BigInt(author) << 96n) | 61n;
    const ual = `did:dkg:base:8453/${author}/61`;
    const scope = createGraphKnowledgeAssetScope(ual, 1);
    const vmGraph = knowledgeAssetLayerGraphUri(CONTEXT_GRAPH, MemoryLayer.VerifiableMemory, scope);
    const swmGraph = knowledgeAssetLayerGraphUri(CONTEXT_GRAPH, MemoryLayer.SharedWorkingMemory, scope);
    const store = new OxigraphStore();
    const share = async (version: string, value: string, shareOperationId = `share-${version}`) => {
      const operation = { store, graphManager: new GraphManager(store), contextGraphId: CONTEXT_GRAPH,
        shareOperationId, kaUal: ual, assertionVersion: version };
      const quad: Quad = { subject: 'urn:asset:one', predicate: 'urn:p:value', object: `"${value}"`, graph: '' };
      await storeKnowledgeAssetOperationPublicQuads({ ...operation, quads: [quad], privateTripleCount: 0,
        publisherPeerId: '12D3KooWPublisher', accessPolicy: 'public' });
      await storeKnowledgeAssetWorkspaceHead(operation);
      await store.dropGraph(swmGraph);
      await store.insert([{ ...quad, graph: swmGraph }]);
      return quad;
    };
    const valuesIn = async (graph: string) => {
      const found = await store.query(`SELECT ?o WHERE { GRAPH <${graph}> { ?s <urn:p:value> ?o } }`);
      return found.type === 'bindings' ? found.bindings.map((row) => row['o']) : [];
    };
    const published = await share('1', 'published');
    const txHash = `0x${'22'.repeat(32)}`;
    const chain = {
      chainId: 'base:8453',
      getKAContextGraphId: async () => 7n,
      async *listenForEvents() {
        if (since !== 'newer') await store.deleteByPattern({ subject: `${ual}#dkg-swm-head` });
        if (sharedVersion !== '1' || since !== 'newer') await share(sharedVersion, since, `share-${since}`);
        yield { type: 'KCCreated', blockNumber: 10, data: { txHash, publisherAddress: author,
          merkleRoot: computeFlatKCRootV10([published], []), startKAId: String(packedKaId), endKAId: String(packedKaId) } };
      },
    } as unknown as ChainAdapter;
    const handler = new GossipPublishHandler(store, chain, new Map(), {
      contextGraphExists: async () => true, getContextGraphOwner: async () => null, getContextGraphOnChainId: async () => '7',
    });

    await handler.handlePublishMessage(encodePublishRequest({
      ual, contextGraphId: CONTEXT_GRAPH, kas: [], txHash, blockNumber: 10,
      nquads: new TextEncoder().encode(`<urn:asset:one> <urn:p:value> "published" <${vmGraph}> .`),
      publisherIdentity: new Uint8Array(32), publisherAddress: author, startKAId: packedKaId, endKAId: packedKaId,
      chainId: 'base:8453', publisherSignatureR: new Uint8Array(0), publisherSignatureVs: new Uint8Array(0),
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, assertionVersion: '1', publicTripleCount: 1,
      privateTripleCount: 0, accessPolicy: 'public', allowedPeers: [],
    }), CONTEXT_GRAPH, undefined, '12D3KooWPublisher');

    // The chain confirmed the publish, so the published copy is stored and only the share is in question.
    expect(await valuesIn(vmGraph)).toEqual(['"published"']);
    expect(await store.query(`ASK { GRAPH <did:dkg:context-graph:${CONTEXT_GRAPH}/_meta> {
      <${ual}> <http://dkg.io/ontology/status> "confirmed" } }`)).toMatchObject({ type: 'boolean', value: true });
    expect(await valuesIn(swmGraph)).toEqual(left);
  });

  it('shares the agent\'s write locks with the publish and the update handler', () => {
    const agent = Object.assign(Object.create(DKGAgent.prototype), {
      store: new OxigraphStore(), chain: { chainId: 'none' }, publisher: { knownBatchContextGraphs: new Map() },
      subscribedContextGraphs: new Map(), writeLocks: new Map(),
    });
    expect(agent.getOrCreateGossipPublishHandler().writeLocks).toBe(agent.writeLocks);
    expect(agent.getOrCreateUpdateHandler().writeLocks).toBe(agent.writeLocks);
  });

  it.each([
    { version: 'without proof from the chain', proven: false, privatePart: true },
    { version: 'with proof from the chain', proven: true, privatePart: true },
    { version: 'where this node has no private part', proven: false, privatePart: false },
  ])('takes the place of a root-scoped asset only without a private part here: a version $version', async ({ proven, privatePart }) => {
    const store = new OxigraphStore();
    const author = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
    const packedKaId = (BigInt(author) << 96n) | 44n;
    const ual = `did:dkg:base:8453/${author}/44`;
    const publicQuads: Quad[] = [{ subject: 'urn:member', predicate: 'urn:value', object: '"public"', graph: '' }];
    const merkleRoot = computeFlatKCRootV10(publicQuads, []);
    const txHash = `0x${'ab'.repeat(32)}`;
    const chain = {
      chainId: 'base:8453',
      getKAContextGraphId: async () => 8n,
      async *listenForEvents() {
        yield { blockNumber: 123, data: { txHash, merkleRoot, publisherAddress: author, startKAId: `${packedKaId}`, endKAId: `${packedKaId}` } };
      },
    } as unknown as ChainAdapter;
    const handler = new GossipPublishHandler(store, chain, new Map(), {
      contextGraphExists: async () => false, getContextGraphOwner: async () => null, getContextGraphOnChainId: async () => '8',
    });
    await store.insert(generateKCMetadata(
      { ual, contextGraphId: CONTEXT_GRAPH, merkleRoot, publisherPeerId: '12D3KooWOwner', accessPolicy: 'ownerOnly', timestamp: new Date(0) },
      [{ rootEntity: 'urn:member', kcUal: ual, tokenId: 1n, publicTripleCount: 1, privateTripleCount: 1 }],
    ));
    const graphManager = new GraphManager(store);
    if (privatePart) {
      await new PrivateContentStore(store, graphManager).storePrivateTriples(
        CONTEXT_GRAPH, 'urn:member', [{ subject: 'urn:member', predicate: 'urn:value', object: '"private"', graph: '' }],
      );
    }
    const draft = { store, graphManager, contextGraphId: CONTEXT_GRAPH, shareOperationId: 'version-1', kaUal: ual, assertionVersion: '1' };
    await storeKnowledgeAssetOperationPublicQuads({
      ...draft, quads: publicQuads, privateTripleCount: 0, publisherPeerId: '12D3KooWOther', accessPolicy: 'public',
    });
    await storeKnowledgeAssetWorkspaceHead(draft);
    const metadata = async () => {
      const rows = await store.query(`SELECT ?p ?o WHERE { GRAPH <did:dkg:context-graph:${CONTEXT_GRAPH}/_meta> { <${ual}> ?p ?o } } ORDER BY ?p ?o`);
      return rows.type === 'bindings' ? rows.bindings.map((row) => `${row['p']} ${row['o']}`) : [];
    };
    const before = await metadata();

    const vmGraph = knowledgeAssetLayerGraphUri(CONTEXT_GRAPH, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 1));
    await handler.handlePublishMessage(encodePublishRequest({
      ual, contextGraphId: CONTEXT_GRAPH, nquads: new TextEncoder().encode(`<urn:member> <urn:value> "public" <${vmGraph}> .`), kas: [],
      publisherIdentity: new Uint8Array(32), publisherAddress: author, startKAId: packedKaId, endKAId: packedKaId, chainId: 'base:8453',
      publisherSignatureR: new Uint8Array(0), publisherSignatureVs: new Uint8Array(0), ...(proven ? { txHash, blockNumber: 123 } : {}),
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, assertionVersion: '1', publicTripleCount: 1, privateTripleCount: 0,
      accessPolicy: 'public', allowedPeers: [],
    }), CONTEXT_GRAPH, undefined, '12D3KooWOther');

    expect(await store.countQuads(vmGraph)).toBe(privatePart ? 0 : 1);
    if (privatePart) expect(await metadata()).toEqual(before);
    else expect((await metadata()).filter((row) => /accessPolicy|rootEntity/.test(row))).toEqual(['http://dkg.io/ontology/accessPolicy "public"']);
  });

  it.each([false, true])('stores the metadata of a root-scoped asset without access settings (settings here: %s)', async (known) => {
    const store = new OxigraphStore();
    const ual = 'did:dkg:mock:31337/0x1111111111111111111111111111111111111111/7';
    const metaGraph = `did:dkg:context-graph:${CONTEXT_GRAPH}/_meta`;
    const own = generateKCMetadata(
      { ual, contextGraphId: CONTEXT_GRAPH, merkleRoot: new Uint8Array(32), publisherPeerId: '12D3KooWOwner', accessPolicy: 'public', timestamp: new Date(0) },
      [{ rootEntity: 'urn:member:1', kcUal: ual, tokenId: 1n, publicTripleCount: 1, privateTripleCount: 0 }],
    );
    if (known) await store.insert(own);

    await createHandler(store).handler.handlePublishMessage(makePublishMessage({
      ual, nquads: `<urn:member:2> <urn:value> "public" <did:dkg:context-graph:${CONTEXT_GRAPH}> .`,
      kas: [{ tokenId: 1, rootEntity: 'urn:member:2', privateMerkleRoot: new Uint8Array(0), privateTripleCount: 0 }],
    }), CONTEXT_GRAPH, undefined, '12D3KooWOther');

    const values = async (name: string) => {
      const found = await store.query(`SELECT ?o WHERE { GRAPH <${metaGraph}> { <${ual}> <http://dkg.io/ontology/${name}> ?o } }`);
      return found.type === 'bindings' ? found.bindings.map((binding) => binding['o']) : [];
    };
    expect(await values('status')).toContain('"tentative"');
    expect(await values('accessPolicy')).toEqual(known ? ['"public"'] : []);
    expect(await values('rootEntity')).toEqual([known ? 'urn:member:1' : 'urn:member:2']);
  });

  it('fails on-chain verification when the KA belongs to another Context Graph', async () => {
    const chain = {
      chainId: 'base:8453',
      getKAContextGraphId: async () => 8n,
      async *listenForEvents() {
        throw new Error('event scan must not run after a binding mismatch');
      },
    } as unknown as ChainAdapter;
    const handler = new GossipPublishHandler(
      new OxigraphStore(),
      chain,
      new Map(),
      {
        contextGraphExists: async () => true,
        getContextGraphOwner: async () => null,
        getContextGraphOnChainId: async () => '7',
      },
    );
    const verified = await (handler as unknown as {
      verifyGossipOnChain: (...args: unknown[]) => Promise<boolean>;
    }).verifyGossipOnChain(
      `0x${'11'.repeat(32)}`,
      10,
      new Uint8Array(32),
      '0x1111111111111111111111111111111111111111',
      1n,
      1n,
      createOperationContext('test'),
      CONTEXT_GRAPH,
    );
    expect(verified).toBe(false);
  });

  it('rejects a graph-scoped KA whose payload targets a non-derived graph', async () => {
    const { store, handler } = createHandler();
    const author = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
    const packedKaId = (BigInt(author) << 96n) | 42n;
    const ual = `did:dkg:base:8453/${author}/42`;
    const scope = createGraphKnowledgeAssetScope(ual, 1);
    const vmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH,
      MemoryLayer.VerifiableMemory,
      scope,
    );
    const data = encodePublishRequest({
      ual,
      nquads: new TextEncoder().encode(
        '<urn:rootless:subject> <urn:rootless:predicate> "value" <urn:forged:graph> .',
      ),
      contextGraphId: CONTEXT_GRAPH,
      kas: [],
      publisherIdentity: new Uint8Array(32),
      publisherAddress: author,
      startKAId: packedKaId,
      endKAId: packedKaId,
      chainId: 'base:8453',
      publisherSignatureR: new Uint8Array(0),
      publisherSignatureVs: new Uint8Array(0),
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      assertionVersion: '1',
      publicTripleCount: 1,
      privateTripleCount: 0,
      accessPolicy: 'public',
    });

    await handler.handlePublishMessage(data, CONTEXT_GRAPH, undefined, '12D3KooWPublisher');

    expect(await store.countQuads(vmGraph)).toBe(0);
  });

  it('processes a valid publish message and inserts quads into store', async () => {
    const { store, handler } = createHandler();

    const data = makePublishMessage({
      contextGraphId: CONTEXT_GRAPH,
      nquads: '<http://example.org/s> <http://example.org/p> <http://example.org/o> .',
    });

    await handler.handlePublishMessage(data, CONTEXT_GRAPH);

    const result = await store.query(
      `SELECT ?s ?p ?o WHERE { GRAPH <did:dkg:context-graph:${CONTEXT_GRAPH}> { ?s ?p ?o . FILTER(?s = <http://example.org/s>) } }`,
    );
    expect(result.type).toBe('bindings');
    const bindings = result.type === 'bindings' ? result.bindings : [];
    expect(bindings.length).toBeGreaterThan(0);
    expect(bindings[0]['s']).toBe('http://example.org/s');
    expect(bindings[0]['p']).toBe('http://example.org/p');
    expect(bindings[0]['o']).toBe('http://example.org/o');
  });

  describe('a received term the stores cannot write', () => {
    const WELL_FORMED_LINE = '<http://example.org/s> <http://example.org/p> "kept value"@en-GB .';
    const ROOT_MESSAGE = (rootEntity: string) => makePublishMessage({
      ual: 'did:dkg:mock:31337/0x1/1',
      contextGraphId: CONTEXT_GRAPH,
      nquads: `<${rootEntity}> <http://example.org/p> "v" .`,
      kas: [{ tokenId: 1, rootEntity, privateMerkleRoot: new Uint8Array(0), privateTripleCount: 0 }],
    });

    it('a well-formed broadcast reaches the store (control)', async () => {
      const { store, calls } = recordingStore();
      const { handler } = createHandler(store);
      await handler.handlePublishMessage(makePublishMessage({ contextGraphId: CONTEXT_GRAPH, nquads: WELL_FORMED_LINE }), CONTEXT_GRAPH);
      expect(calls).toContain('insert');
      expect(await store.countQuads(`did:dkg:context-graph:${CONTEXT_GRAPH}`)).toBe(1);
    });

    it.each([
      ['a language tag with a character a tag may not hold', '<http://example.org/s> <http://example.org/p> "refused value"@en_GB .'],
      ['a blank-node label with a character a label may not hold', '<http://example.org/s> <http://example.org/p> _:node!refused .'],
      ['a relative object IRI', '<http://example.org/s> <http://example.org/p> <relative-object> .'],
    ])('refuses a broadcast holding %s before it calls the store', async (_label, nquads) => {
      const { store, calls } = recordingStore();
      const { handler } = createHandler(store);
      await handler.handlePublishMessage(makePublishMessage({ contextGraphId: CONTEXT_GRAPH, nquads }), CONTEXT_GRAPH);
      expect(calls).toEqual([]);
      expect(await store.countQuads()).toBe(0);
    });

    it('accepts a manifest root entity that is an absolute IRI (control)', async () => {
      const { store, calls } = recordingStore();
      const { handler } = createHandler(store);
      await handler.handlePublishMessage(ROOT_MESSAGE('https://example.org/root'), CONTEXT_GRAPH);
      expect(calls).toContain('insert');
    });

    // The root passes the handler's character check for root entities, so only
    // the term check refuses it.
    it('refuses a manifest root entity that is not an RFC 3987 IRI before it calls the store', async () => {
      const { store, calls } = recordingStore();
      const { handler } = createHandler(store);
      await handler.handlePublishMessage(ROOT_MESSAGE('https://example.org/%zz'), CONTEXT_GRAPH);
      expect(calls).toEqual([]);
      expect(await store.countQuads()).toBe(0);
    });
  });

  describe('received protocol metadata', () => {
    it.each([
      ['a trust-level row', '<http://example.org/s> <http://dkg.io/ontology/trustLevel> "3" .'],
      ['a subject in a reserved namespace', '<urn:dkg:file:gossip> <http://example.org/p> "v" .'],
    ])('refuses a broadcast carrying %s before it calls the store', async (_label, nquads) => {
      const { store, calls } = recordingStore();
      const { handler } = createHandler(store);
      await handler.handlePublishMessage(makePublishMessage({ contextGraphId: CONTEXT_GRAPH, nquads }), CONTEXT_GRAPH);
      expect(calls).toEqual([]);
      expect(await store.countQuads()).toBe(0);
    });
  });

  it('registers the sub-graph of a publish once and hands the inserted rows to the metadata projection', async () => {
    const store = new OxigraphStore();
    const subscriptions = new Map<string, ContextGraphSub>();
    const dirty: Quad[] = [];
    const handler = new GossipPublishHandler(store, undefined, subscriptions, {
      contextGraphExists: async () => false,
      getContextGraphOwner: async () => null,
      setContextGraphSubscription: (id, next) => { subscriptions.set(id, next); },
      recordDiscoveredContextGraph: (id, metadata) => {
        subscriptions.set(id, { ...metadata, subscribed: false, synced: false, metaSynced: false });
      },
      markCgMetaDirtyFromQuads: (quads) => { dirty.push(...quads); },
    });
    const subGraph = `did:dkg:context-graph:${CONTEXT_GRAPH}/notes`;
    const data = makePublishMessage({
      subGraphName: 'notes',
      nquads: '<http://example.org/note> <http://example.org/p> <http://example.org/o> .',
    });

    await handler.handlePublishMessage(data, CONTEXT_GRAPH);
    await handler.handlePublishMessage(data, CONTEXT_GRAPH);

    const result = await store.query(
      `SELECT ?p ?o WHERE { GRAPH <did:dkg:context-graph:${CONTEXT_GRAPH}/_meta> { <${subGraph}> ?p ?o } }`,
    );
    const rows = result.type === 'bindings' ? result.bindings : [];
    expect(rows.filter((row) => row['p'] === 'http://dkg.io/ontology/createdBy').map((row) => row['o']))
      .toEqual(['did:dkg:agent:0x1111111111111111111111111111111111111111']);
    expect(rows.filter((row) => row['p'] === 'http://dkg.io/ontology/createdAt')).toHaveLength(1);
    // The rows of the one registration, once: the repeated publish found it complete.
    expect(dirty.filter((quad) => quad.subject === subGraph)).toHaveLength(rows.length);
  });

  it('ignores empty broadcast with no UAL', async () => {
    const { store, handler } = createHandler();

    const countBefore = await store.countQuads(`did:dkg:context-graph:${CONTEXT_GRAPH}`);

    const data = encodePublishRequest({
      ual: '',
      nquads: new Uint8Array(0),
      contextGraphId: CONTEXT_GRAPH,
      kas: [],
      publisherIdentity: new Uint8Array(32),
      publisherAddress: '0x1111111111111111111111111111111111111111',
      startKAId: 0,
      endKAId: 0,
      chainId: 'mock:31337',
      publisherSignatureR: new Uint8Array(0),
      publisherSignatureVs: new Uint8Array(0),
    });

    await handler.handlePublishMessage(data, CONTEXT_GRAPH);

    const countAfter = await store.countQuads(`did:dkg:context-graph:${CONTEXT_GRAPH}`);
    expect(countAfter).toBe(countBefore);
  });

  it('rejects gossip when contextGraphId mismatches topic', async () => {
    const { store, handler } = createHandler();

    const countBefore = await store.countQuads(`did:dkg:context-graph:${CONTEXT_GRAPH}`);

    const data = makePublishMessage({
      contextGraphId: 'wrong-contextGraph',
      nquads: '<http://example.org/s> <http://example.org/p> <http://example.org/o> .',
    });

    await handler.handlePublishMessage(data, CONTEXT_GRAPH);

    const countAfter = await store.countQuads(`did:dkg:context-graph:${CONTEXT_GRAPH}`);
    expect(countAfter).toBe(countBefore);
  });

  it('handles duplicate gossip replay (same UAL) without breaking and without double-inserting quads', async () => {
    const { store, handler } = createHandler();

    const entity = 'did:dkg:test:replay-entity';
    const nquads = `<${entity}> <http://schema.org/name> "Replay" .`;
    const kas = [{ tokenId: 1, rootEntity: entity, privateMerkleRoot: new Uint8Array(0), privateTripleCount: 0 }];

    const data = makePublishMessage({
      ual: 'did:dkg:mock:31337/0x1/1',
      contextGraphId: CONTEXT_GRAPH,
      nquads,
      kas,
    });

    await handler.handlePublishMessage(data, CONTEXT_GRAPH);

    const graphUri = `did:dkg:context-graph:${CONTEXT_GRAPH}`;
    const firstResult = await store.query(
      `SELECT ?s WHERE { GRAPH <${graphUri}> { ?s <http://schema.org/name> ?o } }`,
    );
    const firstBindings = firstResult.type === 'bindings' ? firstResult.bindings : [];
    expect(firstBindings.length).toBeGreaterThan(0);

    // Snapshot the graph's quad count before the replay so we can assert
    // the second delivery is *actually* a no-op on the store — not just
    // that it returned without throwing. A regression where dedup stops
    // firing (duplicate UAL still re-inserts) would otherwise slip past
    // a `.resolves.not.toThrow()` assertion unnoticed.
    const countBefore = await store.countQuads(graphUri);

    await expect(handler.handlePublishMessage(data, CONTEXT_GRAPH)).resolves.not.toThrow();

    const countAfter = await store.countQuads(graphUri);
    expect(
      countAfter,
      'replay of identical gossip UAL must not add any quads to the data graph',
    ).toBe(countBefore);
  });

  it('does NOT persist tentative _meta for the agents registry CG (#1233 — agents/_meta bloat)', async () => {
    const { store, handler } = createHandler();
    const agentsCg = SYSTEM_CONTEXT_GRAPHS.AGENTS;
    const entity = 'did:dkg:agent:0x1111111111111111111111111111111111111111';

    const data = makePublishMessage({
      ual: 'did:dkg:mock:31337/0x1/t-session-1',
      contextGraphId: agentsCg,
      nquads: `<${entity}> <http://schema.org/name> "Agent" .`,
      kas: [{ tokenId: 1, rootEntity: entity, privateMerkleRoot: new Uint8Array(0), privateTripleCount: 0 }],
    });

    await handler.handlePublishMessage(data, agentsCg);

    // The profile data is still stored in the agents DATA graph...
    const dataCount = await store.countQuads(`did:dkg:context-graph:${agentsCg}`);
    expect(dataCount, 'agent profile data must still land in the data graph').toBeGreaterThan(0);

    // ...but NO per-publish tentative tracking record lands in agents/_meta.
    // That record has no consumer (the registry is served from the data graph)
    // and a fresh one per peer heartbeat is what grows agents/_meta unbounded.
    const metaCount = await store.countQuads(`did:dkg:context-graph:${agentsCg}/_meta`);
    expect(metaCount, 'agents/_meta must not accumulate per-publish tentative records').toBe(0);
  });

  describe('an update of an agent profile', () => {
    const agentsCg = SYSTEM_CONTEXT_GRAPHS.AGENTS;
    const agentsGraph = `did:dkg:context-graph:${agentsCg}`;
    const wallet = '0x1111111111111111111111111111111111111111';
    const subject = `did:dkg:agent:${wallet}`;
    const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1_000).toISOString();

    function profileMessage(peerId: string, lastSeen: string, extra: { name?: string } = {}): Uint8Array {
      const { quads, rootEntity } = buildAgentProfile({
        peerId,
        name: extra.name ?? 'Agent',
        skills: [],
        agentAddress: wallet,
        lastSeen,
        relayAddress: `/dns4/relay-of-${peerId}/tcp/9090`,
      });
      return makePublishMessage({
        ual: `did:dkg:mock:31337/0x1/${lastSeen}`,
        contextGraphId: agentsCg,
        nquads: quads
          .map((quad) => `<${quad.subject}> <${quad.predicate}> ${quad.object.startsWith('"') ? quad.object : `<${quad.object}>`} .`)
          .join('\n'),
        kas: [{ tokenId: 1, rootEntity, privateMerkleRoot: new Uint8Array(0), privateTripleCount: 0 }],
      });
    }

    async function values(store: OxigraphStore, predicate: string): Promise<string[]> {
      const result = await store.query(
        `SELECT ?o WHERE { GRAPH <${agentsGraph}> { <${subject}> <https://dkg.network/ontology#${predicate}> ?o } } ORDER BY ?o`,
      );
      return result.type === 'bindings' ? result.bindings.map((row) => row['o']!) : [];
    }

    it('of a known agent reaches the store and dates its peer, instead of being dropped as a replay', async () => {
      const { store, handler } = createHandler();
      const later = secondsAgo(1);
      await handler.handlePublishMessage(profileMessage('peer-1', secondsAgo(86_000)), agentsCg, undefined, 'peer-1');
      expect(await values(store, 'peerId')).toEqual(['"peer-1"']);

      await handler.handlePublishMessage(profileMessage('peer-1', later), agentsCg, undefined, 'peer-1');
      expect(await values(store, 'datedPeer')).toEqual([`"peer-1 ${later}"`]);
      expect(await values(store, 'lastSeen')).toEqual([`"${later}"`]);
      expect(await store.countQuads(`${agentsGraph}/_meta`)).toBe(0);
    });

    it('from a peer the known agent does not list is not stored', async () => {
      const { store, handler } = createHandler();
      const seen = secondsAgo(60);
      await handler.handlePublishMessage(profileMessage('peer-1', seen), agentsCg, undefined, 'peer-1');
      await handler.handlePublishMessage(profileMessage('peer-2', secondsAgo(1)), agentsCg, undefined, 'peer-2');
      expect(await values(store, 'peerId')).toEqual(['"peer-1"']);
      expect(await values(store, 'lastSeen')).toEqual([`"${seen}"`]);
      expect(await values(store, 'relayAddress')).toEqual(['"/dns4/relay-of-peer-1/tcp/9090"']);
    });

    it('brings a heartbeat of the same peer in without growing the subject', async () => {
      const { store, handler } = createHandler();
      await handler.handlePublishMessage(profileMessage('peer-1', secondsAgo(86_000)), agentsCg, undefined, 'peer-1');
      const first = await store.countQuads(agentsGraph);
      const latest = secondsAgo(1);
      for (const seen of [secondsAgo(60_000), secondsAgo(30_000), latest]) {
        await new Promise((resolve) => setTimeout(resolve, 2));
        await handler.handlePublishMessage(profileMessage('peer-1', seen), agentsCg, undefined, 'peer-1');
      }
      expect(await values(store, 'lastSeen')).toEqual([`"${latest}"`]);
      expect(await values(store, 'datedPeer')).toEqual([`"peer-1 ${latest}"`]);
      expect(await store.countQuads(agentsGraph)).toBe(first);
    });

    it('that is older changes nothing', async () => {
      const { store, handler } = createHandler();
      const newest = secondsAgo(1);
      await handler.handlePublishMessage(profileMessage('peer-1', newest), agentsCg, undefined, 'peer-1');
      await handler.handlePublishMessage(profileMessage('peer-1', secondsAgo(600)), agentsCg, undefined, 'peer-1');
      expect(await values(store, 'lastSeen')).toEqual([`"${newest}"`]);
      expect(await values(store, 'datedPeer')).toEqual([`"peer-1 ${newest}"`]);
    });

    it('from another peer than the one it names is not stored', async () => {
      const { store, handler } = createHandler();
      await handler.handlePublishMessage(profileMessage('peer-1', secondsAgo(60)), agentsCg, undefined, 'peer-1');
      await handler.handlePublishMessage(profileMessage('peer-2', secondsAgo(1)), agentsCg, undefined, 'peer-other');
      expect(await values(store, 'peerId')).toEqual(['"peer-1"']);

      const fresh = createHandler();
      await fresh.handler.handlePublishMessage(profileMessage('peer-2', secondsAgo(1)), agentsCg, undefined, 'peer-other');
      expect(await fresh.store.countQuads(agentsGraph)).toBe(0);
    });

    it('stored nothing to mark when it is not newer', async () => {
      const marked: unknown[] = [];
      const store = new OxigraphStore();
      const handler = new GossipPublishHandler(store, undefined, new Map(), {
        contextGraphExists: async () => false,
        getContextGraphOwner: async () => null,
        setContextGraphSubscription: () => {},
        recordDiscoveredContextGraph: () => {},
        markCgMetaDirtyFromQuads: (quads) => { marked.push(quads); },
      });
      const message = profileMessage('peer-1', secondsAgo(1));
      await handler.handlePublishMessage(message, agentsCg, undefined, 'peer-1');
      expect(marked).toHaveLength(1);
      await handler.handlePublishMessage(message, agentsCg, undefined, 'peer-1');
      expect(marked).toHaveLength(1);
    });
  });

  it('keeps the replay rule for a known entity of an ordinary graph', async () => {
    const { store, handler } = createHandler();
    const entity = 'did:dkg:test:known-entity';
    const message = (name: string) => makePublishMessage({
      ual: 'did:dkg:mock:31337/0x1/9',
      contextGraphId: CONTEXT_GRAPH,
      nquads: `<${entity}> <http://schema.org/name> "${name}" .`,
      kas: [{ tokenId: 1, rootEntity: entity, privateMerkleRoot: new Uint8Array(0), privateTripleCount: 0 }],
    });
    await handler.handlePublishMessage(message('First'), CONTEXT_GRAPH);
    await handler.handlePublishMessage(message('Second'), CONTEXT_GRAPH);
    const result = await store.query(
      `SELECT ?o WHERE { GRAPH <did:dkg:context-graph:${CONTEXT_GRAPH}> { <${entity}> <http://schema.org/name> ?o } }`,
    );
    expect(result.type === 'bindings' ? result.bindings.map((row) => row['o']) : []).toEqual(['"First"']);
  });

  it('DOES persist tentative _meta for a non-registry data CG (control)', async () => {
    const { store, handler } = createHandler();
    const entity = 'did:dkg:test:meta-control-entity';

    const data = makePublishMessage({
      ual: 'did:dkg:mock:31337/0x1/1',
      contextGraphId: CONTEXT_GRAPH,
      nquads: `<${entity}> <http://schema.org/name> "Thing" .`,
      kas: [{ tokenId: 1, rootEntity: entity, privateMerkleRoot: new Uint8Array(0), privateTripleCount: 0 }],
    });

    await handler.handlePublishMessage(data, CONTEXT_GRAPH);

    const metaCount = await store.countQuads(`did:dkg:context-graph:${CONTEXT_GRAPH}/_meta`);
    expect(metaCount, 'non-registry CGs keep the tentative publish-tracking record').toBeGreaterThan(0);
  });

  it('inserts quads for UAL with empty kas (no structural validation)', async () => {
    const { store, handler } = createHandler();

    const data = makePublishMessage({
      ual: 'did:dkg:mock:31337/0x1/1',
      contextGraphId: CONTEXT_GRAPH,
      nquads: '<http://example.org/s> <http://example.org/p> <http://example.org/o> .',
      kas: [],
    });

    await handler.handlePublishMessage(data, CONTEXT_GRAPH);

    const result = await store.query(
      `SELECT ?s WHERE { GRAPH <did:dkg:context-graph:${CONTEXT_GRAPH}> { ?s ?p ?o . FILTER(?s = <http://example.org/s>) } }`,
    );
    const bindings = result.type === 'bindings' ? result.bindings : [];
    expect(bindings.length).toBeGreaterThan(0);
  });

  it('inserts validated ontology definitions without activating a member subscription', async () => {
    const { store, handler, subscriptions } = createHandler();
    const id = 'ontology-discovery-only';
    const data = makePublishMessage({
      contextGraphId: SYSTEM_CONTEXT_GRAPHS.ONTOLOGY,
      nquads: [
        `<did:dkg:context-graph:${id}> <${DKG_ONTOLOGY.RDF_TYPE}> <${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}> <did:dkg:context-graph:${SYSTEM_CONTEXT_GRAPHS.ONTOLOGY}> .`,
        `<did:dkg:context-graph:${id}> <${DKG_ONTOLOGY.SCHEMA_NAME}> "Ontology Discovery Only" <did:dkg:context-graph:${SYSTEM_CONTEXT_GRAPHS.ONTOLOGY}> .`,
      ].join('\n'),
    });

    await handler.handlePublishMessage(data, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);

    expect(subscriptions.get(id)).toMatchObject({
      name: 'Ontology Discovery Only',
      subscribed: false,
      synced: false,
      metaSynced: false,
    });

    const inserted = await store.query(`
      ASK WHERE {
        GRAPH <did:dkg:context-graph:${SYSTEM_CONTEXT_GRAPHS.ONTOLOGY}> {
          <did:dkg:context-graph:${id}>
            <${DKG_ONTOLOGY.RDF_TYPE}>
            <${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}> .
        }
      }
    `);
    expect(inserted).toEqual({ type: 'boolean', value: true });
  });

  it('does not catalogue ontology rows that lack a ContextGraph definition', async () => {
    const { handler, subscriptions } = createHandler();
    const id = 'ontology-name-only';
    const data = makePublishMessage({
      contextGraphId: SYSTEM_CONTEXT_GRAPHS.ONTOLOGY,
      nquads: [
        `<did:dkg:context-graph:${id}> <${DKG_ONTOLOGY.SCHEMA_NAME}> "Not A Definition" <did:dkg:context-graph:${SYSTEM_CONTEXT_GRAPHS.ONTOLOGY}> .`,
        `<did:dkg:context-graph:${id}> <${DKG_ONTOLOGY.RDF_TYPE}> <http://schema.org/Thing> <did:dkg:context-graph:${SYSTEM_CONTEXT_GRAPHS.ONTOLOGY}> .`,
      ].join('\n'),
    });

    await handler.handlePublishMessage(data, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);

    expect(subscriptions.has(id)).toBe(false);
  });

  it('keeps legacy subscription-map fallback when setContextGraphSubscription is omitted', async () => {
    const store = new OxigraphStore();
    const subscriptions = new Map<string, ContextGraphSub>();
    const handler = new GossipPublishHandler(
      store,
      undefined,
      subscriptions,
      {
        contextGraphExists: async () => false,
        getContextGraphOwner: async () => null,
      },
    );

    const id = 'legacy-callback-discovery';
    const data = makePublishMessage({
      contextGraphId: SYSTEM_CONTEXT_GRAPHS.ONTOLOGY,
      nquads: [
        `<did:dkg:context-graph:${id}> <${DKG_ONTOLOGY.RDF_TYPE}> <${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}> <did:dkg:context-graph:${SYSTEM_CONTEXT_GRAPHS.ONTOLOGY}> .`,
        `<did:dkg:context-graph:${id}> <${DKG_ONTOLOGY.SCHEMA_NAME}> "Legacy Callback Discovery" <did:dkg:context-graph:${SYSTEM_CONTEXT_GRAPHS.ONTOLOGY}> .`,
      ].join('\n'),
    });

    await handler.handlePublishMessage(data, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);

    expect(subscriptions.get(id)).toMatchObject({
      name: 'Legacy Callback Discovery',
      subscribed: false,
      synced: false,
      metaSynced: false,
    });
  });

  it('requires the invalidating subscription setter for agent-backed handlers', () => {
    const store = new OxigraphStore();
    const subscriptions = new Map<string, ContextGraphSub>();

    expect(() => new GossipPublishHandler(
      store,
      undefined,
      subscriptions,
      {
        contextGraphExists: async () => false,
        getContextGraphOwner: async () => null,
      },
      { requireContextGraphSubscriptionSetter: true },
    )).toThrow('requires setContextGraphSubscription');
  });

  it('rejects forged ontology policy approvals from non-owners', async () => {
    const { store, handler } = createHandler(undefined, {
      getContextGraphOwner: async (id) => id === 'ops-policy' ? 'did:dkg:agent:0x1111111111111111111111111111111111111111' : null,
    });

    const data = makePublishMessage({
      contextGraphId: SYSTEM_CONTEXT_GRAPHS.ONTOLOGY,
      nquads: [
        '<did:dkg:policy-binding:ops-policy:incident-review:default:1> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <https://dkg.network/ontology#PolicyBinding> <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:1> <https://dkg.network/ontology#appliesToContextGraph> <did:dkg:context-graph:ops-policy> <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:1> <https://schema.org/name> "incident-review" <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:1> <https://dkg.network/ontology#activePolicy> <did:dkg:policy:ops-policy:sha256-fake> <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:1> <https://dkg.network/ontology#approvedBy> <did:dkg:agent:0x2222222222222222222222222222222222222222> <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:1> <https://dkg.network/ontology#approvedAt> "2026-03-24T00:00:00.000Z" <did:dkg:context-graph:ontology> .',
      ].join('\n'),
    });

    await handler.handlePublishMessage(data, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);

    const result = await store.query(
      `SELECT ?binding WHERE { GRAPH <did:dkg:context-graph:${SYSTEM_CONTEXT_GRAPHS.ONTOLOGY}> { ?binding <${DKG_ONTOLOGY.DKG_ACTIVE_POLICY}> ?policy } }`,
    );
    const bindings = result.type === 'bindings' ? result.bindings : [];
    expect(bindings).toHaveLength(0);
  });

  it('rejects ontology policy approvals that omit approvedBy', async () => {
    const { store, handler } = createHandler(undefined, {
      getContextGraphOwner: async (id) => id === 'ops-policy' ? 'did:dkg:agent:0x1111111111111111111111111111111111111111' : null,
    });

    const data = makePublishMessage({
      contextGraphId: SYSTEM_CONTEXT_GRAPHS.ONTOLOGY,
      nquads: [
        '<did:dkg:policy-binding:ops-policy:incident-review:default:missing-approved-by> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <https://dkg.network/ontology#PolicyBinding> <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:missing-approved-by> <https://dkg.network/ontology#appliesToContextGraph> <did:dkg:context-graph:ops-policy> <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:missing-approved-by> <https://schema.org/name> "incident-review" <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:missing-approved-by> <https://dkg.network/ontology#activePolicy> <did:dkg:policy:ops-policy:sha256-missing-approved-by> <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:missing-approved-by> <https://dkg.network/ontology#approvedAt> "2026-03-24T00:00:00.000Z" <did:dkg:context-graph:ontology> .',
      ].join('\n'),
    });

    await handler.handlePublishMessage(data, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);

    const result = await store.query(
      `SELECT ?binding WHERE { GRAPH <did:dkg:context-graph:${SYSTEM_CONTEXT_GRAPHS.ONTOLOGY}> { ?binding <${DKG_ONTOLOGY.DKG_ACTIVE_POLICY}> <did:dkg:policy:ops-policy:sha256-missing-approved-by> } }`,
    );
    const bindings = result.type === 'bindings' ? result.bindings : [];
    expect(bindings).toHaveLength(0);
  });

  it('rejects ontology policy revocations that omit revokedBy', async () => {
    const { store, handler } = createHandler(undefined, {
      getContextGraphOwner: async (id) => id === 'ops-policy' ? 'did:dkg:agent:0x1111111111111111111111111111111111111111' : null,
    });

    const data = makePublishMessage({
      contextGraphId: SYSTEM_CONTEXT_GRAPHS.ONTOLOGY,
      nquads: [
        '<did:dkg:policy-binding:ops-policy:incident-review:default:missing-revoked-by> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <https://dkg.network/ontology#PolicyBinding> <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:missing-revoked-by> <https://dkg.network/ontology#appliesToContextGraph> <did:dkg:context-graph:ops-policy> <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:missing-revoked-by> <https://schema.org/name> "incident-review" <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:missing-revoked-by> <https://dkg.network/ontology#activePolicy> <did:dkg:policy:ops-policy:sha256-missing-revoked-by> <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:missing-revoked-by> <https://dkg.network/ontology#approvedBy> <did:dkg:agent:0x1111111111111111111111111111111111111111> <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:missing-revoked-by> <https://dkg.network/ontology#approvedAt> "2026-03-24T00:00:00.000Z" <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:missing-revoked-by> <https://dkg.network/ontology#revokedAt> "2026-03-25T00:00:00.000Z" <did:dkg:context-graph:ontology> .',
      ].join('\n'),
    });

    await handler.handlePublishMessage(data, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);

    const result = await store.query(
      `SELECT ?binding WHERE { GRAPH <did:dkg:context-graph:${SYSTEM_CONTEXT_GRAPHS.ONTOLOGY}> { ?binding <${DKG_ONTOLOGY.DKG_ACTIVE_POLICY}> <did:dkg:policy:ops-policy:sha256-missing-revoked-by> } }`,
    );
    const bindings = result.type === 'bindings' ? result.bindings : [];
    expect(bindings).toHaveLength(0);
  });

  it('accepts ontology policy approvals from the current contextGraph owner', async () => {
    const { store, handler } = createHandler(undefined, {
      getContextGraphOwner: async (id) => id === 'ops-policy' ? 'did:dkg:agent:0x1111111111111111111111111111111111111111' : null,
    });

    const data = makePublishMessage({
      contextGraphId: SYSTEM_CONTEXT_GRAPHS.ONTOLOGY,
      nquads: [
        '<did:dkg:policy-binding:ops-policy:incident-review:default:1> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <https://dkg.network/ontology#PolicyBinding> <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:1> <https://dkg.network/ontology#appliesToContextGraph> <did:dkg:context-graph:ops-policy> <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:1> <https://schema.org/name> "incident-review" <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:1> <https://dkg.network/ontology#activePolicy> <did:dkg:policy:ops-policy:sha256-real> <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:1> <https://dkg.network/ontology#approvedBy> <did:dkg:agent:0x1111111111111111111111111111111111111111> <did:dkg:context-graph:ontology> .',
        '<did:dkg:policy-binding:ops-policy:incident-review:default:1> <https://dkg.network/ontology#approvedAt> "2026-03-24T00:00:00.000Z" <did:dkg:context-graph:ontology> .',
      ].join('\n'),
    });

    await handler.handlePublishMessage(data, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);

    const result = await store.query(
      `SELECT ?binding WHERE { GRAPH <did:dkg:context-graph:${SYSTEM_CONTEXT_GRAPHS.ONTOLOGY}> { ?binding <${DKG_ONTOLOGY.DKG_ACTIVE_POLICY}> <did:dkg:policy:ops-policy:sha256-real> } }`,
    );
    const bindings = result.type === 'bindings' ? result.bindings : [];
    expect(bindings).toHaveLength(1);
  });
});
