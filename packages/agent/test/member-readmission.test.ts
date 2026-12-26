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
import { judgeFormerMembers, readmissionTime, removalRows } from '../src/member-readmission.js';
import { signedPeerWalletsOf } from '../src/private-graph-member-proof.js';
import { RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1 } from '../src/private-roster-version.js';
import { sharedMemoryCompletionFields } from '../src/sync/shared-memory-completion.js';

const CURATOR_PEER = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
const CURATORS_SECOND_PEER = '12D3KooWRdP3mMN9KkQCWKFjFxhgpXp8Q2y8zQZkgRYfGQ4bQh3a';
const MEMBER_PEER = '12D3KooWPvHB21rJUKQuPb7sZDCyveJmtsL3PryNN3y99n6hqRNh';
const DAY_MS = 24 * 60 * 60 * 1_000;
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
  const page = (quads: Quad[], fromPeerId: string): Promise<void> => (agent as unknown as {
    insertSyncedQuadsAndInvalidateListCache(quads: Quad[], options: { fromPeerId: string }): Promise<void>;
  }).insertSyncedQuadsAndInvalidateListCache(quads, { fromPeerId });
  /** How often this node asks the curator for its list after such a page. */
  const asks = async (quads: Quad[], fromPeerId: string): Promise<number> => {
    askCurator.mockClear();
    await page(quads, fromPeerId);
    return askCurator.mock.calls.filter(([asked]) => asked === id).length;
  };
  const fromCurator = async (quads: Quad[], peer = CURATOR_PEER, succeeds = true): Promise<void> => {
    if (way === 'page') return page(quads, peer);
    const answered = Object.create(agent, {
      fetchSyncPages: { value: async () => ({ quads, checkpointKey: 'list', resumedFromOffset: 0, completed: true }) },
      node: { value: { libp2p: { getConnections: () => [{ remotePeer: { toString: () => peer } }] } } },
    }) as CuratorMetaRefreshAgent;
    expect(await runCuratorMetaRefreshFromPeer(answered, id, peer, { force: true })).toBe(succeeds);
  };
  /** The values of these rows in the graph's root, as this node also serves them. */
  const held = async (...predicates: readonly string[]): Promise<string[]> => {
    const result = await store.query(`SELECT ?o WHERE { GRAPH <${contextGraphMetaGraphUri(id)}> { <${contextGraphDataGraphUri(id)}> ?p ?o }
      VALUES ?p { ${predicates.map((name) => `<https://dkg.network/ontology#${name}>`).join(' ')} } }`);
    return result.type === 'bindings' ? result.bindings.map((row) => row['o']!).sort() : [];
  };
  return {
    agent, store, id, member, page, asks, fromCurator, list, ...rows,
    counts: async () => (await agent.getContextGraphAllowedAgents(id)).some((address) => address.toLowerCase() === member.toLowerCase()),
    /** The number of members this node takes back from now on, each with an update of its own. */
    takenBack: () => {
      const update = vi.spyOn(store, 'update');
      return () => update.mock.calls.filter(([, options]) => options?.source === 'agent.contextGraph.readmitMember').length;
    },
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
    const takenBack = node.takenBack();
    // Every page of the curator says so again; it is taken in once.
    for (let round = 0; round < 2; round += 1) await node.fromCurator(node.list(2000, node.readmittedAt(at + 1)));
    expect(takenBack()).toBe(1);
    expect(await node.counts()).toBe(true);
    expect(await node.removals()).toEqual(othersRemoval);

    await node.page([node.removed, node.removedAt(at)], MEMBER_PEER);
    await node.page([node.removed], MEMBER_PEER);
    // Only the curator's newer list counts without a time.
    await node.page([node.removed, ...node.version(3000)], MEMBER_PEER);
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
    await node.fromCurator(node.list(4000, node.readmittedAt(at + 1)), CURATORS_SECOND_PEER);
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
    // A node of the curator with an earlier version keeps the older removal next to the invitation.
    await node.fromCurator(node.list(6000, node.readmittedAt(at + 2), node.removed, node.removedAt(at + 1)), CURATORS_SECOND_PEER);
    expect(await node.counts()).toBe(true);
    expect(await node.removals()).toEqual([]);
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

  it('is removed by the curator\'s newer list, also when the time lies ahead of the clock', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    await node.fromCurator(node.list(2000, node.readmittedAt(at)));
    const ahead = node.removedAt(Date.now() + 6 * 60_000);
    // From another member's node such a time does not count, but the newer list makes this node ask the curator.
    await node.page(node.version(2000), MEMBER_PEER);
    expect(await node.asks(node.version(2000), MEMBER_PEER)).toBe(0);
    expect(await node.asks([node.removed, ahead, ...node.version(3000)], MEMBER_PEER)).toBe(1);
    expect(await node.counts()).toBe(true);

    // The same list a second time changes nothing.
    for (let round = 0; round < 2; round += 1) {
      await node.fromCurator(node.list(3000, node.readmittedAt(at), node.removed, ahead));
      expect(await node.counts()).toBe(false);
    }
    await node.fromCurator(node.list(4000, node.readmittedAt(at), node.readmittedAt(at + 1)));
    expect(await node.counts()).toBe(true);
  }, 60_000);

  it('is not removed for a moment by the older removal on the list with the invitation', async () => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
    const update = node.store.update.bind(node.store);
    vi.spyOn(node.store, 'update').mockImplementation(async (sparql, options) => {
      if (options?.source === 'agent.contextGraph.readmitMember') throw new Error('the store is busy');
      return update(sparql, options);
    });
    const list = node.list(2000, node.readmittedAt(at), node.removed, node.removedAt(at - 1));
    if (way === 'page') await expect(node.fromCurator(list)).rejects.toThrow('the store is busy');
    else await node.fromCurator(list, CURATOR_PEER, false);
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

  it.each<[string, string, boolean, (node: MemberNode, at: number) => Quad[]]>([
    ['older removal', MEMBER_PEER, true, (node, at) => [node.removed, node.removedAt(at - 1)]],
    ['removal without a time', MEMBER_PEER, true, (node) => [node.removed]],
    ['later removal', MEMBER_PEER, false, (node, at) => [node.removed, node.removedAt(at + 1)]],
    ['older removal, from another node of the curator,', CURATORS_SECOND_PEER, true, (node, at) => node.list(1500, node.removed, node.removedAt(at - 1))],
    ['removal without a time, from the curator\'s newer list,', CURATORS_SECOND_PEER, false, (node) => node.list(3000, node.removed)],
  ])('is judged by the invitation that arrives while a page is being stored: %s', async (_name, peer, isBack, rows) => {
    const node = await memberNode(way, 1000);
    const at = Date.now() - 10_000;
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
    const list = node.list(2000, ...all.map((rows) => rows.readmittedAt(at + 1)));
    const update = node.store.update.bind(node.store);
    let runs = 0;
    vi.spyOn(node.store, 'update').mockImplementation(async (sparql, options) => {
      if (options?.source === 'agent.contextGraph.readmitMember' && (runs += 1) === 2) throw new Error('the store is busy');
      return update(sparql, options);
    });

    if (way === 'page') await expect(node.fromCurator(list)).rejects.toThrow('the store is busy');
    else await node.fromCurator(list, CURATOR_PEER, false);
    expect(await node.removals()).toEqual([second!, node].flatMap((rows) => [rows.removed.object, rows.removedAt(at).object]).sort());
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
  ].map((order) => [order.join(', '), order] as const);
  describe.each([['another member', MEMBER_PEER], ['the curator', CURATOR_PEER]])('with one row per page of %s', (_name, peer) => {
    it.each(orders)('counts by the later time, in this order: %s', async (_order, order) => {
      const node = await memberNode('page', 1000);
      const at = Date.now() - 10_000;
      const other = rowsOf(node.id, ethers.Wallet.createRandom().address);
      const arrive: Record<string, () => Promise<void>> = {
        [removal!]: async () => { for (const rows of [node, other]) await node.page([rows.removed], peer); },
        [time!]: () => node.page([node.removedAt(at - 1), other.removedAt(at + 1)], peer),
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
    await node.page([node.removed, node.removedAt(at - 1)], MEMBER_PEER);
    // A later removal, its time or both can follow on the next page.
    expect(await node.asks([node.readmittedAt(at)], CURATOR_PEER)).toBe(1);
    expect(await node.asks([node.readmittedAt(at), node.removed], CURATOR_PEER)).toBe(1);
    expect(await node.counts()).toBe(false);
    await node.fromCurator(node.list(2000, node.readmittedAt(at)));
    expect(await node.counts()).toBe(true);
    expect(await node.asks([node.removed], CURATOR_PEER)).toBe(1);
    expect(await node.counts()).toBe(true);

    // These leave nothing open.
    expect(await node.asks([node.readmittedAt(at)], CURATOR_PEER)).toBe(0);
    expect(await node.asks([node.removed, node.removedAt(at - 1)], CURATOR_PEER)).toBe(0);
    expect(await node.asks([node.removed, ...node.version(2000)], CURATOR_PEER)).toBe(0);
    expect(await node.asks([node.readmittedAt(at + 1), node.removed], MEMBER_PEER)).toBe(0);
    expect(await node.counts()).toBe(true);
    expect(await node.asks([node.removed, node.removedAt(at + 1)], CURATOR_PEER)).toBe(0);
    expect(await node.asks([node.readmittedAt(at), node.removed], CURATOR_PEER)).toBe(0);
    expect(await node.counts()).toBe(false);
  }, 60_000);

  it('is back with a page of the curator when the list has no version', async () => {
    const node = await memberNode('page');
    const at = Date.now() - 10_000;
    await node.page([node.removed, node.removedAt(at)], MEMBER_PEER);
    expect(await node.asks(node.list(undefined, node.readmittedAt(at + 1)), CURATOR_PEER)).toBe(0);
    expect(await node.counts()).toBe(true);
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
    return { id, agent, store, member: wallet.address, othersRemoval, served, stated, times };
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

  it('takes back a member who was removed with an earlier version, and so do the other nodes', async () => {
    const { id, agent, store, member, served, times } = await curatorNode();
    const replica = await startNode();
    signedPeerWalletsOf(replica.agent).note(id, CURATOR_PEER, agent.getDefaultAgentAddress()!);
    const page = (quads: Quad[], fromPeerId: string): Promise<void> => (replica.agent as unknown as {
      insertSyncedQuadsAndInvalidateListCache(quads: Quad[], options: { fromPeerId: string }): Promise<void>;
    }).insertSyncedQuadsAndInvalidateListCache(quads, { fromPeerId });
    const { removed } = rowsOf(id, member);
    await replica.store.insert([...await served(), removed]);
    // An earlier version writes the removal without its time.
    await agent.removeAgentFromContextGraph(id, member);
    await store.deleteByPattern({ graph: removed.graph, subject: removed.subject, predicate: 'https://dkg.network/ontology#revokedAgentAt' });
    for (const node of [agent, replica.agent]) expect(await node.getContextGraphAllowedAgents(id)).not.toContain(member);

    const started = Date.now();
    await agent.inviteAgentToContextGraph(id, member);
    const [readmitted, ...more] = await times('readmittedAgentAt');
    expect(readmitted).toBeGreaterThanOrEqual(started);
    expect(more).toEqual([]);
    await page(await served(), CURATOR_PEER);
    for (const node of [agent, replica.agent]) expect(await node.getContextGraphAllowedAgents(id)).toContain(member);
    await page([removed], MEMBER_PEER);
    expect(await replica.agent.getContextGraphAllowedAgents(id)).toContain(member);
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
  const { readmittedAt } = rowsOf(id, ethers.Wallet.createRandom().address);
  const row = readmittedAt(Date.now());
  expect(await judgeFormerMembers(new OxigraphStore(), id, [row], 'other-node'))
    .toEqual({ outdated: new Set([row]), added: [], pending: undefined, askCurator: false });
});

it('reads only the rows about the member who is removed or invited', async () => {
  const id = 'readmission-one';
  const store = new OxigraphStore();
  const [member, other] = [1, 2].map(() => ethers.Wallet.createRandom().address);
  const at = Date.now() + 60_000;
  await store.insert([[member!, at] as const, [other!, at + 60_000] as const].flatMap(([address, atMs]) => {
    const { removed, removedAt, readmittedAt } = rowsOf(id, address);
    return [removed, removedAt(atMs), { ...readmittedAt(atMs), graph: LOCAL_READMISSIONS }];
  }));
  const query = vi.spyOn(store, 'query');
  expect(await readmissionTime(store, id, member!)).toBe(at + 1);
  expect((await removalRows(store, id, member!)).map(({ object }) => object)).toEqual([`"${member}"`, `"${member!.toLowerCase()} ${at + 1}"`]);
  for (const { value } of query.mock.results) expect((await value as { bindings: unknown[] }).bindings).toHaveLength(3);
  await expect(readmissionTime(store, id, '0x1')).rejects.toThrow('invalid address');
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
