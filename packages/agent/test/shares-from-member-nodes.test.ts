// SPDX-License-Identifier: Apache-2.0

/** Real nodes of a private graph: what one gets from a member's node that its user names, while the owner's node is off. */
import { expect, describe, it, vi } from 'vitest';
import { contextGraphSharedMemoryMetaUri } from '@origintrail-official/dkg-core';
import { SHARE_STATEMENT_PREDICATE } from '@origintrail-official/dkg-publisher';
import { AGENT_REGISTRY_GRAPH } from '../src/profile.js';
import { connect, eventually, privateGraph, received, savedRows, share, sharedChain, shareKeyWith, startNode, stopNodesAfterEach } from './_helpers/listed-member-nodes.js';
import type { RuleNode } from './_helpers/graph-rule-nodes.js';

const DKG = 'https://dkg.network/ontology#';

stopNodesAfterEach();

/** The node has the other one's profile, and lists its agent in the phonebook. */
async function knowsProfileOf(node: RuleNode, other: RuleNode): Promise<void> {
  const subject = `did:dkg:agent:${other.address}`;
  await node.agent.store.insert([
    { subject, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: `${DKG}Agent`, graph: AGENT_REGISTRY_GRAPH },
    { subject, predicate: `${DKG}peerId`, object: `"${other.agent.peerId}"`, graph: AGENT_REGISTRY_GRAPH },
    { subject, predicate: `${DKG}agentAddress`, object: `"${other.address}"`, graph: AGENT_REGISTRY_GRAPH },
  ]);
  const listed = await node.agent.discovery.findAgentAddressesByPeerId(other.agent.peerId);
  expect(listed.map((agent) => agent.toLowerCase())).toContain(other.address.toLowerCase());
}

/** The listed member's node follows the graph, joins by itself, and has the graph's metadata. */
async function follow(node: RuleNode, contextGraphId: string, onChainId: string): Promise<void> {
  node.agent.subscribeToContextGraph(contextGraphId, { onChainId });
  expect(await eventually(() => node.agent.hasConfirmedMetaState(contextGraphId).catch(() => false), Boolean, 40_000)).toBe(true);
}

const statementsAt = async (node: RuleNode, contextGraphId: string): Promise<number> => {
  const result = await node.agent.store.query(
    `SELECT ?share WHERE { GRAPH <${contextGraphSharedMemoryMetaUri(contextGraphId)}> { ?share <${SHARE_STATEMENT_PREDICATE}> ?statement } }`);
  return result.type === 'bindings' ? result.bindings.length : -1;
};

describe('a member\'s node that the user names', () => {
  it('brings the shares of the owner and of the member while the owner\'s node is off, and tells its peers nothing', async () => {
    const chain = sharedChain();
    const kept = savedRows();
    const [owner, member, late] = [await startNode('Owner', chain), await startNode('Member', chain), await startNode('Late', chain, kept)];
    await connect(member.agent, owner.agent);
    await connect(late.agent, owner.agent);
    const { contextGraphId, onChainId } = await privateGraph(owner.agent, owner.address, { allowedAgents: [member.address, late.address] });
    for (const node of [member, late]) {
      await shareKeyWith(owner.agent, node.agent, node.address);
      await follow(node, contextGraphId, onChainId);
    }
    for (const node of [owner, late]) await shareKeyWith(member.agent, node.agent, node.address);
    await late.agent.stop();

    await share(owner.agent, contextGraphId, 'from-owner');
    expect(await received(member.agent, contextGraphId, 'from-owner', 40_000)).toEqual(['"from-owner"']);
    await share(member.agent, contextGraphId, 'from-member');
    expect(await statementsAt(member, contextGraphId)).toBe(2);
    const ownersPeer = owner.agent.peerId;
    await owner.agent.stop();

    // The late member's node comes back without what was shared meanwhile.
    const again = await startNode('Late', chain, { wallet: late.wallet, dataDir: late.dataDir, ...kept });
    await connect(again.agent, member.agent);
    await knowsProfileOf(again, member);
    expect(await again.agent.isMemberPeerOf(contextGraphId, member.agent.peerId)).toBe(true);
    expect(await again.agent.isMemberPeerOf(contextGraphId, ownersPeer)).toBe(false);
    expect(await again.agent.isMemberPeerOf(contextGraphId, again.agent.peerId)).toBe(false);
    expect(await statementsAt(again, contextGraphId)).toBe(0);

    const [receipt, notice] = [vi.spyOn(again.agent, 'maybeEmitSwmShareAck'), vi.spyOn(again.agent, 'noticeSwmFollowersAfterApplyV1')];
    const [first, joined] = await Promise.all([1, 2].map(() => again.agent.takeProvenSharesOf(contextGraphId, member.agent.peerId)));
    expect(first).toMatchObject({ takenShares: 2, insertedTriples: 2, withoutProof: 0, completed: true });
    expect(joined).toBe(first);
    for (const name of ['from-owner', 'from-member']) expect(await received(again.agent, contextGraphId, name)).toEqual([`"${name}"`]);
    for (const toOthers of [receipt, notice]) expect(toOthers).not.toHaveBeenCalled();
    expect(await again.agent.takeProvenSharesOf(contextGraphId, member.agent.peerId)).toMatchObject({ takenShares: 0, withoutProof: 0, completed: true });
  }, 180_000);

  it('brings them to the owner\'s node, too, after that has lost its shared memory', async () => {
    const chain = sharedChain();
    const [owner, member] = [await startNode('Owner', chain), await startNode('Member', chain)];
    await connect(member.agent, owner.agent);
    const { contextGraphId, onChainId } = await privateGraph(owner.agent, owner.address, { allowedAgents: [member.address] });
    await shareKeyWith(owner.agent, member.agent, member.address);
    await follow(member, contextGraphId, onChainId);
    await share(owner.agent, contextGraphId, 'from-owner');
    expect(await received(member.agent, contextGraphId, 'from-owner', 40_000)).toEqual(['"from-owner"']);

    for (const graph of (await owner.agent.store.listGraphs()).filter((name) => name.includes(`${contextGraphId}/_shared_memory`))) {
      await owner.agent.store.dropGraph(graph);
    }
    await owner.agent.stop();
    const again = await startNode('Owner', chain, { wallet: owner.wallet, dataDir: owner.dataDir });
    await connect(again.agent, member.agent);
    await knowsProfileOf(again, member);
    expect(await statementsAt(again, contextGraphId)).toBe(0);
    expect(await again.agent.isMemberPeerOf(contextGraphId, member.agent.peerId)).toBe(true);
    expect(await again.agent.takeProvenSharesOf(contextGraphId, member.agent.peerId)).toMatchObject({ takenShares: 1, withoutProof: 0, completed: true });
    expect(await received(again.agent, contextGraphId, 'from-owner')).toEqual(['"from-owner"']);
    expect(await statementsAt(again, contextGraphId)).toBe(1);
  }, 180_000);
});
