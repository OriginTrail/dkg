// SPDX-License-Identifier: Apache-2.0
/**
 * The members of a private graph are the wallet addresses that its owner adds or
 * lets in, the owner first of all. An invitation by node id does not start a list
 * of node ids there; one that the owner wrote when it made the graph stays, and
 * takes the node in. In every other graph an invitation works as before.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKG_ONTOLOGY, contextGraphDataUri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
import { CONTEXT_GRAPH_NODE_LIST_INCOMPLETE_CODE, DKGAgent } from '../src/index.js';
import { admitMember, askSync, graphsHolding, shareText, textsRead, type RuleNode } from './_helpers/graph-rule-nodes.js';
import { connect, eventually, isApproved, joinState, sharedChain, startNode, stopNodes } from './_helpers/listed-member-nodes.js';

const PEER = '12D3KooWRdP3mMN9KkQCWKFjFxhgpXp8Q2y8zQZkgRYfGQ4bQh3a';
const OTHER_PEER = '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6';
const sorted = (values: readonly string[]) => [...values].sort();

/** Three nodes that know each other's keys from their profiles, as nodes of one network do. */
async function threeNodes(): Promise<[RuleNode, RuleNode, RuleNode]> {
  const chain = sharedChain();
  const nodes: [RuleNode, RuleNode, RuleNode] = [
    await startNode('owner', chain), await startNode('first', chain), await startNode('second', chain),
  ];
  const [owner, first, second] = nodes;
  for (const { agent } of nodes) await agent.publishProfile();
  await connect(first.agent, owner.agent);
  await connect(second.agent, owner.agent);
  await connect(second.agent, first.agent);
  for (const from of nodes) for (const to of nodes) {
    if (from !== to) await to.agent.cacheVerifiedJoinEncryptionKeys(await from.agent.signJoinRequest('elsewhere', from.address), from.agent.peerId);
  }
  return nodes;
}

/** The agent of a member that the owner added by address asks to join, which needs nobody's approval; ends when its node has the metadata. */
async function joinAsAdded(owner: RuleNode, member: RuleNode, id: string): Promise<void> {
  await member.agent.forwardJoinRequest(id, await member.agent.signJoinRequest(id, member.address), 'member', owner.agent.peerId);
  expect(await eventually(() => joinState(member.agent, id, member.address), isApproved)).toMatchObject({ status: 'approved' });
  expect(await eventually(() => member.agent.hasConfirmedMetaState(id).catch(() => false), Boolean, 30_000)).toBe(true);
}

const listOf = (node: RuleNode, id: string) => node.agent.getContextGraphAllowedPeers(id);

describe.each([['on the chain', true], ['not on the chain', false]] as const)('a private graph %s whose owner is still alone', (_where, registered) => {
  let nodes: [RuleNode, RuleNode, RuleNode];
  beforeAll(async () => { nodes = await threeNodes(); }, 90_000);
  afterAll(stopNodes, 60_000);

  it('is shared by all three after an invitation by node id, a join by code and a member added by address', async () => {
    const [owner, first, second] = nodes;
    const id = `${owner.address.toLowerCase()}/together`;
    await owner.agent.createContextGraph({ id, name: id, accessPolicy: 1, callerAgentAddress: owner.address });
    if (registered) await owner.agent.registerContextGraph(id, { callerAgentAddress: owner.address });

    const answer = await owner.agent.inviteToContextGraph(id, first.agent.peerId, owner.address);
    expect(await listOf(owner, id)).toBeNull();
    // Until its agent joins, the invited node gets nothing of the graph.
    await shareText(owner.agent, id, 'alone', 'before anybody joined');
    expect(await askSync(first, owner, id)).not.toContain('before anybody joined');
    expect(await graphsHolding(first.agent, id, 'before anybody joined')).toEqual([]);
    await owner.agent.assertion.discard(id, 'alone').catch(() => undefined);

    await admitMember(owner, first, id);
    await owner.agent.inviteAgentToContextGraph(id, second.address, owner.address);
    await joinAsAdded(owner, second, id);
    expect(await listOf(owner, id)).toBeNull();
    await shareText(owner.agent, id, 'from-owner', 'from the owner');
    await shareText(first.agent, id, 'from-first', 'from the first');
    await shareText(second.agent, id, 'from-second', 'from the second');
    for (const node of nodes) for (const text of ['from the owner', 'from the first', 'from the second']) {
      expect(await eventually(
        () => textsRead(node.agent, { contextGraphId: id, includeSharedMemory: true, callerAgentAddress: node.address }),
        (rows) => rows.includes(`"${text}"`), 40_000,
      )).toContain(`"${text}"`);
    }
    expect(answer).toEqual({ nodeListed: false });
  }, 180_000);

  it('is still shared with the member who joined before, after the owner invites another node', async () => {
    const [owner, first, second] = nodes;
    const id = `${owner.address.toLowerCase()}/one-more`;
    await owner.agent.createContextGraph({ id, name: id, accessPolicy: 1, callerAgentAddress: owner.address });
    if (registered) await owner.agent.registerContextGraph(id, { callerAgentAddress: owner.address });
    await admitMember(owner, first, id);
    const arrives = async (name: string, text: string) => {
      await shareText(owner.agent, id, name, text);
      return eventually(() => graphsHolding(first.agent, id, text), (graphs) => graphs.length > 0, 30_000);
    };
    expect(await arrives('before', 'before the invitation')).not.toEqual([]);

    const answer = await owner.agent.inviteToContextGraph(id, second.agent.peerId, owner.address);
    expect(await arrives('after', 'after the invitation')).not.toEqual([]);
    expect(await listOf(owner, id)).toBeNull();
    expect(await graphsHolding(second.agent, id, 'after the invitation')).toEqual([]);
    expect(answer).toEqual({ nodeListed: false });
  }, 120_000);

  it(`${registered ? 'takes in a member added by address that only subscribes' : 'takes in a member added by address once it asks to join; it cannot subscribe before'}`, async () => {
    const [owner, , second] = nodes;
    const id = `${owner.address.toLowerCase()}/subscribes`;
    await owner.agent.createContextGraph({ id, name: id, accessPolicy: 1, callerAgentAddress: owner.address });
    if (registered) await owner.agent.registerContextGraph(id, { callerAgentAddress: owner.address });
    const answer = await owner.agent.inviteToContextGraph(id, second.agent.peerId, owner.address);
    expect(await listOf(owner, id)).toBeNull();
    await owner.agent.inviteAgentToContextGraph(id, second.address, owner.address);

    // The check of the subscribe route.
    const admission = await second.agent.resolveContextGraphSubscriptionBootstrapAuthority(id, {
      callerAgentAddress: second.address, allowSubscriptionFallback: false, connectToOwner: true,
    });
    if (registered) {
      expect(admission).toMatchObject({ outcome: 'allowed', reason: 'chain-participant' });
      second.agent.subscribeToContextGraph(id, { syncMode: 'always-on', onChainId: String((admission as { onChainId?: bigint }).onChainId) });
      expect(await eventually(() => joinState(second.agent, id, second.address), isApproved, 40_000)).toMatchObject({ status: 'approved', origin: 'automatic' });
      expect(await eventually(() => second.agent.hasConfirmedMetaState(id).catch(() => false), Boolean, 30_000)).toBe(true);
    } else {
      expect(admission).toMatchObject({ outcome: 'unavailable' });
      expect(await joinState(second.agent, id, second.address)).toBeNull();
      await joinAsAdded(owner, second, id);
    }
    await shareText(owner.agent, id, 'owner-says', 'for the subscriber');
    await shareText(second.agent, id, 'member-says', 'from the subscriber');
    for (const node of [owner, second]) for (const text of ['for the subscriber', 'from the subscriber']) {
      expect(await eventually(
        () => textsRead(node.agent, { contextGraphId: id, includeSharedMemory: true, callerAgentAddress: node.address }),
        (rows) => rows.includes(`"${text}"`), 40_000,
      )).toContain(`"${text}"`);
    }
    expect(answer).toEqual({ nodeListed: false });
  }, 180_000);
});

describe('a private graph that its owner made with a list of node ids', () => {
  let nodes: [RuleNode, RuleNode, RuleNode];
  beforeAll(async () => { nodes = await threeNodes(); }, 90_000);
  afterAll(stopNodes, 60_000);

  it.each([['on the chain', true], ['not on the chain', false]] as const)('keeps to that list, and an invitation adds to it (%s)', async (_where, registered) => {
    const [owner, first, second] = nodes;
    const id = `${owner.address.toLowerCase()}/listed-${registered}`;
    await owner.agent.createContextGraph({
      id, name: id, accessPolicy: 1, callerAgentAddress: owner.address, allowedPeers: [first.agent.peerId],
    });
    if (registered) await owner.agent.registerContextGraph(id, { callerAgentAddress: owner.address });
    expect(sorted((await listOf(owner, id))!)).toEqual(sorted([owner.agent.peerId, first.agent.peerId]));
    await admitMember(owner, first, id);
    await shareText(owner.agent, id, 'two', 'for the two');
    expect(await eventually(() => graphsHolding(first.agent, id, 'for the two'), (graphs) => graphs.length > 0, 30_000)).not.toEqual([]);

    // A member whose node is not on the list: nothing is shared past it, and its node takes and shows nothing.
    await owner.agent.inviteAgentToContextGraph(id, second.address, owner.address);
    await expect(shareText(owner.agent, id, 'three', 'for all three')).rejects.toMatchObject({
      code: CONTEXT_GRAPH_NODE_LIST_INCOMPLETE_CODE, agentAddresses: [second.address],
    });
    expect(await askSync(second, owner, id)).not.toContain('for the two');
    expect(await graphsHolding(second.agent, id, 'for the two')).toEqual([]);

    expect(await owner.agent.inviteToContextGraph(id, second.agent.peerId, owner.address)).toBeUndefined();
    expect(sorted((await listOf(owner, id))!)).toEqual(sorted(nodes.map(({ agent }) => agent.peerId)));
    await joinAsAdded(owner, second, id);
    await first.agent.refreshMetaFromCurator(id, { force: true });
    await owner.agent.assertion.promote(id, 'three');
    for (const node of [first, second]) {
      expect(await eventually(() => graphsHolding(node.agent, id, 'for all three'), (graphs) => graphs.length > 0, 30_000)).not.toEqual([]);
    }
  }, 150_000);
});

describe('an invitation by node id on the owner\'s node', () => {
  const agents: DKGAgent[] = [];
  afterEach(async () => { for (const agent of agents.splice(0)) await agent.stop().catch(() => undefined); });

  async function graph(accessPolicy: 0 | 1, id = 'invited') {
    const agent = await DKGAgent.create({ name: 'InvitingOwner', chainAdapter: new MockChainAdapter() });
    agents.push(agent);
    await agent.start();
    const owner = (await agent.registerAgent('owner')).agentAddress;
    await agent.createContextGraph({ id, name: id, accessPolicy, callerAgentAddress: owner });
    const invite = (peer: string, caller = owner) => agent.inviteToContextGraph(id, peer, caller);
    return { agent, id, invite, list: () => agent.getContextGraphAllowedPeers(id) };
  }

  it('lists nobody in a private graph, however often it is made', async () => {
    const { invite, list } = await graph(1);
    const answers: unknown[] = [];
    for (const peer of [PEER, OTHER_PEER, PEER]) {
      answers.push(await invite(peer));
      expect(await list()).toBeNull();
    }
    expect(answers).toEqual([{ nodeListed: false }, { nodeListed: false }, { nodeListed: false }]);
  });

  it('is still refused to anybody but the owner, and for something that is no node id', async () => {
    const { invite } = await graph(1);
    await expect(invite(PEER, `0x${'12'.repeat(20)}`)).rejects.toThrow('Only the context graph creator');
    await expect(invite('no-node-id')).rejects.toThrow('Invalid peer ID format');
  });

  it('adds to the list that the graph already has', async () => {
    const { agent, id, invite, list } = await graph(1);
    await agent.store.insert([agent.peerId, PEER].map((peer) => ({
      subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.DKG_ALLOWED_PEER, object: `"${peer}"`, graph: contextGraphMetaUri(id),
    })));
    expect(await invite(OTHER_PEER)).toBeUndefined();
    expect(await invite(OTHER_PEER)).toBeUndefined();
    expect(sorted((await list())!)).toEqual(sorted([agent.peerId, PEER, OTHER_PEER]));
  });

  it('starts the list in a public graph', async () => {
    const { agent, invite, list } = await graph(0);
    expect(await invite(PEER)).toBeUndefined();
    expect(sorted((await list())!)).toEqual(sorted([agent.peerId, PEER]));
  });

  it('starts the list in a private graph without any wallet address', async () => {
    const { agent, id, invite, list } = await graph(1);
    await agent.store.deleteByPattern({
      graph: contextGraphMetaUri(id), subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
    });
    expect(await invite(PEER)).toBeUndefined();
    expect(sorted((await list())!)).toEqual(sorted([agent.peerId, PEER]));
  });
});
