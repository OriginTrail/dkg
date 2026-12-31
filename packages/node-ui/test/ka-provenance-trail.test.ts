// @vitest-environment happy-dom
//
// The provenance trail names who created, promoted and published an entity,
// and when, only where a record says so. The events are written by the real
// lifecycle writers and read through the node's scoped query engine, so a
// query whose graphs or predicates no writer emits fails here.
import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import {
  MemoryLayer,
  assertionLifecycleUri,
  assertionScopedGraphUri,
  buildAssertionPublishReceiptQuads,
  contextGraphAssertionUri,
  contextGraphLayerUri,
  contextGraphMetaUri,
  contextGraphSharedMemoryMetaUri,
} from '@origintrail-official/dkg-core';
import { OxigraphStore } from '../../storage/dist/index.js';
import { DKGQueryEngine } from '../../query/src/index.js';
import {
  generateAssertionCreatedMetadata,
  generateAssertionPromotedMetadata,
  generateGraphKnowledgeAssetMetadata,
  generateSubGraphRegistration,
} from '../../publisher/src/metadata.js';
import { invalidateQueryCache } from '../src/ui/api.js';
import { KADetailView, ProvenanceTrail } from '../src/ui/views/project/components.js';
import { AgentsContext, type AgentsData } from '../src/ui/hooks/useAgents.js';
import type { MemoryEntity } from '../src/ui/hooks/useMemoryEntities.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const CG = 'provenance-trail';
const ENTITY = 'urn:note:1';
const PROV = 'http://www.w3.org/ns/prov#';
const AGENT = 'http://dkg.io/ontology/agent/';
const KEEPER = '0x' + 'aa'.repeat(20); // the agent whose asset it is
const OTHER = '0x' + 'bb'.repeat(20);
const WRITER = 'urn:person:writer'; // whom the content credits: not an agent that acted
const NAMES = new Map([
  [`did:dkg:agent:${KEEPER}`, 'Keeper'],
  [`did:dkg:agent:${OTHER}`, 'Other'],
  ['did:dkg:agent:recorded', 'Recorded'],
  ['urn:agent:seeded', 'Seeded'],
  [WRITER, 'Writer'],
]);
const CREATED = '2026-06-01T08:00:00.000Z';
const PROMOTED = '2026-06-02T09:00:00.000Z';
const PUBLISHED = '2026-06-03T10:00:00.000Z';
const REOPENED = '2026-07-01T11:00:00.000Z';
const TX = '0x' + '11'.repeat(32);

interface Ka { cg?: string; sub?: string; author?: string; name?: string; number?: bigint; events?: boolean }
const coordinates = (ka: Ka) => ({
  contextGraphId: ka.cg ?? CG,
  agentAddress: ka.author ?? KEEPER,
  assertionName: ka.name ?? 'note',
  subGraphName: ka.sub,
});
const layerGraph = (ka: Ka, layer: MemoryLayer) =>
  contextGraphLayerUri(ka.cg ?? CG, layer, ka.author ?? KEEPER, ka.number ?? 1n, ka.sub);
const ualOf = (ka: Ka) => `did:dkg:hardhat:31337/${ka.author ?? KEEPER}/${ka.number ?? 1n}`;
const content = (graph: string, entity = ENTITY) => [
  { subject: entity, predicate: 'http://schema.org/name', object: '"Note"', graph },
  { subject: entity, predicate: `${PROV}wasAttributedTo`, object: WRITER, graph },
];
const options = (ka: Ka) => ({ provenanceEvents: ka.events ?? true });

let store: OxigraphStore;
async function create(ka: Ka = {}, at = CREATED, entity = ENTITY) {
  await store.insert(generateAssertionCreatedMetadata({
    ...coordinates(ka), timestamp: new Date(at), kaNumber: ka.number ?? 1n, reservedUal: ualOf(ka),
  }, options(ka)));
  await store.insert(content(layerGraph(ka, MemoryLayer.WorkingMemory), entity));
}
/** What a node stores for a share, its own or another node's: the content, and the asset's head with the share's id. */
async function storeShare(ka: Ka, shareOperationId: string, entity: string) {
  const graph = layerGraph(ka, MemoryLayer.SharedWorkingMemory);
  const head = { subject: `${ualOf(ka)}#dkg-swm-head`, graph: contextGraphSharedMemoryMetaUri(ka.cg ?? CG, ka.sub) };
  await store.deleteByPattern(head);
  await store.insert([
    { ...head, predicate: 'http://dkg.io/ontology/assertionGraph', object: graph },
    { ...head, predicate: 'http://dkg.io/ontology/shareOperationId', object: `"${shareOperationId}"` },
  ]);
  await store.dropGraph(graph);
  await store.insert(content(graph, entity));
}
/** What a node stores for a confirmed version, its own or another node's: the content and the asset's metadata. */
async function storeConfirmed(ka: Ka, version: number, entity: string) {
  const graph = layerGraph(ka, MemoryLayer.VerifiableMemory);
  await store.deleteByPattern({ subject: ualOf(ka), graph: contextGraphMetaUri(ka.cg ?? CG) });
  await store.insert(generateGraphKnowledgeAssetMetadata({
    contextGraphId: ka.cg ?? CG, ual: ualOf(ka), merkleRoot: new Uint8Array(32).fill(version), publisherPeerId: 'peer', accessPolicy: 'public', allowedPeers: [],
    timestamp: new Date(PUBLISHED), assertionVersion: version, authorAddress: ka.author ?? KEEPER, subGraphName: ka.sub, publicTripleCount: 2, privateTripleCount: 0, assertionGraph: graph,
  } as any, {
    status: 'confirmed',
    confirmation: { kind: 'transaction', provenance: { txHash: TX, blockNumber: 42, blockTimestamp: 0, publisherAddress: OTHER, batchId: ka.number ?? 1n, chainId: 'hardhat:31337' } },
  }));
  await store.dropGraph(graph);
  await store.insert(content(graph, entity));
}
async function promote(ka: Ka = {}, at = PROMOTED, entity = ENTITY) {
  const { insert, delete: stale } = generateAssertionPromotedMetadata({
    ...coordinates(ka), kaNumber: ka.number ?? 1n, shareOperationId: `share-${at}`, rootEntities: [], timestamp: new Date(at),
  }, options(ka));
  await store.delete(stale);
  await store.insert(insert);
  await store.dropGraph(layerGraph(ka, MemoryLayer.WorkingMemory));
  await storeShare(ka, `share-${at}`, entity);
}
/** The records a confirmed publish leaves: lifecycle, UAL metadata, named receipt. */
async function publish(ka: Ka = {}, entity = ENTITY) {
  const { contextGraphId, agentAddress, assertionName, subGraphName } = coordinates(ka);
  // The lifecycle rows a publish replaces, as buildNamedKaVmLifecycleMutation in the agent package writes
  // them. Written out here, because loading agent source would tie the UI's CI lane to that package.
  const lifecycle = { subject: assertionLifecycleUri(contextGraphId, agentAddress, assertionName, subGraphName), graph: contextGraphMetaUri(contextGraphId) };
  for (const [property, object] of [
    ['memoryLayer', `"${MemoryLayer.VerifiableMemory}"`], ['state', '"published"'],
    ['publishedUal', `"${ualOf(ka)}"`], ['assertionGraph', layerGraph(ka, MemoryLayer.VerifiableMemory)],
    ['vmCurrentAssertion', `"${'01'.repeat(32)}"`],
  ]) {
    const predicate = `http://dkg.io/ontology/${property}`;
    await store.deleteByPattern({ ...lifecycle, predicate });
    await store.insert([{ ...lifecycle, predicate, object }]);
  }
  await store.insert(buildAssertionPublishReceiptQuads({
    assertionUri: contextGraphAssertionUri(contextGraphId, agentAddress, assertionName, subGraphName),
    metaGraph: contextGraphMetaUri(contextGraphId), txHash: TX, blockNumber: 42n,
  }));
  await store.dropGraph(layerGraph(ka, MemoryLayer.SharedWorkingMemory));
  await storeConfirmed(ka, 1, entity);
}
/** Reopening for an edit clears the lifecycle's events and rows, except what it says about the
 *  published version, then creates a new draft. */
async function reopen(ka: Ka = {}, at = REOPENED) {
  const { contextGraphId, agentAddress, assertionName, subGraphName } = coordinates(ka);
  const life = assertionLifecycleUri(contextGraphId, agentAddress, assertionName, subGraphName);
  await store.update(`DELETE { GRAPH ?g { ?s ?p ?o } } WHERE { GRAPH ?g { ?s ?p ?o } FILTER(STRSTARTS(STR(?s), "${life}") && ?p != <http://dkg.io/ontology/vmCurrentAssertion>) }`);
  await create(ka, at);
}

const seeded = (rows: Record<string, string>): Partial<MemoryEntity> => ({
  properties: new Map(Object.entries(rows).filter(([p]) => p.endsWith('At')).map(([p, v]) => [AGENT + p, [v]])),
  connections: [
    { predicate: `${PROV}wasAttributedTo`, targetUri: WRITER, targetLabel: 'Writer' },
    ...Object.entries(rows).filter(([p]) => p.endsWith('By')).map(([p, v]) => ({ predicate: AGENT + p, targetUri: v, targetLabel: v })),
  ] as MemoryEntity['connections'],
});
const entityIn = (trustLevel: MemoryEntity['trustLevel'], over: Partial<MemoryEntity> = {}): MemoryEntity => ({
  uri: ENTITY, label: 'Note', types: ['http://schema.org/Note'], trustLevel, layers: new Set([trustLevel]), subGraphs: new Set(),
  ...seeded({}), ...over,
} as MemoryEntity);

const agents: AgentsData = {
  agents: new Map(), list: [], loading: false, openAgent: vi.fn(),
  get: uri => (NAMES.has(uri) ? { uri, name: NAMES.get(uri)!, kind: 'ai', color: '#64748b' } as any : undefined),
};

interface Step { title: string; at: string | null; by: string | null }
const CREATED_STEP = { title: 'Created in Working Memory', at: CREATED, by: 'Keeper' };
const PROMOTED_STEP = { title: 'Promoted to Shared Working Memory', at: PROMOTED, by: 'Keeper' };
/** A step the node has no usable record of: it happened, nothing more is claimed. */
const bare = (title: string): Step => ({ title, at: null, by: null });
const PUBLISHED_STEP = bare('Published to Verifiable Memory');

describe('ProvenanceTrail', () => {
  let root: Root;
  let container: HTMLDivElement;
  let fetchMock: ReturnType<typeof vi.fn>;
  let reading = 0; // questions that the store is answering

  beforeEach(() => {
    store = new OxigraphStore();
    invalidateQueryCache();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock = vi.fn(async (_url: unknown, init: RequestInit) => {
      const { sparql, ...scope } = JSON.parse(String(init.body));
      reading += 1;
      try {
        const { bindings } = await new DKGQueryEngine(store).query(sparql, scope);
        return Response.json({ result: { bindings } });
      } finally { reading -= 1; }
    });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    vi.unstubAllGlobals();
    await store.close();
  });

  const settle = async () => {
    for (let i = 0; i < 6; i++) await act(async () => {
      do await new Promise(r => setTimeout(r, 0)); while (reading > 0);
    });
  };
  const steps = (): Step[] => [...container.querySelectorAll('.v10-ka-event')].map(event => ({
    title: event.querySelector('.v10-ka-event-title')!.textContent!,
    at: event.querySelector('time')?.dateTime ?? null,
    by: event.querySelector('.v10-agent-chip-name')?.textContent ?? null,
  }));
  const trail = async (entity: MemoryEntity, contextGraphId = CG) => {
    await act(async () => {
      root.render(React.createElement(AgentsContext.Provider, { value: agents },
        React.createElement(ProvenanceTrail, { entity, contextGraphId })));
    });
    await settle();
    return steps();
  };

  it('shows when and by whom a shared asset was created and promoted', async () => {
    await create();
    await promote();
    expect(await trail(entityIn('shared'))).toEqual([PROMOTED_STEP, CREATED_STEP]);
  });

  it('shows the created step of a draft', async () => {
    await create();
    expect(await trail(entityIn('working'))).toEqual([CREATED_STEP]);
  });

  it('claims no publish time or publisher: the records hold a receive time and the author', async () => {
    await create();
    await promote();
    await publish();
    expect(await trail(entityIn('verified'))).toEqual([PUBLISHED_STEP, PROMOTED_STEP, CREATED_STEP]);
  });

  it('still shows the steps of a shared copy after its asset was published', async () => {
    await create();
    await promote();
    await publish();
    await store.insert(content(layerGraph({}, MemoryLayer.SharedWorkingMemory)));
    expect(await trail(entityIn('shared'))).toEqual([PROMOTED_STEP, CREATED_STEP]);
  });

  it('names nobody for a step without an event, not even the author the content credits', async () => {
    await create({ events: false });
    await promote({ events: false });
    await publish();
    expect(await trail(entityIn('verified')))
      .toEqual([PUBLISHED_STEP, bare(PROMOTED_STEP.title), bare(CREATED_STEP.title)]);
  });

  it('shows the step that has an event and leaves the other bare', async () => {
    await create({ events: false });
    await promote();
    expect(await trail(entityIn('shared'))).toEqual([PROMOTED_STEP, bare(CREATED_STEP.title)]);
  });

  it('prefers what the entity itself states about a step, without mixing in the record', async () => {
    await create();
    await promote();
    await publish();
    const at = '2026-05-05T05:05:00.000Z';
    expect(await trail(entityIn('verified', seeded({ promotedBy: 'urn:agent:seeded', publishedBy: 'urn:agent:seeded', publishedAt: at })))).toEqual([
      { ...PUBLISHED_STEP, at, by: 'Seeded' },
      { ...PROMOTED_STEP, at: null, by: 'Seeded' },
      CREATED_STEP,
    ]);
    expect(await trail(entityIn('verified', seeded({ promotedAt: at })))).toEqual([PUBLISHED_STEP, { ...PROMOTED_STEP, at, by: null }, CREATED_STEP]);
  });

  it('prefers the agent an older event names over the asset’s', async () => {
    await create();
    await store.update(`INSERT { GRAPH ?g { ?event <${PROV}wasAssociatedWith> <did:dkg:agent:recorded> } } WHERE { GRAPH ?g { ?event <${PROV}generated> ?life } }`);
    expect(await trail(entityIn('working'))).toEqual([{ ...CREATED_STEP, by: 'Recorded' }]);
  });

  it('shows the latest promotion when an asset was shared more than once', async () => {
    await create();
    await promote();
    await promote({}, REOPENED);
    expect(await trail(entityIn('shared'))).toEqual([{ ...PROMOTED_STEP, at: REOPENED }, CREATED_STEP]);
  });

  it('does not date the published version by a draft opened after it', async () => {
    await create();
    await promote();
    await publish();
    await reopen();
    const published = [PUBLISHED_STEP, bare(PROMOTED_STEP.title), bare(CREATED_STEP.title)];
    expect(await trail(entityIn('verified'))).toEqual(published);
    expect(await trail(entityIn('working'))).toEqual([{ ...CREATED_STEP, at: REOPENED }]);
    // Shared again but not published yet: the events still belong to the newer version.
    await promote({}, '2026-07-02T11:00:00.000Z');
    expect(await trail(entityIn('verified'))).toEqual(published);
  });

  it('does not date a newer version from another node by the events of the one made here', async () => {
    const [published, promoted, created] = [PUBLISHED_STEP, bare(PROMOTED_STEP.title), bare(CREATED_STEP.title)];
    await create();
    await promote();
    // Neither changes the lifecycle record here: it still names the first version, and so do its events.
    await storeShare({}, 'share-elsewhere', ENTITY);
    expect(await trail(entityIn('shared'))).toEqual([promoted, created]);
    await publish();
    expect(await trail(entityIn('verified'))).toEqual([published, PROMOTED_STEP, CREATED_STEP]);
    await storeShare({}, 'share-elsewhere', 'urn:note:added');
    expect(await trail(entityIn('shared', { uri: 'urn:note:added' }))).toEqual([promoted, created]);
    expect(await trail(entityIn('verified'))).toEqual([published, PROMOTED_STEP, CREATED_STEP]);
    await storeConfirmed({}, 2, ENTITY);
    expect(await trail(entityIn('verified'))).toEqual([published, promoted, created]);
  });

  it('does not date a newer version by another asset that has the older root', async () => {
    const twin = { name: 'twin', number: 2n };
    for (const [ka, entity] of [[{}, ENTITY], [twin, 'urn:note:twin']] as const) {
      await create(ka, CREATED, entity);
      await promote(ka, PROMOTED, entity);
      await publish(ka, entity);
    }
    await storeConfirmed({}, 2, 'urn:note:added');
    expect(await trail(entityIn('verified', { uri: 'urn:note:added' }))).toEqual([PUBLISHED_STEP, bare(PROMOTED_STEP.title), bare(CREATED_STEP.title)]);
    expect(await trail(entityIn('verified', { uri: 'urn:note:twin' }))).toEqual([PUBLISHED_STEP, PROMOTED_STEP, CREATED_STEP]);
  });

  it.each([
    ['shared', 'shareOperationId', [PROMOTED_STEP, CREATED_STEP]],
    ['verified', 'vmCurrentAssertion', [PUBLISHED_STEP, PROMOTED_STEP, CREATED_STEP]],
  ] as const)('dates a %s asset only by a record that names its version', async (trust, property, dated) => {
    await create();
    await promote();
    if (trust === 'verified') await publish();
    expect(await trail(entityIn(trust))).toEqual(dated);
    await store.deleteByPattern({ subject: assertionLifecycleUri(CG, KEEPER, 'note'), predicate: `http://dkg.io/ontology/${property}` });
    expect(await trail(entityIn(trust))).toEqual(dated.map(step => bare(step.title)));
  });

  it('reads the records of an asset in a sub-graph in every layer', async () => {
    const ka = { sub: 'research' };
    await store.insert(generateSubGraphRegistration({ contextGraphId: CG, subGraphName: 'research', createdBy: KEEPER, timestamp: new Date(CREATED) }));
    await create(ka);
    expect(await trail(entityIn('working'))).toEqual([CREATED_STEP]);
    await promote(ka);
    expect(await trail(entityIn('shared'))).toEqual([PROMOTED_STEP, CREATED_STEP]);
    await publish(ka);
    expect(await trail(entityIn('verified'))).toEqual([PUBLISHED_STEP, PROMOTED_STEP, CREATED_STEP]);
  });

  it('reads the asset the entity is in, not its namesakes', async () => {
    await store.insert(generateSubGraphRegistration({ contextGraphId: CG, subGraphName: 'research', createdBy: KEEPER, timestamp: new Date(CREATED) }));
    await create({ sub: 'research', number: 2n });
    // The same number under another author, the same name at the root, and another context graph.
    await create({ author: OTHER, number: 2n }, REOPENED, 'urn:note:other');
    await create({ number: 3n }, REOPENED, 'urn:note:other');
    await create({ cg: `${CG}-2`, number: 2n }, REOPENED);
    expect(await trail(entityIn('working'))).toEqual([CREATED_STEP]);
  });

  it('does not take a sub-graph named like the author’s address for that author', async () => {
    await store.insert(generateSubGraphRegistration({ contextGraphId: CG, subGraphName: KEEPER, createdBy: OTHER, timestamp: new Date(CREATED) }));
    await create({ events: false });
    await create({ sub: KEEPER, author: OTHER }, REOPENED, 'urn:note:other');
    expect(await trail(entityIn('working'))).toEqual([bare(CREATED_STEP.title)]);
    expect(await trail(entityIn('working', { uri: 'urn:note:other' }))).toEqual([{ ...CREATED_STEP, at: REOPENED, by: 'Other' }]);
  });

  it('reads nothing from a lifecycle record that two assets share', async () => {
    // The record's URN joins sub-graph, author and name with colons, so these two assets get the same one.
    await create({ name: `${OTHER}:note` });
    await create({ sub: KEEPER, author: OTHER }, REOPENED, 'urn:note:other');
    expect(await trail(entityIn('working'))).toEqual([bare(CREATED_STEP.title)]);
  });

  it.each([CG, 'team/_named_graph/private'])('reads an asset of context graph %s whose content is in named graphs', async cg => {
    await create({ cg }, CREATED, 'urn:note:unnamed');
    for (const name of ['urn:graph:a', 'urn:graph:b']) {
      await store.insert(content(assertionScopedGraphUri(layerGraph({ cg }, MemoryLayer.WorkingMemory), name)));
    }
    expect(await trail(entityIn('working'), cg)).toEqual([CREATED_STEP]);
    expect(await trail(entityIn('working', { uri: 'urn:note:unnamed' }), cg)).toEqual([CREATED_STEP]);
  });

  it('claims nothing for an entity in so many graphs that another asset may hold it too', async () => {
    await create({}, CREATED, 'urn:note:unnamed');
    const named = (i: number) => content(assertionScopedGraphUri(layerGraph({}, MemoryLayer.WorkingMemory), `urn:graph:${i}`));
    await store.insert(Array.from({ length: 19 }, (_, i) => named(i)).flat());
    expect(await trail(entityIn('working'))).toEqual([CREATED_STEP]);
    await store.insert(named(19));
    expect(await trail(entityIn('working'))).toEqual([bare(CREATED_STEP.title)]);
  });

  it('reads a context graph whose id contains a slash, and a mixed-case author', async () => {
    const cg = `${OTHER}/project`;
    const author = '0x' + 'aA'.repeat(20);
    await create({ cg, author });
    await promote({ cg, author });
    expect(await trail(entityIn('shared'), cg)).toEqual([PROMOTED_STEP, CREATED_STEP]);
  });

  it('reads a draft stored by name because it has no asset number yet', async () => {
    await store.insert(generateAssertionCreatedMetadata({ ...coordinates({}), timestamp: new Date(CREATED) }));
    await store.insert(content(contextGraphAssertionUri(CG, KEEPER, 'note')));
    expect(await trail(entityIn('working'))).toEqual([CREATED_STEP]);
  });

  it('does not pick one of several assets that hold the entity', async () => {
    await create();
    await create({ name: 'second', number: 2n }, REOPENED);
    expect(await trail(entityIn('working'))).toEqual([bare(CREATED_STEP.title)]);
  });

  it('keeps the steps when the records cannot be read', async () => {
    fetchMock.mockImplementation(async () => new Response('boom', { status: 500 }));
    expect(await trail(entityIn('shared'))).toEqual([bare(PROMOTED_STEP.title), bare(CREATED_STEP.title)]);
  });

  it('asks nothing for an entity without a usable IRI', async () => {
    for (const uri of ['_:b0', 'urn:bad> }']) {
      expect(await trail(entityIn('working', { uri }))).toEqual([bare(CREATED_STEP.title)]);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('drops the times it showed when reading them again fails', async () => {
    await create();
    expect(await trail(entityIn('working'))).toEqual([CREATED_STEP]);
    await reopen();
    const respond = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async () => new Response('boom', { status: 500 }));
    expect(await trail(entityIn('working'))).toEqual([bare(CREATED_STEP.title)]);
    fetchMock.mockImplementation(respond);
    expect(await trail(entityIn('working'))).toEqual([{ ...CREATED_STEP, at: REOPENED }]);
  });

  it.each([
    ['another entity', CG, 'urn:note:2'],
    ['the same entity in another context graph', `${CG}-2`, ENTITY],
  ])('shows no times of the previous page while those of %s are loading', async (_case, cg, uri) => {
    await create();
    await create({ cg, name: 'second', number: 2n }, REOPENED, uri);
    expect(await trail(entityIn('working'))).toEqual([CREATED_STEP]);
    let answer!: () => void;
    const held = new Promise<void>(resolve => { answer = resolve; });
    const respond = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (...args) => { await held; return respond(...args); });
    expect(await trail(entityIn('working', { uri }), cg)).toEqual([bare(CREATED_STEP.title)]);
    answer();
    await settle();
    expect(steps()).toEqual([{ ...CREATED_STEP, at: REOPENED }]);
  });

  it('shows no times of the draft while those of the published version are loading', async () => {
    await create();
    await promote();
    await publish();
    await reopen();
    expect(await trail(entityIn('working'))).toEqual([{ ...CREATED_STEP, at: REOPENED }]);
    let answer!: () => void;
    const held = new Promise<void>(resolve => { answer = resolve; });
    const respond = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (...args) => { await held; return respond(...args); });
    expect(await trail(entityIn('verified'))).toEqual([PUBLISHED_STEP, bare(PROMOTED_STEP.title), bare(CREATED_STEP.title)]);
    answer();
    await settle();
    // The draft's events replaced those of the published version, so it stays without times.
    expect(steps()).toEqual([PUBLISHED_STEP, bare(PROMOTED_STEP.title), bare(CREATED_STEP.title)]);
  });

  it('reads again when the entity was reloaded after a promotion', async () => {
    await create();
    expect(await trail(entityIn('working'))).toEqual([CREATED_STEP]);
    await promote();
    expect(await trail(entityIn('shared'))).toEqual([PROMOTED_STEP, CREATED_STEP]);
    await promote({}, REOPENED);
    expect(await trail(entityIn('shared'))).toEqual([{ ...PROMOTED_STEP, at: REOPENED }, CREATED_STEP]);
  });

  it('is given the context graph by the detail view', async () => {
    await create();
    const entity = entityIn('working');
    await act(async () => {
      root.render(React.createElement(AgentsContext.Provider, { value: agents },
        React.createElement(KADetailView, {
          entity, allEntities: new Map([[entity.uri, entity]]), allTriples: [], onNavigate: vi.fn(), onClose: vi.fn(), contextGraphId: CG, onRefresh: vi.fn(),
        })));
    });
    await settle();
    expect(steps()).toEqual([CREATED_STEP]);
  });
});
