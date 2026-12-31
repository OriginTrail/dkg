// SPDX-License-Identifier: Apache-2.0

/**
 * Which counts, a member's removal or its readmission, when a node of a private
 * context graph gets both in any order and from different nodes. Real agents
 * over real stores; the pages and lists are handed to them.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { contextGraphDataGraphUri, contextGraphMetaGraphUri, DKG_ONTOLOGY } from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { hasLocalMemberList } from '../src/curator-meta-member-list.js';
import { runCuratorMetaRefreshFromPeer, type CuratorMetaRefreshAgent } from '../src/curator-meta-refresh.js';
import { agentFromPrivateKey, DKGAgent } from '../src/index.js';
import { applyReadmissions, judgeFormerMembers, prepareReadmission, removalRows } from '../src/member-readmission.js';
import { signedPeerWalletsOf } from '../src/private-graph-member-proof.js';
import { RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1 } from '../src/private-roster-version.js';
import { sharedMemoryCompletionFields } from '../src/sync/shared-memory-completion.js';

const CURATOR_PEER = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
const CURATORS_SECOND_PEER = '12D3KooWRdP3mMN9KkQCWKFjFxhgpXp8Q2y8zQZkgRYfGQ4bQh3a';
const MEMBER_PEER = '12D3KooWPvHB21rJUKQuPb7sZDCyveJmtsL3PryNN3y99n6hqRNh';
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** The greatest number that looks like a time. */
const NO_TIME = 9_999_999_999_999;
const LOCAL_READMISSIONS = 'urn:dkg:local:member-readmissions';

const agents: DKGAgent[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(agents.splice(0).map((agent) => agent.stop().catch(() => {})));
});

async function startNode() {
  const owner = ethers.Wallet.createRandom();
  const store = new OxigraphStore();
  const agent = await DKGAgent.create({
    name: 'ReadmissionNode', listenPort: 0, listenHost: '127.0.0.1', store, skills: [],
    chainAdapter: new MockChainAdapter('mock:31337', owner.address),
    chainConfig: { operationalKeys: [owner.privateKey] } as never,
  });
  agents.push(agent);
  await agent.start();
  return { agent, store };
}

/** What a node serves about a graph's root. */
async function rootRows(store: OxigraphStore, id: string): Promise<Quad[]> {
  const [subject, graph] = [contextGraphDataGraphUri(id), contextGraphMetaGraphUri(id)];
  const result = await store.query(`SELECT ?p ?o WHERE { GRAPH <${graph}> { <${subject}> ?p ?o } }`);
  return result.type === 'bindings' ? result.bindings.map((row) => ({ subject, predicate: row['p']!, object: row['o']!, graph })) : [];
}

/** Do something, and get what the node serves after each of its writes. */
async function servedMeanwhile(store: OxigraphStore, id: string, action: () => Promise<void>): Promise<Quad[][]> {
  const served: Quad[][] = [];
  const spies = (['insert', 'update', 'deleteByPattern'] as const).map((name) => {
    // Not from the store itself, where a spy can be in place already.
    const write = OxigraphStore.prototype[name] as (...args: unknown[]) => Promise<unknown>;
    return vi.spyOn(store, name).mockImplementation((async (...args: unknown[]) => {
      const result = await write.apply(store, args);
      served.push(await rootRows(store, id));
      return result;
    }) as never);
  });
  await action();
  for (const spy of spies) spy.mockRestore();
  return served;
}
const has = (rows: readonly Quad[], ...wanted: readonly Quad[]): boolean => (
  wanted.every(({ predicate, object }) => rows.some((row) => row.predicate === predicate && row.object === object))
);

/** Hand a page to this node, as the sync does. */
const pageTo = (agent: DKGAgent, quads: Quad[], fromPeerId: string): Promise<void> => (agent as unknown as {
  insertSyncedQuadsAndInvalidateListCache(quads: Quad[], options: { fromPeerId: string }): Promise<void>;
}).insertSyncedQuadsAndInvalidateListCache(quads, { fromPeerId });

function rowsOf(id: string, member: string) {
  const root = (predicate: string, object: string): Quad => (
    { subject: contextGraphDataGraphUri(id), predicate, object, graph: contextGraphMetaGraphUri(id) }
  );
  const time = (name: string) => (atMs: number) => root(`https://dkg.network/ontology#${name}`, `"${member.toLowerCase()} ${atMs}"`);
  return {
    root,
    listed: (address: string) => root(DKG_ONTOLOGY.DKG_ALLOWED_AGENT, `"${address}"`),
    removed: root(DKG_ONTOLOGY.DKG_REVOKED_AGENT, `"${member}"`),
    removedAt: time('revokedAgentAt'),
    readmittedAt: time('readmittedAgentAt'),
    version: (value: number | undefined) => value === undefined ? []
      : [root(RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1, `"${value}"^^<http://www.w3.org/2001/XMLSchema#integer>`)],
  };
}

type Way = 'page' | 'refresh';
type MemberNode = Awaited<ReturnType<typeof memberNode>>;

/** A member's node that holds a list of the curator, and gets the curator's next lists one `way`. */
async function memberNode(way: Way, heldVersion?: number) {
  const id = `readmission-${way}`;
  const [curator, member] = [ethers.Wallet.createRandom().address, ethers.Wallet.createRandom().address];
  const { agent, store } = await startNode();
  const rows = rowsOf(id, member);
  /** What a node of the curator serves; the member is listed on it in any case, as removals and lists are separate rows. */
  const list = (version: number | undefined, ...more: Quad[]): Quad[] => [
    rows.root(DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DKG_CONTEXT_GRAPH), rows.root(DKG_ONTOLOGY.DKG_ACCESS_POLICY, '"private"'),
    rows.root(DKG_ONTOLOGY.DKG_CREATOR, `did:dkg:agent:${CURATOR_PEER}`), rows.root(DKG_ONTOLOGY.DKG_CURATOR, `did:dkg:agent:${curator.toLowerCase()}`),
    rows.listed(curator), rows.listed(member), ...rows.version(version), ...more,
  ];
  await store.insert(list(heldVersion));
  for (const peer of [CURATOR_PEER, CURATORS_SECOND_PEER]) signedPeerWalletsOf(agent).note(id, peer, curator);
  const askCurator = vi.spyOn(agent, 'refreshMetaFromCurator').mockResolvedValue(false);
  const page = (quads: Quad[], fromPeerId: string): Promise<void> => pageTo(agent, quads, fromPeerId);
  /** How often this node asks the curator for its list after such a page. */
  const asks = async (quads: Quad[], fromPeerId: string): Promise<number> => {
    askCurator.mockClear();
    await page(quads, fromPeerId);
    return askCurator.mock.calls.filter(([asked]) => asked === id).length;
  };
  const refresh = async (quads: Quad[], peer = CURATOR_PEER, succeeds = true): Promise<void> => {
    const answered = Object.create(agent, {
      fetchSyncPages: { value: async () => ({ quads, checkpointKey: 'list', resumedFromOffset: 0, completed: true }) },
      node: { value: { libp2p: { getConnections: () => [{ remotePeer: { toString: () => peer } }] } } },
    }) as CuratorMetaRefreshAgent;
    expect(await runCuratorMetaRefreshFromPeer(answered, id, peer, { force: true })).toBe(succeeds);
  };
  const fromCurator = way === 'page' ? (quads: Quad[], peer = CURATOR_PEER) => page(quads, peer) : refresh;
  /** From now on the curator answers this node's questions with that list. */
  const answersWith = (quads: Quad[]): void => { askCurator.mockImplementation(() => refresh(quads).then(() => true)); };
  /** Hand a page to this node and wait for the answer to its question, if it asks. */
  const pageAndAnswer = async (quads: Quad[], fromPeerId: string): Promise<void> => {
    await page(quads, fromPeerId);
    await Promise.all(askCurator.mock.results.map(({ value }) => value));
  };
  /** The values of these rows in the graph's root, as this node also serves them. */
  const held = async (...predicates: readonly string[]): Promise<string[]> => {
    const result = await store.query(`SELECT ?o WHERE { GRAPH <${contextGraphMetaGraphUri(id)}> { <${contextGraphDataGraphUri(id)}> ?p ?o }
      VALUES ?p { ${predicates.map((name) => `<https://dkg.network/ontology#${name}>`).join(' ')} } }`);
    return result.type === 'bindings' ? result.bindings.map((row) => row['o']!).sort() : [];
  };
  return {
    agent, store, id, member, page, asks, answersWith, pageAndAnswer, fromCurator, list, ...rows,
    counts: async () => (await agent.getContextGraphAllowedAgents(id)).some((address) => address.toLowerCase() === member.toLowerCase()),
    /** The number of members this node takes back from now on, each with an update of its own. */
    takenBack: () => {
      const update = vi.spyOn(store, 'update');
      return () => update.mock.calls.filter(([, options]) => options?.source === 'agent.contextGraph.readmitMember').length;
    },
    /** What happens from now on, in order: a member's removal ends, and the rest of the node is told that a graph has changed. */
    events: (failsAfterTheEnd = false) => {
      const events: string[] = [];
      Object.assign(Reflect.get(agent, 'contextGraphMetaProjection') as object, { onFactsWritten: (told: string) => { events.push(`told of ${told}`); } });
      const update = store.update.bind(store);
      vi.spyOn(store, 'update').mockImplementation(async (...args) => {
        await update(...args);
        if (args[1]?.source !== 'agent.contextGraph.readmitMember') return;
        events.push('the removal has ended');
        if (failsAfterTheEnd) throw new Error('the store failed after its write');
      });
      return events;
    },
    removals: () => held('revokedAgent', 'revokedAgentAt'),
    readmissions: () => held('readmittedAgentAt'),
  };
}

describe.each<Way>(['page', 'refresh'])('a removed member, with the curator\'s lists in a %s', (way) => {
  it('counts again at once: the node is told when the removal has ended', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    await node.page([node.removed, node.removedAt(at)], MEMBER_PEER);
    const events = node.events();
    await node.fromCurator(node.list(2000, node.readmittedAt(at + 1)));
    expect(events).toContain('the removal has ended');
    expect(events.slice(events.indexOf('the removal has ended'))).toContain(`told of ${node.id}`);
  }, 60_000);

  it('is back with the curator\'s invitation, and stays when the older removal comes again', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    const other = rowsOf(node.id, ethers.Wallet.createRandom().address);
    await node.page([node.removed, node.removedAt(at), other.removed, other.removedAt(at)], MEMBER_PEER);
    expect(await node.counts()).toBe(false);

    const othersRemoval = [other.removed.object, other.removedAt(at).object].sort();
    const takenBack = node.takenBack();
    // Every page of the curator says so again; it is taken in once.
    for (let round = 0; round < 2; round += 1) await node.fromCurator(node.list(2000, node.readmittedAt(at + 1)));
    expect(takenBack()).toBe(1);
    expect(await node.counts()).toBe(true);
    expect(await node.removals()).toEqual(othersRemoval);

    const served = await servedMeanwhile(node.store, node.id, async () => {
      await node.page([node.removed, node.removedAt(at), other.removed], MEMBER_PEER);
      await node.page([node.removed, other.removed], MEMBER_PEER);
      // Only the curator's newer list counts without a time.
      await node.page([node.removed, other.removed, ...node.version(3000)], MEMBER_PEER);
      // Another node of the curator that has not heard of the invitation, or runs an earlier version.
      await node.fromCurator(node.list(2000, node.removed, node.removedAt(at)), CURATORS_SECOND_PEER);
      await node.fromCurator(node.list(2000, node.removed), CURATORS_SECOND_PEER);
    });
    expect(await node.counts()).toBe(true);
    expect(await node.removals()).toEqual(othersRemoval);
    // Each of the five was stored without the older removal, so no other node got to see it in between.
    expect(served.length).toBeGreaterThanOrEqual(5);
    expect(served.filter((rows) => !has(rows, other.removed) || has(rows, node.removed) || has(rows, node.removedAt(at)))).toEqual([]);
    // What the curator stated stays, so that a node of the curator goes on telling the others. Another node adds nothing to it.
    await node.page([node.readmittedAt(at)], MEMBER_PEER);
    expect(await node.readmissions()).toEqual([node.readmittedAt(at + 1).object]);
  }, 60_000);

  it('is removed by a later removal, until the curator\'s next invitation', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    const first = at - DAY_MS;
    await node.fromCurator(node.list(2000, node.readmittedAt(first)));
    expect(await node.readmissions(), 'also without a removal here').toEqual([node.readmittedAt(first).object]);
    await node.page([node.removed, node.removedAt(first - 5)], MEMBER_PEER);
    expect(await node.counts()).toBe(true);

    await node.page([node.removed, node.removedAt(at + 1), node.removedAt(first - 5)], MEMBER_PEER);
    expect(await node.counts()).toBe(false);
    // The curator's other node still knows only the first invitation, and has changed its list since.
    await node.fromCurator(node.list(3000, node.readmittedAt(first)), CURATORS_SECOND_PEER);
    expect(await node.counts()).toBe(false);

    await node.fromCurator(node.list(4000, node.readmittedAt(first), node.readmittedAt(at + 2)));
    expect(await node.counts()).toBe(true);
    // Both rows about the last invitation are known then, so nothing more is taken in.
    const takenBack = node.takenBack();
    for (const removedAt of [at + 2, at + 3]) {
      await node.fromCurator(node.list(5000, node.readmittedAt(at + 2), node.removed, node.removedAt(removedAt)));
      await node.fromCurator(node.list(5000, node.readmittedAt(at + 2)), CURATORS_SECOND_PEER);
      expect(await node.counts()).toBe(false);
    }
    expect(takenBack()).toBe(0);
  }, 60_000);

  it('stays when the removal between two invitations arrives after both', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    await node.fromCurator(node.list(2000, node.readmittedAt(at)));
    await node.fromCurator(node.list(3000, node.readmittedAt(at), node.readmittedAt(at + 2)));
    await node.page([node.removed, node.removedAt(at + 1)], MEMBER_PEER);
    expect(await node.counts()).toBe(true);
    expect(await node.removals()).toEqual([]);
    // One at the same time as the last invitation counts.
    await node.page([node.removed, node.removedAt(at + 2)], MEMBER_PEER);
    expect(await node.counts()).toBe(false);
    expect(await node.removals()).toEqual([node.removed.object, node.removedAt(at + 2).object].sort());
  }, 60_000);

  // An earlier version removes a member without a time, and leaves older times in place.
  it.each<[string, string, boolean, (node: MemberNode, at: number) => Quad[]]>([
    ['no time', 'that knows of the readmission', true, (node, at) => [node.readmittedAt(at)]],
    ['no time', 'that hears of the readmission with it', false, (node, at) => [node.readmittedAt(at)]],
    ['only an older time', 'that knows of the readmission', true, (node, at) => [node.readmittedAt(at), node.removedAt(at - 1)]],
    ['only an older time', 'that hears of the readmission with it', false, (node, at) => [node.readmittedAt(at), node.removedAt(at - 1)]],
    ['a time ahead of the clock', 'that knows of the readmission', true, (node, at) => [node.readmittedAt(at), node.removedAt(Date.now() + 6 * MINUTE_MS)]],
    ['a time ahead of the clock and one before', 'that knows of a later readmission than the list', true,
      (node, at) => [node.readmittedAt(at - 2), node.removedAt(at - 1), node.removedAt(Date.now() + 6 * MINUTE_MS)]],
  ])('is removed by the curator\'s newer list that states %s, on a node %s', async (_times, _node, isKnown, times) => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    await node.fromCurator(node.list(2000, ...(isKnown ? [node.readmittedAt(at)] : [])));
    expect(await node.counts()).toBe(true);

    await node.fromCurator(node.list(3000, node.removed, ...times(node, at)));
    expect(await node.counts()).toBe(false);
    // The curator's other node has not heard of it. The same list again changes nothing either.
    for (const version of [2500, 3000]) await node.fromCurator(node.list(version, node.readmittedAt(at)), CURATORS_SECOND_PEER);
    await node.fromCurator(node.list(3000, node.removed, ...times(node, at)));
    expect(await node.counts()).toBe(false);
    // As this node passes the removal on: with the time of the readmission that it ends.
    expect(await node.removals()).toContain(node.removedAt(at).object);

    await node.fromCurator(node.list(4000, node.readmittedAt(at + 1)));
    expect(await node.counts()).toBe(true);
    expect(await node.removals()).toEqual([]);
  }, 60_000);

  it('is back only with an invitation that the curator states', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    await node.page([node.listed(node.member), node.readmittedAt(at + 1)], MEMBER_PEER);
    expect(await node.readmissions()).toEqual([]);
    // Nor when such a row is in the store already.
    await node.store.insert([node.readmittedAt(at + 1)]);
    await node.page([node.removed, node.removedAt(at), node.readmittedAt(at + 1)], MEMBER_PEER);
    expect(await node.counts()).toBe(false);

    await node.page([node.listed(node.member), node.readmittedAt(at + 1)], MEMBER_PEER);
    expect(await node.counts()).toBe(false);
    expect(await node.removals()).toEqual([node.removed.object, node.removedAt(at).object].sort());
    await node.fromCurator(node.list(2000), CURATORS_SECOND_PEER);
    expect(await node.counts()).toBe(false);
    // Lists that remove the member again, without a time or at the same time, and one with earlier invitations.
    for (const list of [
      node.list(2000, node.readmittedAt(at + 1), node.removed),
      node.list(3000, node.readmittedAt(at + 1), node.removed),
      node.list(4000, node.readmittedAt(at + 1), node.removed, node.removedAt(at + 1)),
      node.list(5000, node.readmittedAt(at - 1), node.readmittedAt(at)),
    ]) {
      await node.fromCurator(list);
      expect(await node.counts()).toBe(false);
    }
    // A node of the curator that still has the removal next to the invitation has not taken the member back itself.
    await node.fromCurator(node.list(6000, node.readmittedAt(at + 2), node.removed, node.removedAt(at + 1)), CURATORS_SECOND_PEER);
    expect(await node.counts()).toBe(false);
    await node.fromCurator(node.list(7000, node.readmittedAt(at + 3)));
    expect(await node.counts()).toBe(true);
    expect(await node.removals()).toEqual([]);
  }, 60_000);

  it('is passed on as removed or as invited again, never as both', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    await node.fromCurator(node.list(2000, node.readmittedAt(at - 2), node.removed, node.removedAt(at)));
    const served = await servedMeanwhile(node.store, node.id, () => node.fromCurator(node.list(3000, node.readmittedAt(at - 2), node.readmittedAt(at + 1))));
    expect(await node.counts()).toBe(true);
    expect(await node.readmissions()).toEqual([node.readmittedAt(at - 2).object, node.readmittedAt(at + 1).object]);
    expect(served.filter((rows) => has(rows, node.removed))).not.toEqual([]);
    expect(served.filter((rows) => has(rows, node.removed, node.readmittedAt(at + 1)))).toEqual([]);
  }, 60_000);

  // A node of the curator with an earlier version leaves the time of the removal when it takes the member back.
  it.each([
    ['knows of an earlier invitation', true, false], ['knows of no invitation', false, false],
    ['knows of an earlier invitation and has that time already', true, true], ['knows of no invitation and has that time already', false, true],
  ])('is not removed by a list that has the time of a removal but not the removal, on a node that %s', async (_name, isKnown, hasTime) => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    if (isKnown) await node.fromCurator(node.list(2000, node.readmittedAt(at)));
    if (hasTime) await node.store.insert([node.removedAt(at + 1)]);
    const list = node.list(3000, node.readmittedAt(at), node.removedAt(at + 1));
    await node.fromCurator(list);
    expect(await node.counts()).toBe(true);
    await node.page(list, MEMBER_PEER);
    expect(await node.counts()).toBe(true);
    // This node does not take the time over.
    expect(await node.removals()).toEqual(hasTime ? [node.removedAt(at + 1).object] : []);
    // The removal itself counts with that time, whoever reports it.
    const removal = [node.removed, node.removedAt(at + 1)];
    await node.page(removal, MEMBER_PEER);
    expect(await node.counts()).toBe(false);
    // Such a list does not take the member back either, and its times change nothing.
    const takenBack = node.takenBack();
    await node.fromCurator(node.list(4000, node.readmittedAt(at), node.removedAt(at + 1), node.removedAt(Date.now() + DAY_MS)));
    expect(await node.counts()).toBe(false);
    expect(await node.removals()).toEqual(removal.map(({ object }) => object).sort());
    expect(takenBack()).toBe(0);
  }, 60_000);

  it('is removed when this node has a later time than such a list', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    // The removal itself can still follow on another page.
    await node.page([node.removedAt(at + 2)], MEMBER_PEER);
    expect(await node.counts()).toBe(true);
    await node.fromCurator(node.list(2000, node.readmittedAt(at), node.removedAt(at + 1)));
    expect(await node.counts()).toBe(false);
    expect(await node.removals()).toEqual([node.removed.object, node.removedAt(at + 2).object].sort());
  }, 60_000);

  it('is not invited again by a list that is no newer and still has the removal', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    await node.fromCurator(node.list(2000, node.removed, node.removedAt(at)));
    await node.fromCurator(node.list(2000, node.readmittedAt(at + 1), node.removed, node.removedAt(at)), CURATORS_SECOND_PEER);
    expect(await node.counts()).toBe(false);
    // Another node would take the two for a later removal.
    expect(await node.readmissions()).toEqual([]);
    expect(await node.removals()).toEqual([node.removed.object, node.removedAt(at).object].sort());
    await node.fromCurator(node.list(2000, node.readmittedAt(at + 1)));
    expect(await node.counts()).toBe(true);
  }, 60_000);

  it('is judged without times that lie ahead of the clock', async () => {
    const node = await memberNode(way, 1000);
    await node.page([node.removed, node.removedAt(Date.now() + DAY_MS)], MEMBER_PEER);
    expect(await node.counts()).toBe(false);
    expect(await node.removals()).toEqual([node.removed.object]);
    // Another node's readmissions do not lead up to it either.
    await node.page([node.removed, ...[4, 8].map((ahead) => node.readmittedAt(Date.now() + ahead * MINUTE_MS)),
      node.removedAt(Date.now() + 12 * MINUTE_MS)], MEMBER_PEER);
    expect(await node.removals()).toEqual([node.removed.object]);
    // Also when such a row is in the store already.
    await node.store.insert([node.removedAt(Date.now() + DAY_MS)]);

    await node.fromCurator(node.list(2000, node.readmittedAt(Date.now() + DAY_MS)));
    expect(await node.counts()).toBe(false);
    await node.fromCurator(node.list(3000, node.readmittedAt(Date.now())));
    expect(await node.counts()).toBe(true);
    expect(await node.removals()).toEqual([]);
  }, 60_000);

  it('is back at once with several invitations that lie ahead, each within five minutes after the one before', async () => {
    const node = await memberNode(way, 1000);
    const ahead = (minutes: number): number => Date.now() + minutes * MINUTE_MS;
    await node.store.insert([node.removed, node.removedAt(ahead(11))]);
    await node.fromCurator(node.list(2000, ...[12, 8, 4].map((minutes) => node.readmittedAt(ahead(minutes)))));
    expect(await node.counts()).toBe(true);
    expect(await node.removals()).toEqual([]);
  }, 60_000);

  it('makes the node ask the curator when another node states a newer list and a time ahead of the clock', async () => {
    const node = await memberNode(way, 1000);
    await node.fromCurator(node.list(2000, node.readmittedAt(Date.now() - 10_000)));
    await node.page(node.version(2000), MEMBER_PEER);
    expect(await node.asks(node.version(2000), MEMBER_PEER)).toBe(0);
    const ahead = node.removedAt(Date.now() + 6 * MINUTE_MS);
    expect(await node.asks([node.removed, ahead, ...node.version(3000)], MEMBER_PEER)).toBe(1);
    expect(await node.counts()).toBe(true);
    expect(await node.removals()).toEqual([]);
  }, 60_000);

  it.each([
    ['at the time of the readmission', 1],
    ['ten minutes after the readmission', 10 * MINUTE_MS],
  ])('stays removed when a removal made %s arrives while the node takes it back', async (_name, later) => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10 * MINUTE_MS;
    await node.page([node.removed, node.removedAt(at)], MEMBER_PEER);
    const update = node.store.update.bind(node.store);
    vi.spyOn(node.store, 'update').mockImplementation(async (sparql, options) => {
      if (options?.source === 'agent.contextGraph.readmitMember') await node.store.insert([node.removed, node.removedAt(at + later)]);
      return update(sparql, options);
    });

    await node.fromCurator(node.list(2000, node.readmittedAt(at + 1)));
    expect(await node.counts()).toBe(false);
    expect(await node.removals()).toContain(node.removedAt(at + later).object);
  }, 60_000);

  it.each<[string, string, boolean, (node: MemberNode, at: number) => Quad[], isKnown?: boolean]>([
    ['older removal', MEMBER_PEER, true, (node, at) => [node.removed, node.removedAt(at - 1)]],
    ['time of an older removal alone, on a node that knows of an earlier invitation', MEMBER_PEER, true, (node, at) => [node.removedAt(at - 1)], true],
    ['removal without a time', MEMBER_PEER, true, (node) => [node.removed]],
    ['later removal', MEMBER_PEER, false, (node, at) => [node.removed, node.removedAt(at + 1)]],
    ['older removal, from another node of the curator,', CURATORS_SECOND_PEER, true, (node, at) => node.list(1500, node.removed, node.removedAt(at - 1))],
    ['removal without a time, from the curator\'s newer list,', CURATORS_SECOND_PEER, false, (node) => node.list(3000, node.removed)],
  ])('is judged by the invitation that arrives while a page is being stored: %s', async (_name, peer, isBack, rows, isKnown = false) => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    if (isKnown) await node.fromCurator(node.list(1200, node.readmittedAt(at - 2)));
    const insert = node.store.insert.bind(node.store);
    vi.spyOn(node.store, 'insert').mockImplementationOnce(async (quads, options) => {
      await node.fromCurator(node.list(2000, node.readmittedAt(at)));
      return insert(quads, options);
    });

    await node.page(rows(node, at), peer);
    expect(await node.counts()).toBe(isBack);
    expect((await node.removals()).length > 0).toBe(!isBack);
  }, 60_000);

  it('is back with the next list after a run that ended early, unless it was removed again since', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    const [first, second] = [1, 2].map(() => rowsOf(node.id, ethers.Wallet.createRandom().address));
    const all = [first!, second!, node];
    await node.page(all.flatMap((rows) => [rows.removed, rows.removedAt(at)]), MEMBER_PEER);
    const ahead = node.removedAt(Date.now() + DAY_MS);
    await node.store.insert([ahead]);
    const list = node.list(2000, ...all.map((rows) => rows.readmittedAt(at + 1)));
    const update = node.store.update.bind(node.store);
    let runs = 0;
    vi.spyOn(node.store, 'update').mockImplementation(async (sparql, options) => {
      if (options?.source === 'agent.contextGraph.readmitMember' && (runs += 1) === 2) throw new Error('the store is busy');
      return update(sparql, options);
    });

    if (way === 'page') await expect(node.fromCurator(list)).rejects.toThrow('the store is busy');
    else await node.fromCurator(list, CURATOR_PEER, false);
    expect(await node.removals()).toEqual([ahead, ...[second!, node].flatMap((rows) => [rows.removed, rows.removedAt(at)])].map(({ object }) => object).sort());
    expect(await node.counts()).toBe(false);
    const again = [first!, second!].flatMap((rows) => [rows.removed, rows.removedAt(at + 2)]);
    await node.page(again, MEMBER_PEER);

    await node.fromCurator(list);
    expect(await node.counts()).toBe(true);
    expect(await node.removals()).toEqual([...again, second!.removedAt(at)].map(({ object }) => object).sort());
  }, 60_000);
});

describe('a removed member', () => {
  it.each([['this node holds one', 1000], ['this node holds none', undefined]])(
    'is removed by the curator\'s complete list that states neither a time nor a version, when %s', async (_name, heldVersion) => {
      const node = await memberNode('refresh', heldVersion);
      const at = Date.now() - 10_000;
      await node.fromCurator(node.list(heldVersion, node.readmittedAt(at)));
      expect(await node.counts()).toBe(true);
      await node.fromCurator(node.list(undefined, node.removed));
      expect(await node.counts()).toBe(false);

      await node.fromCurator(node.list(undefined, node.readmittedAt(at + 1)));
      expect(await node.counts()).toBe(true);
      await node.fromCurator(node.list(2000, node.removed));
      expect(await node.counts()).toBe(false);
    }, 60_000);

  it('is told also when the store fails after the write that ends the removal', async () => {
    const node = await memberNode('page', 1000);
    const at = Date.now() - 10_000;
    await node.page([node.removed, node.removedAt(at)], MEMBER_PEER);
    const events = node.events(true);
    await expect(node.fromCurator(node.list(2000, node.readmittedAt(at + 1)))).rejects.toThrow('the store failed after its write');
    expect(events.slice(events.indexOf('the removal has ended'))).toContain(`told of ${node.id}`);
    expect(await node.counts()).toBe(true);
  }, 60_000);

  it('is not back before the curator\'s page is stored', async () => {
    const node = await memberNode('page', 1000);
    const at = Date.now() - 10_000;
    await node.page([node.removed, node.removedAt(at)], MEMBER_PEER);
    const list = node.list(2000, node.readmittedAt(at + 1));
    vi.spyOn(node.store, 'insert').mockRejectedValueOnce(new Error('the store is busy'));
    await expect(node.fromCurator(list)).rejects.toThrow('the store is busy');
    expect(await node.counts()).toBe(false);
    expect(await node.removals()).toEqual([node.removed.object, node.removedAt(at).object].sort());

    await node.fromCurator(list);
    expect(await node.counts()).toBe(true);
    await node.page([node.removed, node.removedAt(at + 2)], MEMBER_PEER);
    await node.fromCurator(list);
    expect(await node.counts()).toBe(false);
  }, 60_000);

  const [removal, time, invitation] = ['the removal', 'its time', 'the invitation'];
  const orders = [
    [removal, time, invitation], [removal, invitation, time], [time, removal, invitation],
    [time, invitation, removal], [invitation, removal, time], [invitation, time, removal],
    // Another node can hold the time without the removal.
    [time, invitation], [invitation, time],
  ].map((order) => [order.join(', '), order] as const);
  describe.each<[string, string, number | undefined]>([
    ['another member', MEMBER_PEER, undefined], ['the curator', CURATOR_PEER, undefined],
    // As when a page ends between the two rows.
    ['another member, the time with the list\'s version', MEMBER_PEER, 1000], ['the curator, the time with the list\'s version', CURATOR_PEER, 1000],
  ])('whose removal and its time come on pages of their own, from %s', (_name, peer, version) => {
    it.each(orders)('counts by the later time, in this order: %s', async (_order, order) => {
      const node = await memberNode('page', 1000);
      const at = Date.now() - 10_000;
      const other = rowsOf(node.id, ethers.Wallet.createRandom().address);
      const arrive: Record<string, () => Promise<void>> = {
        [removal!]: async () => { for (const rows of [node, other]) await node.page([rows.removed], peer); },
        [time!]: () => node.page([node.removedAt(at - 1), other.removedAt(at + 1), ...node.version(version)], peer),
        [invitation!]: () => node.fromCurator(node.list(2000, node.readmittedAt(at), other.readmittedAt(at))),
      };
      for (const event of order) await arrive[event]!();

      expect(await node.counts()).toBe(true);
      expect(await node.removals()).toEqual([other.removed.object, other.removedAt(at + 1).object].sort());
    }, 60_000);
  });

  it.each([['no version', undefined], ['a version', 1000]])(
    'is not back with a sync that ends before all of the curator\'s metadata has arrived, on a node that holds %s', async (_name, heldVersion) => {
      const node = await memberNode('page', heldVersion);
      const at = Date.now() - 10_000;
      await node.page([node.removed], MEMBER_PEER);
      // The node of an approved member syncs the graph over this lane.
      vi.spyOn(node.agent, 'rfc64PrivateRootSwmOnLegacyLaneV1').mockResolvedValue(true);
      const sync = async (metadata: Quad[], completed: boolean): Promise<void> => {
        const phases: unknown[] = [];
        vi.spyOn(node.agent, 'fetchSyncPages').mockImplementation(async (_ctx, _peerId, _contextGraphId, _includeSharedMemory, phase) => {
          phases.push(phase);
          const quads = phase === 'meta' ? metadata : [];
          return {
            quads, bytesReceived: 1, resumedFromOffset: 0, nextOffset: quads.length, checkpointKey: `sync:${phase}`,
            ...sharedMemoryCompletionFields(completed ? 'completed' : 'timed-out'),
          };
        });
        await node.agent.syncFromPeer(CURATOR_PEER, [node.id]);
        expect(phases).toEqual(completed ? ['meta', 'data'] : ['meta']);
      };
      // A later removal follows, but the transfer breaks off here.
      await sync([node.listed(node.member), node.readmittedAt(at)], false);
      expect(await node.counts()).toBe(false);
      expect(await node.readmissions()).toEqual([]);

      await sync(node.list(2000, node.readmittedAt(at), node.removed, node.removedAt(at + 1)), true);
      expect(await node.counts()).toBe(false);
      await sync(node.list(3000, node.readmittedAt(at), node.readmittedAt(at + 2)), true);
      expect(await node.counts()).toBe(true);
    }, 60_000);

  it('is judged by the curator\'s complete list when a page of the curator ends too early', async () => {
    const node = await memberNode('page', 1000);
    const at = Date.now() - 10_000;
    const other = rowsOf(node.id, ethers.Wallet.createRandom().address);
    await node.page([node.removed, node.removedAt(at - 1)], MEMBER_PEER);
    // A later removal, its time or both can follow on the next page.
    expect(await node.asks([node.readmittedAt(at), other.removed], CURATOR_PEER)).toBe(1);
    expect(await node.asks([node.readmittedAt(at), node.removed], CURATOR_PEER)).toBe(1);
    expect(await node.counts()).toBe(false);
    await node.fromCurator(node.list(2000, node.readmittedAt(at)));
    expect(await node.counts()).toBe(true);
    expect(await node.asks([node.removed], CURATOR_PEER)).toBe(1);
    // It starts with a removal, so others can be missing.
    expect(await node.asks([node.removed, ...node.version(2000)], CURATOR_PEER)).toBe(1);
    expect(await node.counts()).toBe(true);

    // These leave nothing open.
    expect(await node.asks([node.readmittedAt(at)], CURATOR_PEER)).toBe(0);
    expect(await node.asks([node.removed, node.removedAt(at - 1)], CURATOR_PEER)).toBe(0);
    expect(await node.asks([node.readmittedAt(at), node.removed, ...node.version(2000)], CURATOR_PEER)).toBe(0);
    expect(await node.asks([node.removed, ...node.version(2000)], MEMBER_PEER)).toBe(0);
    expect(await node.asks([node.readmittedAt(at + 1), node.removed], MEMBER_PEER)).toBe(0);
    expect(await node.counts()).toBe(true);
    expect(await node.asks([node.removed, node.removedAt(at + 1)], CURATOR_PEER)).toBe(0);
    expect(await node.asks([node.readmittedAt(at), node.removed], CURATOR_PEER)).toBe(0);
    expect(await node.counts()).toBe(false);
  }, 60_000);

  it.each<[string, boolean, (node: MemberNode, at: number) => Quad[]]>([
    ['is back', true, (node, at) => [node.readmittedAt(at + 1)]],
    ['stays removed when the curator has removed the member again', false, (node, at) => [node.readmittedAt(at + 1), node.removed, node.removedAt(at + 2)]],
    ['stays removed when an earlier version has done so', false, (node, at) => [node.readmittedAt(at + 1), node.removed]],
  ])('%s once the curator answers, after an invitation that came apart from the list\'s version', async (_name, isBack, rows) => {
    const node = await memberNode('page', 1000);
    const at = Date.now() - 10_000;
    await node.page([node.removed, node.removedAt(at)], MEMBER_PEER);
    // Nothing is decided by the page alone, nor by the version that follows.
    expect(await node.asks([node.readmittedAt(at + 1)], CURATOR_PEER)).toBe(1);
    // This one need not wait: nobody was taken back here yet, so each removal counts.
    expect(await node.asks(node.version(2000), CURATOR_PEER)).toBe(0);
    expect(await node.agent.readRfc64PrivateRosterVersionV1(node.id)).toBe('2000');
    expect(await node.counts()).toBe(false);
    expect(await node.readmissions()).toEqual([]);

    node.answersWith(node.list(2000, ...rows(node, at)));
    await node.pageAndAnswer([node.readmittedAt(at + 1)], CURATOR_PEER);
    expect(await node.counts()).toBe(isBack);
    await node.pageAndAnswer(node.version(2000), CURATOR_PEER);
    expect(await node.counts()).toBe(isBack);
  }, 60_000);

  // An earlier version removes a member without a time. Such a removal counts only while the list is news here.
  it.each<[string, (node: MemberNode, other: ReturnType<typeof rowsOf>) => Quad[][]]>([
    ['the removal, then the version', (node) => [[node.removed], node.version(3000)]],
    ['the version, then the removal', (node) => [node.version(3000), [node.removed]]],
    ['the removal, then another one with the version', (node, other) => [[node.removed], [other.removed, ...node.version(3000)]]],
  ])('is removed again once the curator answers, after pages that came apart: %s', async (_name, pages) => {
    const node = await memberNode('page', 1000);
    const at = Date.now() - 10_000;
    await node.fromCurator(node.list(2000, node.readmittedAt(at)));
    for (const rows of pages(node, rowsOf(node.id, ethers.Wallet.createRandom().address))) {
      expect(await node.asks(rows, CURATOR_PEER)).toBe(1);
      expect(await node.counts()).toBe(true);
      expect(await node.agent.readRfc64PrivateRosterVersionV1(node.id)).toBe('2000');
    }

    node.answersWith(node.list(3000, node.readmittedAt(at), node.removed));
    await node.pageAndAnswer(node.version(3000), CURATOR_PEER);
    expect(await node.counts()).toBe(false);
    expect(await node.agent.readRfc64PrivateRosterVersionV1(node.id)).toBe('3000');
  }, 60_000);

  it('stays removed all the time when the curator\'s lists come in parts and nobody answers', async () => {
    const node = await memberNode('page');
    const at = Date.now() - 10_000;
    const other = rowsOf(node.id, ethers.Wallet.createRandom().address);
    for (const rows of [
      [other.readmittedAt(at), node.removed], [node.removedAt(at + 1), ...node.version(2000)],
      [other.readmittedAt(at), node.readmittedAt(at + 2)], [node.removed, node.removedAt(at + 3), ...node.version(3000)],
    ]) {
      await node.page(rows, CURATOR_PEER);
      expect(await node.counts()).toBe(false);
    }
  }, 60_000);

  it('is back once the curator answers when the list has no version', async () => {
    const node = await memberNode('page');
    const at = Date.now() - 10_000;
    await node.page([node.removed, node.removedAt(at)], MEMBER_PEER);
    const list = node.list(undefined, node.readmittedAt(at + 1));
    expect(await node.asks(list, CURATOR_PEER)).toBe(1);
    expect(await node.counts()).toBe(false);

    node.answersWith(list);
    await node.pageAndAnswer(list, CURATOR_PEER);
    expect(await node.counts()).toBe(true);
    expect(await node.readmissions()).toEqual([node.readmittedAt(at + 1).object]);
    expect(await node.asks(list, CURATOR_PEER)).toBe(0);
  }, 60_000);

  it('is not removed by a time alone, which an earlier version leaves when it takes a member back', async () => {
    const node = await memberNode('page', 1000);
    for (const peer of [MEMBER_PEER, CURATOR_PEER]) await node.page([node.removedAt(Date.now() - 10_000)], peer);
    expect(await node.counts()).toBe(true);
  }, 60_000);
});

describe('the curator\'s node', () => {
  async function curatorNode() {
    const id = 'readmission-curator';
    const wallet = ethers.Wallet.createRandom();
    const { agent, store } = await startNode();
    await agent.createContextGraph({ id, name: 'Private', private: true, allowedAgents: [wallet.address] });
    await (agent as unknown as { persistAgentToStore(record: unknown): Promise<void> }).persistAgentToStore(agentFromPrivateKey(wallet.privateKey, 'member'));
    // What this node knows of another former member, with later times.
    const other = rowsOf(id, ethers.Wallet.createRandom().address);
    const othersRemoval = other.removedAt(Date.now() + 4 * 60_000);
    await store.insert([other.removed, othersRemoval, { ...other.readmittedAt(Date.now() + 4 * 60_000), graph: LOCAL_READMISSIONS }]);
    /** The graph's metadata, as this node serves it. */
    const served = async (): Promise<Quad[]> => {
      const graph = contextGraphMetaGraphUri(id);
      const result = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
      return result.type === 'bindings' ? result.bindings.map((row) => ({ subject: row['s']!, predicate: row['p']!, object: row['o']!, graph })) : [];
    };
    const stated = async (name: string): Promise<string[]> => (await served())
      .filter(({ predicate }) => predicate === `https://dkg.network/ontology#${name}`).map(({ object }) => object);
    const times = async (name: string): Promise<number[]> => (await stated(name))
      .filter((object) => object.startsWith(`"${wallet.address.toLowerCase()} `)).map((object) => Number(/ ([0-9]{13})"/u.exec(object)![1])).sort();
    /** Hand a page to this node or another one. Both know the curator's peer by a proof that lasts a day. */
    const page = async (to: DKGAgent, quads: Quad[], fromPeerId = CURATOR_PEER): Promise<void> => {
      signedPeerWalletsOf(to).note(id, CURATOR_PEER, agent.getDefaultAgentAddress()!);
      await pageTo(to, quads, fromPeerId);
    };
    /** Another node, which holds what this one serves by now, or an earlier state of it. */
    const otherNode = async (rows?: Quad[]) => {
      const replica = await startNode();
      await replica.store.insert(rows ?? await served());
      return replica;
    };
    const counts = async (by: DKGAgent): Promise<boolean> => (await by.getContextGraphAllowedAgents(id)).includes(wallet.address);
    return { id, agent, store, member: wallet.address, othersRemoval, served, stated, times, page, otherNode, counts };
  }

  const now = Date.now.bind(Date);
  /** Do something while the clock is so many minutes ahead. */
  async function withClock(ahead: number, action: () => Promise<void>): Promise<void> {
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + ahead * MINUTE_MS);
    try { await action(); } finally { clock.mockRestore(); }
  }

  it('states a later time for each removal and invitation, also when its clock was set back', async () => {
    const { id, agent, member, times } = await curatorNode();
    const started = Date.now();
    await agent.removeAgentFromContextGraph(id, member);
    const [removed] = await times('revokedAgentAt');
    expect(removed).toBeGreaterThanOrEqual(started);

    const back = started - 2 * MINUTE_MS;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(back);
    await agent.inviteAgentToContextGraph(id, member);
    expect(await times('readmittedAgentAt')).toEqual([back, removed! + 1]);
    expect(await times('revokedAgentAt')).toEqual([]);
    expect(await agent.getContextGraphAllowedAgents(id)).toContain(member);

    await agent.removeAgentFromContextGraph(id, member);
    expect(await times('revokedAgentAt')).toEqual([back, back + 1, removed! + 2]);
    expect(await agent.getContextGraphAllowedAgents(id)).not.toContain(member);
    clock.mockRestore();
    await agent.inviteAgentToContextGraph(id, member);
    expect((await times('readmittedAgentAt')).at(-1)).toBeGreaterThan(removed! + 2);
    expect(await agent.getContextGraphAllowedAgents(id)).toContain(member);
    // No readmission lies ahead any more, so the present time is enough.
    await agent.removeAgentFromContextGraph(id, member);
    expect(await times('revokedAgentAt')).toHaveLength(1);
  }, 60_000);

  // How many minutes the curator's clock is ahead at each step, and whether the other node then counts the member.
  it.each<[string, ...(readonly [number, boolean])[]]>([
    ['set back by ten minutes for the invitation', [0, false], [-10, true]],
    ['set back by ten minutes for the next removal', [0, false], [0, true], [-10, false]],
    ['set back by ten minutes for the next removal and invitation', [0, false], [0, true], [-10, false], [-10, true]],
    ['set back by a few minutes twice', [7, false], [3, true]],
    ['ahead and set back in turns', [-10, false], [-3, true], [10, false], [0, true], [0, false], [-10, true]],
    ['set back again before the next removal', [10, false], [0, true], [-10, false], [-10, true]],
    ['a day ahead for the invitation', [0, false], [1440, true]],
    ['a day ahead for the invitation, but not for the next removal', [0, false], [1440, true], [0, false], [0, true]],
    ['a day ahead for the removal', [1440, false], [0, true]],
    ['a day ahead for the next removal', [0, false], [0, true], [1440, false]],
    ['a day ahead for the next removal, but not for the invitation', [0, false], [0, true], [1440, false], [0, true]],
    // An invitation that lies ahead takes nobody back yet.
    ['a day ahead for the removal and the invitation', [1440, false], [1440, false], [0, false]],
    ['a day ahead for the removal and the invitation, but not for the next ones', [1440, false], [1440, false], [0, false], [0, true]],
  ])('keeps the other nodes in step when its clock is %s', async (_name, ...steps) => {
    const { id, agent, member, served, page, otherNode, counts } = await curatorNode();
    const other = await otherNode();
    let isMember = true;
    const removals: Quad[][] = [];
    /** Other members' nodes pass on the removals they have heard of so far. */
    const olderRemovals = async (): Promise<void> => {
      for (const to of [agent, other.agent]) for (const rows of isMember ? removals : []) await page(to, rows, MEMBER_PEER);
    };
    for (const [ahead, countsThere] of steps) {
      await withClock(ahead, () => isMember ? agent.removeAgentFromContextGraph(id, member) : agent.inviteAgentToContextGraph(id, member));
      isMember = !isMember;
      const rows = await served();
      await page(other.agent, rows);
      await olderRemovals();
      expect([await counts(agent), await counts(other.agent)]).toEqual([isMember, countsThere]);
      if (!isMember) removals.push(rows.filter(({ predicate }) => /#revokedAgent(At)?$/u.test(predicate)));
    }
    // Every time counts by then.
    await withClock(1441, async () => {
      await page(other.agent, await served());
      await olderRemovals();
      expect([await counts(agent), await counts(other.agent)]).toEqual([isMember, isMember]);
    });
  }, 60_000);

  it.each([['the first one\'s clock is ten minutes ahead', 10, 0], ['the second one\'s clock is ten minutes behind', 0, -10]])(
    'agrees with the curator\'s second node on a removal and an invitation when %s', async (_name, firstAhead, secondAhead) => {
      const { id, agent, member, served, page, otherNode, counts } = await curatorNode();
      const second = await otherNode();
      const { listed, version } = rowsOf(id, member);
      let removal: Quad[] = [];
      await withClock(firstAhead, async () => {
        await agent.removeAgentFromContextGraph(id, member);
        removal = await served();
      });
      let invitation: Quad[] = [];
      await withClock(secondAhead, async () => {
        await page(second.agent, removal);
        expect(await counts(second.agent)).toBe(false);
        // As the second node takes the member back.
        await second.store.insert([listed(member), ...version(9_999_999_999_999)]);
        await applyReadmissions(second.store, id, await prepareReadmission(second.store, id, member));
        invitation = await rootRows(second.store, id);
        await page(second.agent, invitation);
        expect(await counts(second.agent)).toBe(true);
      });
      await withClock(firstAhead, async () => {
        await page(agent, invitation);
        expect(await counts(agent)).toBe(true);
      });
    }, 60_000);

  it('shows an invitation only together with the end of the removal', async () => {
    const { id, agent, store, member, served, page, otherNode, counts } = await curatorNode();
    // Other nodes that have missed the removal so far, one for each moment of the invitation.
    const before = await served();
    await agent.removeAgentFromContextGraph(id, member);
    const moments = await servedMeanwhile(store, id, () => agent.inviteAgentToContextGraph(id, member));
    const isRemoved = (rows: Quad[]) => has(rows, rowsOf(id, member).removed);
    expect([isRemoved(moments[0]!), isRemoved(moments.at(-1)!)]).toEqual([true, false]);
    const invited = await served();
    const others = await Promise.all(moments.map(async (rows) => {
      const other = await otherNode(before);
      await page(other.agent, rows);
      await page(other.agent, invited);
      return other;
    }));
    expect(await Promise.all(others.map((other) => counts(other.agent)))).toEqual(others.map(() => true));

    await agent.removeAgentFromContextGraph(id, member);
    for (const other of others) await page(other.agent, await served());
    expect(await Promise.all(others.map((other) => counts(other.agent)))).toEqual(others.map(() => false));
  }, 60_000);

  it('states an invitation that broke off only once it is made again', async () => {
    const { id, agent, store, member, times, counts } = await curatorNode();
    await agent.removeAgentFromContextGraph(id, member);
    const update = store.update.bind(store);
    vi.spyOn(store, 'update').mockImplementationOnce(async () => { throw new Error('the store is busy'); }).mockImplementation(update);
    await expect(agent.inviteAgentToContextGraph(id, member)).rejects.toThrow('the store is busy');
    expect(await counts(agent)).toBe(false);
    expect([(await times('revokedAgentAt')).length, await times('readmittedAgentAt')]).toEqual([1, []]);

    await agent.inviteAgentToContextGraph(id, member);
    expect(await counts(agent)).toBe(true);
    expect([await times('revokedAgentAt'), (await times('readmittedAgentAt')).length]).toEqual([[], 2]);
  }, 60_000);

  it('takes back a member who was removed with an earlier version, and so do the other nodes', async () => {
    const { id, agent, store, member, served, times, page, otherNode, counts } = await curatorNode();
    const { removed } = rowsOf(id, member);
    const other = await otherNode();
    await other.store.insert([removed]);
    /** An earlier version writes the removal without its time. */
    const removeWithEarlierVersion = async (): Promise<void> => {
      await agent.removeAgentFromContextGraph(id, member);
      await store.deleteByPattern({ graph: removed.graph, subject: removed.subject, predicate: 'https://dkg.network/ontology#revokedAgentAt' });
    };
    await removeWithEarlierVersion();
    for (const node of [agent, other.agent]) expect(await counts(node)).toBe(false);

    const started = Date.now();
    await agent.inviteAgentToContextGraph(id, member);
    const [readmitted, ...more] = await times('readmittedAgentAt');
    expect(readmitted).toBeGreaterThanOrEqual(started);
    expect(more).toEqual([]);
    await page(other.agent, await served());
    for (const node of [agent, other.agent]) expect(await counts(node)).toBe(true);
    await page(other.agent, [removed], MEMBER_PEER);
    expect(await counts(other.agent)).toBe(true);

    // Once more, with the clock set back to before that invitation.
    for (const [step, isMember] of [
      [removeWithEarlierVersion, false], [() => agent.inviteAgentToContextGraph(id, member), true],
    ] as const) {
      await withClock(-10, step);
      await page(other.agent, await served());
      for (const node of [agent, other.agent]) expect(await counts(node)).toBe(isMember);
    }
  }, 60_000);

  it('takes back a member for good whose removal came with a number that is no time', async () => {
    const { id, agent, store, member, served, page, otherNode, counts } = await curatorNode();
    const { removed, removedAt } = rowsOf(id, member);
    const removal = [removed, removedAt(NO_TIME)];
    await agent.removeAgentFromContextGraph(id, member);
    // An earlier version stores such rows as they are.
    await store.deleteByPattern({ graph: removed.graph, subject: removed.subject, predicate: removal[1]!.predicate });
    await store.insert(removal);
    const other = await otherNode();
    const allCount = async (): Promise<boolean[]> => [await counts(agent), await counts(other.agent)];
    expect(await allCount()).toEqual([false, false]);

    const inviteAgain = async (): Promise<void> => {
      await agent.inviteAgentToContextGraph(id, member);
      await page(other.agent, await served());
      expect(await allCount()).toEqual([true, true]);
      // From a node that still has them.
      for (const node of [agent, other.agent]) await page(node, removal, MEMBER_PEER);
      expect(await allCount()).toEqual([true, true]);
    };
    await inviteAgain();
    await agent.removeAgentFromContextGraph(id, member);
    await page(other.agent, await served());
    expect(await allCount()).toEqual([false, false]);
    await inviteAgain();
  }, 60_000);

  it('states nothing for a member that was never removed', async () => {
    const { id, agent, member, othersRemoval, stated } = await curatorNode();
    const added = ethers.Wallet.createRandom();
    await (agent as unknown as { persistAgentToStore(record: unknown): Promise<void> }).persistAgentToStore(agentFromPrivateKey(added.privateKey, 'added'));
    for (const address of [member, added.address]) await agent.inviteAgentToContextGraph(id, address);
    expect([await stated('readmittedAgentAt'), await stated('revokedAgentAt')]).toEqual([[], [othersRemoval.object]]);
  }, 60_000);
});

it('looks nothing up for rows that say nothing about removed members', async () => {
  const id = 'readmission-ordinary';
  const { listed, root, version } = rowsOf(id, ethers.Wallet.createRandom().address);
  const store = new OxigraphStore();
  const query = vi.spyOn(store, 'query');
  const removal = root(DKG_ONTOLOGY.DKG_REVOKED_AGENT, '"0x1"');
  const elsewhere = [{ ...removal, subject: 'urn:elsewhere' }, { ...removal, graph: 'urn:elsewhere' }];
  expect(await judgeFormerMembers(store, id, [listed('0x1'), ...version(1), ...elsewhere], 'curator-page'))
    .toEqual({ outdated: new Set(), added: [], askCurator: false });
  expect(query).not.toHaveBeenCalled();
});

it('leaves nothing to do after a page that changes nothing', async () => {
  const id = 'readmission-nothing';
  const { removed, removedAt, readmittedAt } = rowsOf(id, ethers.Wallet.createRandom().address);
  const store = new OxigraphStore();
  const at = Date.now() - 10_000;
  const isLeftOut = async (...rows: Quad[]) => expect(await judgeFormerMembers(store, id, rows, 'other-node'))
    .toEqual({ outdated: new Set(rows), added: [], pending: undefined, askCurator: false });
  // An invitation that another node states, also when this node knows one, and a removal from before that one.
  await isLeftOut(readmittedAt(at));
  await store.insert([{ ...readmittedAt(at), graph: LOCAL_READMISSIONS }]);
  await isLeftOut(readmittedAt(at + 1));
  await isLeftOut(removed, removedAt(at - 1));
});

it('leaves out a time that cannot be read, and keeps one of the curator that lies ahead', async () => {
  const id = 'readmission-times';
  const member = ethers.Wallet.createRandom().address;
  const { root, removedAt } = rowsOf(id, member);
  // Too short, too long, beyond any clock, no time at all, and an address that is not in lower case.
  const unreadable = [removedAt(1), removedAt(Date.now() * 10), removedAt(NO_TIME), ...['yesterday', `0x${member.slice(2).toUpperCase()} ${Date.now()}`]
    .map((text) => root(removedAt(1).predicate, `"${text}"`))];
  // The next time that a node of the curator states has to be later than this one.
  const ahead = removedAt(Date.now() + DAY_MS);
  for (const rows of [[...unreadable, ahead], unreadable]) {
    expect((await judgeFormerMembers(new OxigraphStore(), id, rows, 'curator-page')).outdated).toEqual(new Set(unreadable));
  }
});

it('adds the removal to a time that comes alone, unless this node has it', async () => {
  const id = 'readmission-added';
  const { removed, removedAt, readmittedAt } = rowsOf(id, ethers.Wallet.createRandom().address);
  const store = new OxigraphStore();
  const at = Date.now() - 10_000;
  const added = async (...rows: Quad[]) => (await judgeFormerMembers(store, id, rows, 'other-node')).added;
  expect(await added(removedAt(at + 1)), 'no invitation is known').toEqual([]);
  await store.insert([{ ...readmittedAt(at), graph: LOCAL_READMISSIONS }]);
  expect(await added(removedAt(at + 1))).toEqual([removed]);
  expect(await added(removed, removedAt(at + 1))).toEqual([]);
  await store.insert([removed]);
  expect(await added(removedAt(at + 1))).toEqual([]);
});

it('goes by the readmission that a node knows, also when the node\'s clock was set back since', async () => {
  const id = 'readmission-set-back';
  const member = ethers.Wallet.createRandom().address;
  const { removed, removedAt, readmittedAt } = rowsOf(id, member);
  const store = new OxigraphStore();
  const known = Date.now() + 10 * MINUTE_MS;
  await store.insert([{ ...readmittedAt(known), graph: LOCAL_READMISSIONS }]);
  const removal = [removed, removedAt(known + 1)];
  expect(await judgeFormerMembers(store, id, [readmittedAt(Date.now()), readmittedAt(known), ...removal], 'curator-list')).toEqual({
    outdated: new Set(), added: [], askCurator: false,
    pending: { readmitted: new Map(), reported: new Map([[member.toLowerCase(), known + 1]]) },
  });

  await store.insert(removal);
  await applyReadmissions(store, id, new Map([[member.toLowerCase(), { atMs: known, statedAtMs: [known] }]]));
  expect(await rootRows(store, id), 'the later removal is still here').toEqual(expect.arrayContaining(removal));
  expect(await rootRows(store, id)).toHaveLength(removal.length);
  expect(await prepareReadmission(store, id, member))
    .toEqual(new Map([[member.toLowerCase(), { atMs: known + 2, statedAtMs: [expect.any(Number), known + 2] }]]));
});

it('reads only the rows about the member who is removed or invited', async () => {
  const id = 'readmission-one';
  const store = new OxigraphStore();
  const [member, other] = [1, 2].map(() => ethers.Wallet.createRandom().address);
  const at = Date.now() + MINUTE_MS;
  for (const [address, atMs] of [[member!, at], [other!, NO_TIME]] as const) {
    const { removed, removedAt, readmittedAt } = rowsOf(id, address);
    const known = [atMs, Date.now() - DAY_MS].map((time) => ({ ...readmittedAt(time), graph: LOCAL_READMISSIONS }));
    await store.insert([removed, removedAt(atMs - 1_000), removedAt(atMs), ...known]);
  }
  const query = vi.spyOn(store, 'query');
  const statedAtMs = async (address: string) => (await prepareReadmission(store, id, address)).get(address.toLowerCase())!.statedAtMs;
  // Of the two times within a minute the last one is enough, and an invitation of the day before needs none.
  expect(await statedAtMs(member!)).toEqual([expect.any(Number), at + 1]);
  expect((await removalRows(store, id, member!)).map(({ object }) => object))
    .toEqual([`"${member}"`, expect.stringContaining(`"${member!.toLowerCase()} `), `"${member!.toLowerCase()} ${at + 1}"`]);
  // No time follows a number that is none.
  expect(await statedAtMs(other!)).toEqual([expect.any(Number)]);
  for (const { value } of query.mock.results) expect((await value as { bindings: unknown[] }).bindings).toHaveLength(5);
  await expect(prepareReadmission(store, id, '0x1')).rejects.toThrow('invalid address');
  await expect(removalRows(store, id, '0x1')).rejects.toThrow('invalid address');
});

it('does not take rows about removed members for a member list', async () => {
  const id = 'readmission-no-list';
  const { removed, removedAt, readmittedAt, listed } = rowsOf(id, ethers.Wallet.createRandom().address);
  const store = new OxigraphStore();
  const hasList = () => hasLocalMemberList(store, contextGraphMetaGraphUri(id), contextGraphDataGraphUri(id));
  await store.insert([removed, removedAt(Date.now()), readmittedAt(Date.now())]);
  expect(await hasList()).toBe(false);
  await store.insert([listed(ethers.Wallet.createRandom().address)]);
  expect(await hasList()).toBe(true);
});
