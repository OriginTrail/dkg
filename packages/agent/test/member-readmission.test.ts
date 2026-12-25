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
import { judgeFormerMembers } from '../src/member-readmission.js';
import { signedPeerWalletsOf } from '../src/private-graph-member-proof.js';
import { RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1 } from '../src/private-roster-version.js';

const CURATOR_PEER = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
const CURATORS_SECOND_PEER = '12D3KooWRdP3mMN9KkQCWKFjFxhgpXp8Q2y8zQZkgRYfGQ4bQh3a';
const MEMBER_PEER = '12D3KooWPvHB21rJUKQuPb7sZDCyveJmtsL3PryNN3y99n6hqRNh';
const DAY_MS = 24 * 60 * 60 * 1_000;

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
  vi.spyOn(agent, 'refreshMetaFromCurator').mockResolvedValue(false);
  const page = (quads: Quad[], fromPeerId: string): Promise<void> => (agent as unknown as {
    insertSyncedQuadsAndInvalidateListCache(quads: Quad[], options: { fromPeerId: string }): Promise<void>;
  }).insertSyncedQuadsAndInvalidateListCache(quads, { fromPeerId });
  const fromCurator = async (quads: Quad[], peer = CURATOR_PEER): Promise<void> => {
    if (way === 'page') return page(quads, peer);
    const answered = Object.create(agent, {
      fetchSyncPages: { value: async () => ({ quads, checkpointKey: 'list', resumedFromOffset: 0, completed: true }) },
      node: { value: { libp2p: { getConnections: () => [{ remotePeer: { toString: () => peer } }] } } },
    }) as CuratorMetaRefreshAgent;
    expect(await runCuratorMetaRefreshFromPeer(answered, id, peer, { force: true })).toBe(true);
  };
  /** The values of these rows in the graph's root, as this node also serves them. */
  const held = async (...predicates: readonly string[]): Promise<string[]> => {
    const result = await store.query(`SELECT ?o WHERE { GRAPH <${contextGraphMetaGraphUri(id)}> { <${contextGraphDataGraphUri(id)}> ?p ?o }
      VALUES ?p { ${predicates.map((name) => `<https://dkg.network/ontology#${name}>`).join(' ')} } }`);
    return result.type === 'bindings' ? result.bindings.map((row) => row['o']!).sort() : [];
  };
  return {
    agent, store, id, member, page, fromCurator, list, ...rows,
    counts: async () => (await agent.getContextGraphAllowedAgents(id)).some((address) => address.toLowerCase() === member.toLowerCase()),
    removals: () => held('revokedAgent', 'revokedAgentAt'),
    readmissions: () => held('readmittedAgentAt'),
  };
}

describe.each<Way>(['page', 'refresh'])('a removed member, with the curator\'s lists in a %s', (way) => {
  it('is back with the curator\'s invitation, and stays when the older removal comes again', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    const other = rowsOf(node.id, ethers.Wallet.createRandom().address);
    await node.page([node.removed, node.removedAt(at), other.removed, other.removedAt(at)], MEMBER_PEER);
    expect(await node.counts()).toBe(false);

    const othersRemoval = [other.removed.object, other.removedAt(at).object].sort();
    const update = vi.spyOn(node.store, 'update');
    // Every page of the curator says so again; it is taken in once.
    for (let round = 0; round < 2; round += 1) await node.fromCurator(node.list(2000, node.readmittedAt(at + 1)));
    expect(update.mock.calls.filter(([, options]) => options?.source === 'agent.contextGraph.readmitMember')).toHaveLength(1);
    expect(await node.counts()).toBe(true);
    expect(await node.removals()).toEqual(othersRemoval);

    await node.page([node.removed, node.removedAt(at)], MEMBER_PEER);
    await node.page([node.removed], MEMBER_PEER);
    // Another node of the curator that has not heard of the invitation, or runs an earlier version.
    await node.fromCurator(node.list(2000, node.removed, node.removedAt(at)), CURATORS_SECOND_PEER);
    await node.fromCurator(node.list(2000, node.removed), CURATORS_SECOND_PEER);
    expect(await node.counts()).toBe(true);
    expect(await node.removals()).toEqual(othersRemoval);
    // What the curator stated stays, so that a node of the curator goes on telling the others.
    expect(await node.readmissions()).toEqual([node.readmittedAt(at + 1).object]);
  }, 60_000);

  it('is removed by a later removal, until the curator\'s next invitation', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    await node.fromCurator(node.list(2000, node.readmittedAt(at)));
    await node.page([node.removed, node.removedAt(at - 5)], MEMBER_PEER);
    expect(await node.counts()).toBe(true);

    await node.page([node.removed, node.removedAt(at + 1), node.removedAt(at - 5)], MEMBER_PEER);
    expect(await node.counts()).toBe(false);
    // The curator's other node still knows only the first invitation, and has changed its list since.
    await node.fromCurator(node.list(3000, node.readmittedAt(at)), CURATORS_SECOND_PEER);
    expect(await node.counts()).toBe(false);

    await node.fromCurator(node.list(4000, node.readmittedAt(at), node.readmittedAt(at + 2)));
    expect(await node.counts()).toBe(true);
    await node.fromCurator(node.list(5000, node.readmittedAt(at + 2), node.removed, node.removedAt(at + 3)));
    expect(await node.counts()).toBe(false);
  }, 60_000);

  it('is removed by the curator\'s newer list that states no time', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    await node.fromCurator(node.list(2000, node.readmittedAt(at)));

    await node.fromCurator(node.list(3000, node.readmittedAt(at), node.removed));
    expect(await node.counts()).toBe(false);
    await node.fromCurator(node.list(3000, node.readmittedAt(at)), CURATORS_SECOND_PEER);
    expect(await node.counts()).toBe(false);

    await node.fromCurator(node.list(4000, node.readmittedAt(at + 1)));
    expect(await node.counts()).toBe(true);
    // As a node passes on such a removal: with the time of the readmission that it ends.
    await node.page([node.removed, node.removedAt(at + 1)], MEMBER_PEER);
    expect(await node.counts()).toBe(false);
  }, 60_000);

  it.each([['this node holds one', 1000], ['this node holds none', undefined]])(
    'is removed by the curator\'s list that states neither a time nor a version, when %s', async (_name, heldVersion) => {
      const node = await memberNode(way, heldVersion);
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

  it('is back only with an invitation that the curator states', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    await node.page([node.listed(node.member), node.readmittedAt(at + 1)], MEMBER_PEER);
    expect(await node.readmissions()).toEqual([]);
    // Nor when such a row is in the store already.
    await node.store.insert([node.readmittedAt(at + 1)]);
    await node.page([node.removed, node.removedAt(at)], MEMBER_PEER);
    expect(await node.counts()).toBe(false);

    await node.page([node.listed(node.member), node.readmittedAt(at + 1)], MEMBER_PEER);
    await node.fromCurator(node.list(2000), CURATORS_SECOND_PEER);
    // The list removes the member, whatever else it says.
    await node.fromCurator(node.list(3000, node.readmittedAt(at + 1), node.removed, node.removedAt(at)));
    await node.fromCurator(node.list(4000, node.readmittedAt(at - 1), node.readmittedAt(at)));
    expect(await node.counts()).toBe(false);
  }, 60_000);

  it('is judged without times that lie ahead of the clock', async () => {
    const node = await memberNode(way, 1000);
    await node.page([node.removed, node.removedAt(Date.now() + DAY_MS)], MEMBER_PEER);
    expect(await node.counts()).toBe(false);
    expect(await node.removals()).toEqual([node.removed.object]);
    // Also when such a row is in the store already.
    await node.store.insert([node.removedAt(Date.now() + DAY_MS)]);

    await node.fromCurator(node.list(2000, node.readmittedAt(Date.now() + DAY_MS)));
    expect(await node.counts()).toBe(false);
    await node.fromCurator(node.list(3000, node.readmittedAt(Date.now())));
    expect(await node.counts()).toBe(true);
    expect(await node.removals()).toEqual([]);
  }, 60_000);

  it('stays removed when a later removal arrives while the node takes it back', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    await node.page([node.removed, node.removedAt(at)], MEMBER_PEER);
    const update = node.store.update.bind(node.store);
    vi.spyOn(node.store, 'update').mockImplementation(async (sparql, options) => {
      if (options?.source === 'agent.contextGraph.readmitMember') await node.store.insert([node.removed, node.removedAt(at + 1)]);
      return update(sparql, options);
    });

    await node.fromCurator(node.list(2000, node.readmittedAt(at + 1)));
    expect(await node.counts()).toBe(false);
    expect(await node.removals()).toContain(node.removedAt(at + 1).object);
  }, 60_000);

  it('is taken back again when an interrupted run left the removal in place', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    await node.fromCurator(node.list(2000, node.readmittedAt(at + 1)));
    await node.store.insert([node.removed, node.removedAt(at)]);
    expect(await node.counts()).toBe(false);

    await node.fromCurator(node.list(2000, node.readmittedAt(at + 1)));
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
    const times = async (name: string): Promise<number[]> => {
      const result = await store.query(`SELECT ?o WHERE { GRAPH <${contextGraphMetaGraphUri(id)}> {
        <${contextGraphDataGraphUri(id)}> <https://dkg.network/ontology#${name}> ?o } }`);
      return result.type === 'bindings'
        ? result.bindings.map((row) => Number(row['o']!.match(new RegExp(`^"${wallet.address.toLowerCase()} ([0-9]{13})"`, 'u'))![1])).sort()
        : [];
    };
    return { id, agent, member: wallet.address, times };
  }

  it('states a later time for each removal and invitation, also when its clock was set back', async () => {
    const { id, agent, member, times } = await curatorNode();
    const started = Date.now();
    await agent.removeAgentFromContextGraph(id, member);
    const [removed] = await times('revokedAgentAt');
    expect(removed).toBeGreaterThanOrEqual(started);

    const clock = vi.spyOn(Date, 'now').mockReturnValue(started - 60_000);
    await agent.inviteAgentToContextGraph(id, member);
    expect(await times('readmittedAgentAt')).toEqual([removed! + 1]);
    expect(await times('revokedAgentAt')).toEqual([]);
    expect(await agent.getContextGraphAllowedAgents(id)).toContain(member);

    await agent.removeAgentFromContextGraph(id, member);
    expect(await times('revokedAgentAt')).toEqual([removed! + 2]);
    expect(await agent.getContextGraphAllowedAgents(id)).not.toContain(member);
    clock.mockRestore();
    await agent.inviteAgentToContextGraph(id, member);
    expect((await times('readmittedAgentAt')).at(-1)).toBeGreaterThan(removed! + 2);
    expect(await agent.getContextGraphAllowedAgents(id)).toContain(member);
  }, 60_000);

  it('states nothing for a member that was never removed', async () => {
    const { id, agent, member, times } = await curatorNode();
    const added = ethers.Wallet.createRandom();
    await (agent as unknown as { persistAgentToStore(record: unknown): Promise<void> }).persistAgentToStore(agentFromPrivateKey(added.privateKey, 'added'));
    for (const address of [member, added.address]) await agent.inviteAgentToContextGraph(id, address);
    expect([await times('readmittedAgentAt'), await times('revokedAgentAt')]).toEqual([[], []]);
  }, 60_000);
});

it('looks nothing up for rows that say nothing about removed members', async () => {
  const id = 'readmission-ordinary';
  const { listed, root, version } = rowsOf(id, ethers.Wallet.createRandom().address);
  const store = new OxigraphStore();
  const query = vi.spyOn(store, 'query');
  const removal = root(DKG_ONTOLOGY.DKG_REVOKED_AGENT, '"0x1"');
  const elsewhere = [{ ...removal, subject: 'urn:elsewhere' }, { ...removal, graph: 'urn:elsewhere' }];
  expect(await judgeFormerMembers(store, id, [listed('0x1'), ...version(1), ...elsewhere], true))
    .toEqual({ outdated: new Set(), added: [], readmitted: new Map() });
  expect(query).not.toHaveBeenCalled();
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
