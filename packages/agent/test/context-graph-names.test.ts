// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKG_ONTOLOGY, SYSTEM_CONTEXT_GRAPHS, contextGraphDataGraphUri } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';

const OWNER = '0x00000000000000000000000000000000000000ab';
const OPERATOR = '0x00000000000000000000000000000000000000cd';
const OTHER = '0x00000000000000000000000000000000000000ff';
const PARENT = `${OWNER}/library`;
const CHILD = `${PARENT}/drafts`;
/** The same ids with the address in other letters: other ids for the store, and for the rule. */
const inCapitals = (id: string) => id.replace(OWNER, `0x${OWNER.slice(2).toUpperCase()}`);
const MARKER_CLASS = 'urn:names:Class';
const SELECT = `SELECT ?s WHERE { ?s a <${MARKER_CLASS}> }`;
const SELECT_NAMED = `SELECT ?s WHERE { GRAPH ?g { ?s a <${MARKER_CLASS}> } }`;

type Internals = {
  contextGraphSubscriptionDormancyById: Map<string, string>;
  localAgents: Map<string, { agentAddress: string; name: string }>;
  defaultAgentAddress?: string;
};

describe('the context graph that owns a stored name', () => {
  let agent: DKGAgent | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (agent) {
      await agent.stop();
      await agent.store.close();
    }
    agent = undefined;
  });

  async function start(): Promise<DKGAgent> {
    const created = await DKGAgent.create({ name: 'ContextGraphNames', chainAdapter: new MockChainAdapter(), store: new OxigraphStore() });
    agent = created;
    vi.spyOn(created, 'peerId', 'get').mockReturnValue('peer-context-graph-names');
    created.gossip = {
      subscribe: vi.fn(), unsubscribe: vi.fn(), onMessage: vi.fn(), offMessage: vi.fn(), publish: vi.fn(async () => undefined),
    } as unknown as DKGAgent['gossip'];
    const runtime = created as unknown as { rfc64PublicCatalogServiceV1: unknown };
    vi.spyOn(runtime, 'rfc64PublicCatalogServiceV1', 'get').mockReturnValue({ acceptedPolicySnapshot: () => null });
    return created;
  }

  const marker = (subject: string, graph: string) =>
    ({ subject, predicate: DKG_ONTOLOGY.RDF_TYPE, object: MARKER_CLASS, graph });

  const createPrivateAs = (node: DKGAgent, id: string, caller: string) => node.createContextGraph({
    id, name: 'Private graph', accessPolicy: 1, allowedAgents: [caller], callerAgentAddress: caller,
  });
  const createPrivate = (node: DKGAgent, id: string) => createPrivateAs(node, id, OWNER);

  /** A public context graph that an earlier version already kept, beside whatever is kept now. */
  async function keepPublic(node: DKGAgent, id: string): Promise<void> {
    const uri = contextGraphDataGraphUri(id);
    const ontology = contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);
    await node.store.insert([
      { subject: uri, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: ontology },
      { subject: uri, predicate: DKG_ONTOLOGY.SCHEMA_NAME, object: '"Public graph"', graph: ontology },
      { subject: uri, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"public"', graph: ontology },
    ]);
    node.setContextGraphSubscription(id, { name: 'Public graph', subscribed: true, synced: true, metaSynced: true });
  }

  /** A private context graph with its own records, which an earlier version created or joined here. */
  async function storePrivate(node: DKGAgent, id: string, member: string, kept = true): Promise<void> {
    const uri = contextGraphDataGraphUri(id);
    await node.store.insert([
      [DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DKG_CONTEXT_GRAPH], [DKG_ONTOLOGY.DKG_ACCESS_POLICY, '"private"'], [DKG_ONTOLOGY.DKG_ALLOWED_AGENT, `"${member}"`],
    ].map(([predicate, object]) => ({ subject: uri, predicate: predicate!, object: object!, graph: `${uri}/_meta` })));
    node.setContextGraphSubscription(id, { name: id, subscribed: kept, synced: true, metaSynced: true });
  }

  const childGraphs = [
    contextGraphDataGraphUri(CHILD),
    `${contextGraphDataGraphUri(CHILD)}/_shared_memory`,
    `${contextGraphDataGraphUri(CHILD)}/_private`,
  ];

  /** A kept private `<parent>/drafts` with marked data, and the kept public `<parent>`. */
  async function pair(): Promise<DKGAgent> {
    const node = await start();
    await createPrivate(node, CHILD);
    await keepPublic(node, PARENT);
    await node.store.insert([
      ...childGraphs.map((graph, index) => marker(`urn:names:child:${index}`, graph)),
      marker('urn:names:parent', contextGraphDataGraphUri(PARENT)),
      marker('urn:names:notes', `${contextGraphDataGraphUri(PARENT)}/notes`),
    ]);
    return node;
  }

  const read = async (node: DKGAgent, sparql: string, options: Record<string, unknown>) =>
    (await node.query(sparql, options)).bindings.map((row) => row.s).sort();

  describe('read through the query API', () => {
    const shapes: ReadonlyArray<readonly [string, string, Record<string, unknown>]> = [
      ['without a view', SELECT, {}],
      ['with shared memory', SELECT, { includeSharedMemory: true }],
      ['with private partitions', SELECT_NAMED, { includePrivate: true }],
      ['in every partition', SELECT_NAMED, { includeContextGraphPartitions: true }],
      ['naming the graph', `SELECT ?s WHERE { GRAPH <${contextGraphDataGraphUri(CHILD)}> { ?s a <${MARKER_CLASS}> } }`, {}],
      ['in the verifiable-memory view', SELECT, { view: 'verifiable-memory' }],
      ['in the shared-memory view', SELECT, { view: 'shared-working-memory' }],
    ];

    it.each(shapes)('answers nothing of the longer id through the shorter one, %s', async (_label, sparql, options) => {
      const node = await pair();
      // The data are there: the longer id answers its owner.
      await expect(read(node, SELECT, { contextGraphId: CHILD, callerAgentAddress: OWNER })).resolves.toEqual(['urn:names:child:0']);
      for (const callerAgentAddress of [OTHER, undefined]) {
        await expect(read(node, sparql, { ...options, contextGraphId: PARENT, subGraphName: 'drafts', callerAgentAddress })).resolves.toEqual([]);
      }
    });

    it('answers the denial a private graph gets, also as an access error', async () => {
      const node = await pair();
      const refusal = (options: Record<string, unknown>) => node.query(SELECT, { ...options, callerAgentAddress: OTHER, accessDenied: 'error' })
        .then(() => 'answered', (error: { name: string; code?: string; message: string }) => [error.name, error.code, error.message]);
      expect(await refusal({ contextGraphId: PARENT, subGraphName: 'drafts' })).toEqual(await refusal({ contextGraphId: CHILD }));
    });

    it('keeps the answers of the owner, of the shorter id and of its own sub-graphs', async () => {
      const node = await pair();
      await expect(read(node, SELECT, { contextGraphId: CHILD, callerAgentAddress: OWNER })).resolves.toEqual(['urn:names:child:0']);
      await expect(read(node, SELECT, { contextGraphId: PARENT, callerAgentAddress: OTHER })).resolves.toEqual(['urn:names:parent']);
      await expect(read(node, SELECT, { contextGraphId: PARENT, subGraphName: 'notes', callerAgentAddress: OTHER })).resolves.toEqual(['urn:names:notes']);
    });

    it.each(['a dormant', 'a left'])('keeps the names of %s graph with its data', async (state) => {
      const node = await pair();
      const joined = `${PARENT}/joined`;
      const uri = contextGraphDataGraphUri(joined);
      await node.store.insert([
        marker('urn:names:joined', uri),
        ...(state === 'a left' ? [{ subject: uri, predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, object: '"registered"', graph: `${uri}/_meta` }] : []),
      ]);
      const dormancy = (node as unknown as Internals).contextGraphSubscriptionDormancyById;
      dormancy.set(joined, state === 'a left' ? 'deactivated' : 'authorityUnavailable');
      await expect(read(node, SELECT, { contextGraphId: PARENT, subGraphName: 'joined', callerAgentAddress: OTHER })).resolves.toEqual([]);
      // Once a graph that was left has no data of its own any more, the name is free again.
      dormancy.set(joined, 'deactivated');
      await node.store.dropGraph(`${uri}/_meta`);
      await expect(read(node, SELECT, { contextGraphId: PARENT, subGraphName: 'joined', callerAgentAddress: OTHER })).resolves.toEqual(['urn:names:joined']);
    });

    it.each(shapes)('answers nothing of a graph that only the store declares, %s', async (_label, sparql, options) => {
      const node = await start();
      await keepPublic(node, PARENT);
      const uri = contextGraphDataGraphUri(CHILD);
      await node.store.insert([
        ...childGraphs.map((graph, index) => marker(`urn:names:child:${index}`, graph)),
        { subject: uri, predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, object: '"registered"', graph: `${uri}/_meta` },
      ]);
      await expect(read(node, sparql, { ...options, contextGraphId: PARENT, subGraphName: 'drafts', callerAgentAddress: OTHER })).resolves.toEqual([]);
    });

    it('reads a graph that only the store declares under its own policy', async () => {
      const node = await start();
      await keepPublic(node, PARENT);
      const uri = contextGraphDataGraphUri(CHILD);
      const fact = (predicate: string, object: string) => ({ subject: uri, predicate, object, graph: `${uri}/_meta` });
      await node.store.insert([
        marker('urn:names:child:0', uri),
        fact(DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DKG_CONTEXT_GRAPH), fact(DKG_ONTOLOGY.DKG_ACCESS_POLICY, '"private"'),
        fact(DKG_ONTOLOGY.DKG_ALLOWED_AGENT, `"${OWNER}"`),
      ]);
      await expect(read(node, SELECT, { contextGraphId: CHILD, callerAgentAddress: OTHER })).resolves.toEqual([]);
      await expect(read(node, SELECT, { contextGraphId: CHILD, callerAgentAddress: OWNER })).resolves.toEqual(['urn:names:child:0']);
    });

    it('looks the declaration of a sub-graph name up once, and sees a graph that is kept later', async () => {
      const node = await start();
      await keepPublic(node, PARENT);
      await node.store.insert([marker('urn:names:notes', `${contextGraphDataGraphUri(PARENT)}/notes`)]);
      const query = vi.spyOn(node.store, 'query');
      const lookUps = () => query.mock.calls.filter(([, options]) => options?.source === 'agent.subGraphClassification.knownContextGraph').length;
      const readNotes = () => read(node, SELECT, { contextGraphId: PARENT, subGraphName: 'notes', callerAgentAddress: OTHER });
      for (let i = 0; i < 3; i += 1) await expect(readNotes()).resolves.toEqual(['urn:names:notes']);
      expect(lookUps()).toBe(1);
      node.setContextGraphSubscription(`${PARENT}/notes`, { name: 'Notes', subscribed: true, synced: true, metaSynced: true });
      await expect(readNotes()).resolves.toEqual([]);
      expect(lookUps()).toBe(1);
    });

    it('takes the address in other letters for another id, as the store does', async () => {
      const node = await pair();
      const capitals = inCapitals(PARENT);
      expect(capitals).not.toBe(PARENT);
      await keepPublic(node, capitals);
      await node.store.insert([marker('urn:names:capitals', contextGraphDataGraphUri(`${capitals}/drafts`))]);
      await expect(read(node, SELECT, { contextGraphId: capitals, subGraphName: 'drafts', callerAgentAddress: OTHER })).resolves.toEqual(['urn:names:capitals']);
      await expect(read(node, SELECT, { contextGraphId: PARENT, subGraphName: 'drafts', callerAgentAddress: OTHER })).resolves.toEqual([]);
    });
  });

  it('starts again with both graphs of a saved pair, created or followed, and deletes neither', async () => {
    const node = await start();
    const followed = ['library', 'library/drafts'];
    const saved = [PARENT, CHILD, ...followed].map(id => ({ id, name: id, subscribed: true, synced: true, metaSynced: true, syncScoped: true }));
    const remove = vi.fn(async () => undefined);
    const config = (node as unknown as { config: Record<string, unknown> }).config;
    config.contextGraphSubscriptionStore = { loadAll: async () => saved, save: async () => undefined, delete: remove };
    config.contextGraphMembershipStore = {
      loadAll: async () => [PARENT, CHILD].map(contextGraphId => ({
        contextGraphId, principalType: 'agent', principalId: OWNER, status: 'active', source: 'local-create', updatedAt: 1 })),
      upsert: async () => undefined, delete: async () => undefined,
    };
    const authority = vi.spyOn(node, 'resolveContextGraphSubscriptionBootstrapAuthority');
    await node.rehydrateContextGraphSubscriptions();

    const asked = new Map(await Promise.all(authority.mock.calls.map(async ([id], i) =>
      [id, (await authority.mock.results[i]!.value as { reason: string }).reason] as const)));
    expect([...asked.keys()].sort()).toEqual(saved.map(({ id }) => id).sort());
    expect([...asked.values()]).not.toContain('context-graph-not-held');
    for (const { id } of saved) expect(node.keepsContextGraphLocally(id), id).toBe(true);
    expect(remove).not.toHaveBeenCalled();
  });

  describe('announced or left inside a registered graph on a Core', () => {
    const DATA = 'org/data';
    /** A Core with the registered public `org`, and marked content under the name of its sub-graph `data`. */
    async function startCore(): Promise<DKGAgent> {
      const node = await start();
      const chain = new MockChainAdapter('mock:31337', undefined, { initialContextGraphId: 60n });
      await chain.createOnChainContextGraph({ accessPolicy: 0, publishPolicy: 1, nameHash: ethers.id('org').toLowerCase() } as never);
      Object.assign(node as unknown as { chain: unknown; config: { nodeRole: string } }, { chain }).config.nodeRole = 'core';
      await keepPublic(node, 'org');
      node.setContextGraphSubscription('org', { ...node.getSubscribedContextGraphs().get('org')!, onChainId: '60' });
      await node.store.insert(['', '/_shared_memory'].map((part) => marker(`urn:names:data${part}`, `${contextGraphDataGraphUri(DATA)}${part}`)));
      return node;
    }
    const byId = { contextGraphId: DATA };
    const asSubGraph = { contextGraphId: 'org', subGraphName: 'data' };

    it.each([['left or only listed', false], ['followed as a member', true]])('is read under its own policy when it is private and %s', async (_label, kept) => {
      const node = await startCore();
      await storePrivate(node, DATA, OWNER, kept);
      for (const scope of [byId, asSubGraph]) for (const extra of [{}, { includeSharedMemory: true }]) {
        await expect(read(node, SELECT, { ...scope, ...extra, callerAgentAddress: OTHER })).resolves.toEqual([]);
      }
      await expect(read(node, SELECT, { ...byId, callerAgentAddress: OWNER })).resolves.toEqual(['urn:names:data']);
    });

    it('is read under its own policy as soon as its records arrive', async () => {
      const node = await startCore();
      node.setContextGraphSubscription(DATA, { name: DATA, subscribed: true, synced: false });
      await expect(read(node, SELECT, { ...asSubGraph, callerAgentAddress: OTHER })).resolves.toEqual(['urn:names:data']);
      await storePrivate(node, DATA, OWNER);
      for (const scope of [byId, asSubGraph]) await expect(read(node, SELECT, { ...scope, callerAgentAddress: OTHER })).resolves.toEqual([]);
    });

    it('is private with a list of members and no policy, and not with a public one', async () => {
      const node = await startCore();
      const uri = contextGraphDataGraphUri(DATA);
      const fact = (predicate: string, object: string) => ({ subject: uri, predicate, object, graph: `${uri}/_meta` });
      node.setContextGraphSubscription(DATA, { name: DATA, subscribed: false, synced: false });
      await node.store.insert([fact(DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DKG_CONTEXT_GRAPH), fact(DKG_ONTOLOGY.DKG_ALLOWED_AGENT, `"${OWNER}"`)]);
      await expect(read(node, SELECT, { ...asSubGraph, callerAgentAddress: OTHER })).resolves.toEqual([]);
      await node.store.insert([fact(DKG_ONTOLOGY.DKG_ACCESS_POLICY, '"public"')]);
      await expect(read(node, SELECT, { ...asSubGraph, callerAgentAddress: OTHER })).resolves.toEqual(['urn:names:data']);
    });

    it('changes nothing for the readers of the registered graph when only the public catalogue calls it private', async () => {
      const node = await startCore();
      const uri = contextGraphDataGraphUri(DATA);
      const catalogue = [contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY), contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.AGENTS), `${uri}/_catalog`];
      await node.store.insert(catalogue.flatMap((graph) => [
        { subject: uri, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph },
        { subject: uri, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"private"', graph },
      ]));
      node.setContextGraphSubscription(DATA, { name: DATA, subscribed: true, synced: false });
      for (const scope of [byId, asSubGraph]) await expect(read(node, SELECT, { ...scope, callerAgentAddress: OTHER })).resolves.toEqual(['urn:names:data']);
    });
  });

  describe('named as an id', () => {
    it('is read under the policy of the kept graph it lies in', async () => {
      const node = await start();
      await createPrivate(node, PARENT);
      await node.store.insert([marker('urn:names:notes', `${contextGraphDataGraphUri(PARENT)}/notes`)]);
      await expect(read(node, SELECT, { contextGraphId: `${PARENT}/notes`, callerAgentAddress: OWNER })).resolves.toEqual(['urn:names:notes']);
      await expect(read(node, SELECT, { contextGraphId: `${PARENT}/notes`, callerAgentAddress: OTHER })).resolves.toEqual([]);
    });

    it.each(['_private', `assertion/${OWNER}/plan`])('answers nothing for the part %s of a kept graph', async (part) => {
      const node = await start();
      await keepPublic(node, PARENT);
      await node.store.insert([marker('urn:names:part', `${contextGraphDataGraphUri(PARENT)}/${part}`)]);
      await expect(read(node, SELECT, { contextGraphId: `${PARENT}/${part}`, callerAgentAddress: OTHER })).resolves.toEqual([]);
    });
  });

  describe('created', () => {
    const createPublic = (node: DKGAgent, id: string, callerAgentAddress: string | undefined = OWNER) =>
      node.createContextGraph({ id, name: 'New graph', callerAgentAddress });

    it('is refused with the id of a sub-graph that a kept one has, and under it', async () => {
      const node = await start();
      await createPrivate(node, CHILD);
      await node.createSubGraph(CHILD, 'used');
      await node.store.insert([marker('urn:names:stored', `${contextGraphDataGraphUri(CHILD)}/stored/_shared_memory/x`)]);
      for (const id of [`${CHILD}/used`, `${CHILD}/used/deeper`, `${CHILD}/stored`]) {
        await expect(createPublic(node, id)).rejects.toThrow(`Context graph "${id}" already exists`);
        await expect(node.contextGraphExists(id)).resolves.toBe(false);
      }
    });

    it('is allowed beside, around and inside a kept one, and with the address in other letters', async () => {
      const node = await start();
      await createPrivate(node, CHILD);
      for (const id of [`${OWNER}/library-2`, `${OWNER}/drafts`, `${PARENT}/draft`, inCapitals(PARENT), PARENT, `${CHILD}/deeper`]) await createPublic(node, id);
      await node.store.insert(childGraphs.map((graph, index) => marker(`urn:names:child:${index}`, graph)));
      // The graph around it reads nothing of it, and can't have a sub-graph of that name.
      await expect(read(node, SELECT, { contextGraphId: PARENT, subGraphName: 'drafts', callerAgentAddress: OTHER })).resolves.toEqual([]);
      await expect(node.createSubGraph(PARENT, 'drafts')).rejects.toThrow('Invalid sub-graph name "drafts"');
    });

    it('is refused with the words that the names of a kept graph use, and its drafts stay its own', async () => {
      const node = await start();
      await createPrivate(node, PARENT);
      const draft = `${PARENT}/assertion/${OWNER}/plan`;
      await node.store.insert([marker('urn:names:draft', contextGraphDataGraphUri(draft))]);
      for (const id of [draft, `${PARENT}/assertion`, `${PARENT}/context`, `${PARENT}/context/7`, `${PARENT}/draft`, `${PARENT}/notes/assertion`]) {
        const isPart = id === draft || id.endsWith('/7');
        await expect(createPrivateAs(node, id, OWNER), id).rejects.toThrow(isPart ? `"${id}" has the form of a draft` : `Context graph "${id}" already exists`);
        await expect(node.resolveContextGraphSubscriptionBootstrapAuthority(id), id).resolves.toMatchObject({ outcome: 'denied' });
      }
      // The words are whole segments.
      for (const id of [`${PARENT}/drafts`, `${PARENT}/contexts`]) await createPrivateAs(node, id, OWNER);
      await expect(read(node, SELECT, { contextGraphId: draft, callerAgentAddress: OTHER })).resolves.toEqual([]);
    });

    it.each([['the draft itself', `assertion/${OWNER}/plan`], ['the word before it', 'assertion'], ['a numbered part', 'context/7']])(
      'gives no way into a graph that is created later, with the id of %s', async (_label, path) => {
        const node = await start();
        await storePrivate(node, `library/${path}`, OTHER);
        await createPrivate(node, 'library');
        const part = path === 'assertion' ? `assertion/${OWNER}/plan` : path;
        await node.store.insert([marker('urn:names:part', contextGraphDataGraphUri(`library/${part}`))]);
        const reads = [{ contextGraphId: `library/${part}` }, { contextGraphId: `library/${path}` }];
        if (path === 'assertion') reads.push({ contextGraphId: 'library/assertion', subGraphName: OWNER } as never);
        for (const scope of reads) await expect(read(node, SELECT, { ...scope, callerAgentAddress: OTHER })).resolves.toEqual([]);
      });

    it('is refused with an id that has the form of a draft or a numbered part, also when nothing is around it', async () => {
      const node = await start();
      for (const id of [`acme/assertion/${OWNER}/plan`, 'acme/context/2024', 'acme/context/2024/notes']) {
        await expect(createPublic(node, id), id).rejects.toThrow('Choose an id without that part, for example with "-" in place of "/"');
        await expect(node.contextGraphExists(id)).resolves.toBe(false);
      }
      for (const id of ['acme/context-2024', 'acme/context/notes', 'acme/assertion/plan']) await createPublic(node, id);
    });

    it('says what to do to a caller who may know the graph around it, and to nobody else', async () => {
      const node = await start();
      const state = node as unknown as Internals;
      for (const agentAddress of [OPERATOR, OWNER, OTHER]) state.localAgents.set(agentAddress, { agentAddress, name: agentAddress });
      state.defaultAgentAddress = OPERATOR;
      await createPrivate(node, PARENT);
      await createPrivateAs(node, 'library', OPERATOR);
      await createPrivate(node, OWNER);
      for (const id of [PARENT, 'library', OWNER]) await node.createSubGraph(id, 'used');
      const advice = (outer: string, beside: string) => ` already exists as the sub-graph "used" of "${outer}", which this node has. `
        + `Use that sub-graph, or choose an id beside it, for example "${beside}"`;
      await expect(createPublic(node, `${PARENT}/used`, OWNER)).rejects.toThrow(advice(PARENT, `${PARENT}-used`));
      await expect(createPublic(node, 'library/used/more', OPERATOR)).rejects.toThrow(advice('library', 'library-used-more'));
      await expect(createPublic(node, `${OWNER}/used`, OWNER)).rejects.toThrow(advice(OWNER, `${OWNER}/used-2`));
      await expect(createPublic(node, 'library/used', OTHER)).rejects.toThrow(/already exists$/);
    });

    it('is allowed under a kept wallet address, except for a name it already uses', async () => {
      const node = await start();
      await createPrivate(node, OWNER);
      await node.createSubGraph(OWNER, 'used');
      await createPublic(node, `${OWNER}/free`);
      await expect(createPublic(node, `${OWNER}/used`)).rejects.toThrow('already exists');
    });

    it('is refused under a name of a graph that was left while its data are stored', async () => {
      const node = await start();
      const uri = contextGraphDataGraphUri(PARENT);
      const dormancy = (node as unknown as Internals).contextGraphSubscriptionDormancyById;
      dormancy.set(PARENT, 'deactivated');
      await node.store.insert([
        { subject: uri, predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, object: '"registered"', graph: `${uri}/_meta` },
        marker('urn:names:stored', `${uri}/drafts`),
      ]);
      await expect(createPublic(node, CHILD)).rejects.toThrow('already exists');
      await node.store.dropGraph(`${uri}/_meta`);
      await createPublic(node, CHILD);
    });

    it('is refused as a sub-graph, and so are writes into it and its removal', async () => {
      const node = await pair();
      await node.createSubGraph(PARENT, 'notes');
      await expect(node.createSubGraph(PARENT, 'drafts')).rejects.toThrow('Invalid sub-graph name "drafts"');
      await expect(node.removeSubGraph(PARENT, 'drafts')).rejects.toThrow('Invalid sub-graph name "drafts"');
      await expect(node.store.hasGraph(contextGraphDataGraphUri(CHILD))).resolves.toBe(true);
    });

    describe('under a wallet address', () => {
      /** A node with two agents, of which the first is the default one that the operator's calls name. */
      async function withAgents(): Promise<DKGAgent> {
        const node = await start();
        const state = node as unknown as Internals;
        for (const agentAddress of [OPERATOR, OWNER, OTHER]) state.localAgents.set(agentAddress, { agentAddress, name: agentAddress });
        state.defaultAgentAddress = OPERATOR;
        return node;
      }
      const ELSEWHERE = '0x00000000000000000000000000000000000000ee';

      it.each([
        ['its agent', PARENT, OWNER], ['its agent, for a longer id', `${CHILD}/deeper`, OWNER],
        ['its agent, with the address in other letters', inCapitals(PARENT), OWNER],
        ['the operator, for an agent of this node', PARENT, OPERATOR], ['a call that names nobody, for an agent of this node', PARENT, undefined],
        ['the operator, for an address of another node', `${ELSEWHERE}/library`, OPERATOR],
        ['a call that names nobody, for a longer id of another node', `${ELSEWHERE}/library/drafts`, undefined],
        ['anyone, without an address in the id', 'library', OTHER], ['anyone, with a sub-path and no address', 'shared/library', OTHER],
      ])('is for %s', async (_who, id, caller) => {
        const node = await withAgents();
        await node.createContextGraph({ id, name: 'New graph', callerAgentAddress: caller });
        await expect(node.contextGraphExists(id)).resolves.toBe(true);
      });

      it.each([
        ['another agent', PARENT, OTHER, OTHER], ['another agent, for a longer id', `${CHILD}/deeper`, OTHER, OTHER],
        ['another agent, for the bare address', OWNER, OTHER, OTHER],
        ['another agent, for an address of another node', `${ELSEWHERE}/library`, OTHER, OTHER],
      ])('is not for %s', async (_who, id, caller, named) => {
        const node = await withAgents();
        for (const accessPolicy of [0, 1]) {
          await expect(node.createContextGraph({ id, name: 'New graph', accessPolicy, callerAgentAddress: caller }))
            .rejects.toThrow(`uses wallet namespace ${id.split('/')[0]}, but the authenticated caller is ${named}. Use the matching agent-scoped token.`);
        }
        await expect(node.contextGraphExists(id)).resolves.toBe(false);
      });

      it('stays free for its owner after another agent asked for a longer id', async () => {
        const node = await withAgents();
        await expect(createPrivateAs(node, `${PARENT}/x`, OTHER)).rejects.toThrow('uses wallet namespace');
        await expect(node.ensureImplicitSharedMemoryContextGraph(`${PARENT}/x`, { callerAgentAddress: OTHER })).rejects.toThrow('does not exist');
        await createPublic(node, PARENT);
        await node.ensureImplicitSharedMemoryContextGraph(`${OWNER}/notes/x`, { callerAgentAddress: OWNER });
        await expect(node.contextGraphExists(`${OWNER}/notes/x`)).resolves.toBe(true);
      });

      it('is not started by another agent that shares first', async () => {
        const node = await withAgents();
        const quads = [marker('urn:names:first', '')], first = { localOnly: true, callerAgentAddress: OTHER };
        for (const id of [PARENT, OWNER, `${PARENT}/x`]) {
          await expect(node.share(id, quads, first)).rejects.toThrow(`Context graph "${id}" does not exist`);
          await expect(node.conditionalShare(id, quads, [], first)).rejects.toThrow(`Context graph "${id}" does not exist`);
        }
        expect((await node.store.listGraphs()).filter(graph => graph.startsWith(contextGraphDataGraphUri(OWNER)))).toEqual([]);
        await createPrivate(node, PARENT);
        // An id of another node may be shared into before it is followed here.
        vi.spyOn(node.node, 'peerId', 'get').mockReturnValue(node.peerId as never);
        await node.share(`${ELSEWHERE}/library`, quads, first);
        await expect(node.contextGraphExists(`${ELSEWHERE}/library`)).resolves.toBe(true);
      });
    });

    it('is not created by a first share either', async () => {
      const node = await start();
      await createPrivate(node, OWNER);
      await node.createSubGraph(OWNER, 'library');
      await expect(node.ensureImplicitSharedMemoryContextGraph(PARENT)).rejects.toThrow('does not exist');
      await node.ensureImplicitSharedMemoryContextGraph(`${OWNER}/library-2`);
      await expect(node.contextGraphExists(PARENT)).resolves.toBe(false);
    });
  });
});
