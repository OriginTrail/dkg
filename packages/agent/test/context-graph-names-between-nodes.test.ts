// SPDX-License-Identifier: Apache-2.0
/**
 * A stored graph name belongs to the context graph with the longest matching id
 * that a node keeps, between real nodes: `atlas/notes` is a private graph of the
 * keeper's node, and `atlas` a public graph of another node that has a sub-graph
 * `notes` of its own. The same for a public graph whose id is only an address.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { contextGraphDataUri } from '@origintrail-official/dkg-core';
import {
  NAME, askSync, askToFollow, followPublicGraph, startFollowing, graphsHolding, publicGraph, recordSubGraph, shareDigests, shareText, statement, textsRead,
  type RuleNode,
} from './_helpers/graph-rule-nodes.js';
import { connect, eventually, shareKeyWith, sharedChain, startNode, stopNodes } from './_helpers/listed-member-nodes.js';

const OUTER = 'atlas';
const INNER = 'atlas/notes';
const NOTES = 'notes';
const REPORTS = 'reports';
const SHARED = 'a note for the members';
const PUBLISHED = 'a published note for the members';
const REPORT = 'a report for everybody';
const DENIED = '__DKG_SYNC_DENIED__';

/** Every way to name the shared or the published content of a graph in a query. */
const ROUTES = [
  { graphSuffix: '_shared_memory' },
  { includeSharedMemory: true },
  { view: 'shared-working-memory' },
  { view: 'verifiable-memory' },
  { includePrivate: true },
  {},
] as const;

const createPrivate = (keeper: RuleNode, id: string) => keeper.agent.createContextGraph({
  id, name: id, accessPolicy: 1, callerAgentAddress: keeper.address,
});

/** The graphs with this text, once the node holds it. */
const holds = (node: RuleNode, id: string, text: string) => eventually(
  () => graphsHolding(node.agent, id, text), (graphs) => graphs.length > 0, 30_000,
);

describe.each([
  ['a plain name', () => 'atlas'],
  ["the owner's address", (keeper: RuleNode) => keeper.address],
] as const)('a node that keeps a private graph and the public graph whose name its id continues: %s', (_form, outerOf) => {
  let outer: string;
  let inner: string;
  let keeper: RuleNode;
  let other: RuleNode;
  let member: RuleNode;
  let secondAgent: string;

  beforeAll(async () => {
    const chain = sharedChain();
    [keeper, other, member] = [
      await startNode('keeper', chain), await startNode('other', chain), await startNode('member', chain),
    ];
    outer = outerOf(keeper);
    inner = `${outer}/${NOTES}`;
    secondAgent = (await keeper.agent.registerAgent('second')).agentAddress;
    await connect(other.agent, keeper.agent);
    await connect(member.agent, keeper.agent);
    await createPrivate(keeper, inner);
    await shareText(keeper.agent, inner, 'note', SHARED);
    await shareKeyWith(keeper.agent, member.agent, member.address);
    await keeper.agent.inviteAgentToContextGraph(inner, member.address, keeper.address);
    await keeper.agent.store.insert([{ ...statement(PUBLISHED), graph: contextGraphDataUri(inner) }]);

    const onChainId = await publicGraph(other, outer, [REPORTS, NOTES]);
    await startFollowing(keeper, other, outer, onChainId);
    await recordSubGraph(keeper.agent, outer, NOTES);
    await shareText(other.agent, outer, 'report', REPORT, REPORTS);
    expect(await holds(keeper, outer, REPORT)).toHaveLength(1);
  }, 90_000);
  afterAll(stopNodes, 60_000);

  describe('answers its own agents', () => {
    it('gives the private graph to its owner under its own id', async () => {
      for (const options of ROUTES.slice(0, 3)) {
        expect(await textsRead(keeper.agent, { ...options, contextGraphId: inner, callerAgentAddress: keeper.address }))
          .toContain(`"${SHARED}"`);
      }
      expect(await textsRead(keeper.agent, { contextGraphId: inner, callerAgentAddress: keeper.address })).toEqual([`"${PUBLISHED}"`]);
    });

    it.each(ROUTES)('gives nothing of it to another agent under its own id, with %o', async (options) => {
      expect(await textsRead(keeper.agent, { ...options, contextGraphId: inner, callerAgentAddress: secondAgent })).toEqual([]);
    });

    it.each(ROUTES)('gives nothing of it to another agent as a sub-graph of the public graph, with %o', async (options) => {
      expect(await textsRead(keeper.agent, {
        ...options, contextGraphId: outer, subGraphName: NOTES, callerAgentAddress: secondAgent,
      })).toEqual([]);
    });

    it.each(ROUTES)('gives nothing of it to another agent that names its graph in a question to the public graph, with %o', async (options) => {
      const [sharedGraph] = await graphsHolding(keeper.agent, inner, SHARED);
      for (const subGraphName of [undefined, NOTES]) {
        for (const graph of [sharedGraph, contextGraphDataUri(inner)]) {
          const { bindings } = await keeper.agent.query(`SELECT ?text WHERE { GRAPH <${graph}> { ?s <${NAME}> ?text } }`, {
            ...options, contextGraphId: outer, callerAgentAddress: secondAgent, ...(subGraphName ? { subGraphName } : {}),
          }).catch(() => ({ bindings: [] }));
          expect(bindings).toEqual([]);
        }
      }
    });

    it('gives a sub-graph of the public graph to every agent', async () => {
      for (const callerAgentAddress of [keeper.address, secondAgent]) {
        for (const options of ROUTES.slice(0, 3)) {
          expect(await textsRead(keeper.agent, { ...options, contextGraphId: outer, subGraphName: REPORTS, callerAgentAddress }))
            .toEqual([`"${REPORT}"`]);
        }
      }
    });
  });

  describe('answers other nodes', () => {
    const STEPS = [
      { includeSharedMemory: true, phase: 'meta' }, { includeSharedMemory: true, phase: 'data' },
      { includeSharedMemory: false, phase: 'meta' }, { includeSharedMemory: false, phase: 'data' },
    ] as const;

    it.each(STEPS)('refuses a node without membership the private graph, with %o', async (step) => {
      expect(await askSync(other, keeper, inner, step)).toBe(DENIED);
    });

    it.each(STEPS)('gives a node that asks for the public graph nothing of the private one, with %o', async (step) => {
      const page = await askSync(other, keeper, outer, step);
      for (const text of [SHARED, PUBLISHED, `<${contextGraphDataUri(inner)}/`, `<${contextGraphDataUri(inner)}> .`]) {
        expect(page).not.toContain(text);
      }
    });

    it('gives a member the private graph, in each step', async () => {
      const [digest] = await shareDigests(keeper.agent, inner);
      expect(await askSync(member, keeper, inner, { phase: 'meta' })).toContain(digest);
      expect(await askSync(member, keeper, inner, { phase: 'data' })).toContain(SHARED);
      expect(await askSync(member, keeper, inner, { phase: 'snapshot', snapshotRef: digest })).toContain(SHARED);
      expect(await askSync(member, keeper, inner, { phase: 'data', includeSharedMemory: false })).toContain(PUBLISHED);
    });

    it('gives a node the shares of the public graph, in each step', async () => {
      const [digest] = await shareDigests(keeper.agent, outer, REPORTS);
      expect(await askSync(other, keeper, outer, { phase: 'meta' })).toContain(digest);
      expect(await askSync(other, keeper, outer, { phase: 'data' })).toContain(REPORT);
      expect(await askSync(other, keeper, outer, { phase: 'snapshot', snapshotRef: digest })).toContain(REPORT);
    });

    it.each([
      ['the private graph', () => inner], ['the public graph', () => outer], ['a graph it does not keep', () => 'almanac'],
    ])('gives a node without membership no share of the private graph by its digest, asked for in %s', async (_graph, idOf) => {
      const [digest] = await shareDigests(keeper.agent, inner);
      expect(digest).toMatch(/^sha256:/);
      expect(await askSync(other, keeper, idOf(), { phase: 'snapshot', snapshotRef: digest })).not.toContain(SHARED);
    });
  });

  it('stores a share for the public graph\'s sub-graph of that name nowhere in the private graph', async () => {
    const text = 'a note of the public graph';
    await shareText(other.agent, outer, 'their-note', text, NOTES);
    await shareText(other.agent, outer, 'later-report', 'a later report', REPORTS);
    expect(await holds(keeper, outer, 'a later report')).toHaveLength(1);
    await other.agent.awaitInFlightSubstrateFanOuts();
    expect(await graphsHolding(keeper.agent, inner, text)).toEqual([]);
    expect(await textsRead(keeper.agent, { contextGraphId: inner, graphSuffix: '_shared_memory', callerAgentAddress: keeper.address }))
      .toEqual([`"${SHARED}"`]);
  });
});

describe('an id that is made while a node keeps a private graph', () => {
  afterEach(stopNodes, 60_000);

  async function keeperOfNotes() {
    const keeper = await startNode('keeper', sharedChain());
    const secondAgent = (await keeper.agent.registerAgent('second')).agentAddress;
    await createPrivate(keeper, INNER);
    await shareText(keeper.agent, INNER, 'note', SHARED);
    const create = (id: string) => keeper.agent.createContextGraph({ id, name: id, accessPolicy: 0, callerAgentAddress: secondAgent });
    return { keeper, secondAgent, create };
  }

  it.each([OUTER, `${INNER}/plans`])('is taken around or inside the kept graph, and shows nothing of it: %s', async (id) => {
    const { keeper, secondAgent, create } = await keeperOfNotes();
    await create(id);
    expect(await keeper.agent.contextGraphExists(id)).toBe(true);
    for (const options of ROUTES) {
      for (const graph of [{ contextGraphId: id }, { contextGraphId: OUTER, subGraphName: NOTES }, { contextGraphId: INNER }]) {
        expect(await textsRead(keeper.agent, { ...options, ...graph, callerAgentAddress: secondAgent })).toEqual([]);
      }
    }
    expect(await textsRead(keeper.agent, { contextGraphId: INNER, graphSuffix: '_shared_memory', callerAgentAddress: keeper.address }))
      .toEqual([`"${SHARED}"`]);
  });

  it('is refused when it names a sub-graph of the kept graph', async () => {
    const { keeper, create } = await keeperOfNotes();
    await keeper.agent.createSubGraph(INNER, REPORTS);
    await expect(create(`${INNER}/${REPORTS}`)).rejects.toThrow(`Context graph "${INNER}/${REPORTS}" already exists`);
    expect(await keeper.agent.contextGraphExists(`${INNER}/${REPORTS}`)).toBe(false);
  });

  it('is refused under the wallet address of another agent', async () => {
    const { keeper, create } = await keeperOfNotes();
    await expect(create(`${keeper.address}/notes`)).rejects.toThrow('uses wallet namespace');
    expect(await keeper.agent.contextGraphExists(`${keeper.address}/notes`)).toBe(false);
  });

  it('is taken when its names lie beside those of the kept graph', async () => {
    const { keeper, secondAgent, create } = await keeperOfNotes();
    for (const id of ['atlas-two', 'atlas/notes-two', 'atlas/reports', `${secondAgent}/notes`, `${secondAgent}/notes-two`]) {
      await create(id);
      expect(await keeper.agent.contextGraphExists(id)).toBe(true);
    }
  });

  it('leaves its name to the kept graph when a sub-graph is made in the shorter graph', async () => {
    const chain = sharedChain();
    const keeper = await startNode('keeper', chain);
    const other = await startNode('other', chain);
    await connect(other.agent, keeper.agent);
    await createPrivate(keeper, INNER);
    await startFollowing(keeper, other, OUTER, await publicGraph(other, OUTER));
    await expect(keeper.agent.createSubGraph(OUTER, NOTES)).rejects.toThrow();
    await expect(keeper.agent.createSubGraph(OUTER, REPORTS)).resolves.toMatchObject({ uri: contextGraphDataUri(`${OUTER}/${REPORTS}`) });
  });
});

describe('a node that keeps a private graph and is asked to follow a public one', () => {
  afterEach(stopNodes, 60_000);

  it('follows a graph beside or around the kept one, but none that the kept one has as a sub-graph', async () => {
    const chain = sharedChain();
    const keeper = await startNode('keeper', chain);
    const other = await startNode('other', chain);
    await connect(other.agent, keeper.agent);
    await createPrivate(keeper, INNER);
    await keeper.agent.createSubGraph(INNER, REPORTS);
    for (const id of ['almanac', OUTER]) await followPublicGraph(keeper, other, id, await publicGraph(other, id));
    await publicGraph(other, `${INNER}/${REPORTS}`);
    expect(await askToFollow(keeper, `${INNER}/${REPORTS}`, 'denied')).toMatchObject({ outcome: 'denied', reason: 'context-graph-not-held' });
  });
});

describe('a Core that keeps a private graph', () => {
  afterEach(stopNodes, 60_000);

  it('follows an announced public graph by itself, also one around its own, which stays closed', async () => {
    const chain = sharedChain();
    const core = await startNode('core', chain, { nodeRole: 'core' });
    const other = await startNode('other', chain);
    await createPrivate(core, INNER);
    await shareText(core.agent, INNER, 'note', SHARED);
    await publicGraph(other, OUTER, [NOTES]);
    await publicGraph(other, 'almanac', [NOTES]);
    await connect(other.agent, core.agent);
    const follows = (id: string) => core.agent.getSubscribedContextGraphs().get(id)?.subscribed === true;
    await eventually(() => follows('almanac') && follows(OUTER), Boolean);
    expect([follows('almanac'), follows(OUTER)]).toEqual([true, true]);
    for (const phase of ['meta', 'data'] as const) {
      expect(await askSync(other, core, INNER, { phase })).toBe(DENIED);
      expect(await askSync(other, core, OUTER, { phase })).not.toContain(SHARED);
    }
    expect(await textsRead(core.agent, { contextGraphId: INNER, graphSuffix: '_shared_memory', callerAgentAddress: core.address }))
      .toEqual([`"${SHARED}"`]);
  });
});
