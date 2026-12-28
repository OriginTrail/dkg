// SPDX-License-Identifier: Apache-2.0
/**
 * Real agents over libp2p and one in-memory chain (#2862): a member the curator
 * added by wallet address only subscribes, and receives the private graph's
 * Shared Working Memory without anybody handing it the curator's peer id.
 */
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  encodeCuratorNodeProofResponse,
  signCuratorNodeProof,
  PROTOCOL_CURATOR_NODE_PROOF,
} from '../src/curator-node-proof.js';
import type { ContextGraphSubscriptionRecord, DKGAgent } from '../src/index.js';
import { LISTED_MEMBER_JOIN_START_DELAY_MS } from '../src/listed-member-join.js';
import {
  connect, eventually, isApproved, joinMessagesOf, joinState, privateGraph, proofQuestionsOf, received, share, sharedChain, shareKeyWith, sleep,
  startNode, subscribeAndLook, stopNodesAfterEach,
} from './_helpers/listed-member-nodes.js';

stopNodesAfterEach();

describe('what a member received', () => {
  /** A member whose reads give these values in turn, and the last one from then on. */
  const reading = (...values: string[]) => {
    const query = vi.fn(async () => ({ bindings: [{ name: values.length > 1 ? values.shift()! : values[0]! }] }));
    return { query } as unknown as DKGAgent;
  };

  it('is the shared value itself: the test waits for it, and sees a stale one', async () => {
    expect(await received(reading('"before"', '"before"', '"after"'), 'graph', 'after')).toEqual(['"after"']);
    expect(await received(reading('"before"'), 'graph', 'after', 300)).toEqual(['"before"']);
  });
});

describe('a member listed by wallet address (#2862)', () => {
  it('receives what was shared before it subscribed, and a later update, by subscribing alone', async () => {
    const chain = sharedChain();
    // The registering wallet is not the curator's: a node may register with a shared one.
    const curator = await startNode('Curator', chain, { signer: ethers.Wallet.createRandom().address });
    const member = await startNode('Member', chain);
    const looked = vi.spyOn(member.agent, 'awaitsSubscribedMetadata');
    const asked = proofQuestionsOf(member.agent);
    const requests = joinMessagesOf(member.agent);
    await connect(member.agent, curator.agent);
    await shareKeyWith(curator.agent, member.agent, member.address);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    await share(curator.agent, contextGraphId, 'before');
    // Its node has the graph in its catalogue, and finds its agent on the list.
    member.agent.recordDiscoveredContextGraph(contextGraphId, { onChainId });
    expect(await member.agent.resolveMemberListing(contextGraphId, new AbortController().signal))
      .toEqual({ kind: 'listed', agents: [member.address] });
    // Without a subscription that changes nothing there: in the time of an attempt none begins, and nothing goes out.
    await sleep(LISTED_MEMBER_JOIN_START_DELAY_MS + 1_500);
    expect(looked).not.toHaveBeenCalled();
    expect(asked()).toEqual([]);
    expect(requests()).toEqual([]);
    expect(await joinState(member.agent, contextGraphId, member.address)).toBeNull();

    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved))
      .toMatchObject({ status: 'approved', curatorPeerId: curator.agent.peerId });
    expect(looked).toHaveBeenCalled();
    expect(asked()).toEqual([curator.agent.peerId]);
    expect(requests()).toMatchObject([
      { to: curator.agent.peerId, message: { contextGraphId, delegation: { agentAddress: member.address } } },
    ]);
    expect(await eventually(() => member.agent.hasConfirmedMetaState(contextGraphId), Boolean)).toBe(true);
    // The graph is quiet until then: no later update brings it.
    expect(await received(member.agent, contextGraphId, 'before', 60_000)).toEqual(['"before"']);
    await share(curator.agent, contextGraphId, 'after');
    expect(await received(member.agent, contextGraphId, 'after')).toEqual(['"after"']);
  }, 150_000);

  it('brings the curator the member\'s encryption key, without which it cannot share at all', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { participantAgents: [member.address] },
    );
    await expect(share(curator.agent, contextGraphId, 'first')).rejects.toThrow(/encryption key/);
    await connect(member.agent, curator.agent);
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved))
      .toMatchObject({ status: 'approved' });
    expect(await eventually(() => member.agent.hasConfirmedMetaState(contextGraphId), Boolean)).toBe(true);
    await share(curator.agent, contextGraphId, 'first');
    expect(await received(member.agent, contextGraphId, 'first')).toEqual(['"first"']);
  }, 90_000);

  it('asks nobody while it is not listed, and joins once it is', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, {});
    const asked = proofQuestionsOf(member.agent);
    const requests = joinMessagesOf(member.agent);
    await subscribeAndLook(
      member.agent, contextGraphId, onChainId, { kind: 'not-yet', unlisted: true }, 'names no agent whose key this node holds',
    );
    expect(asked()).toEqual([]);
    // To no peer: one that refuses a request keeps nothing of it.
    expect(requests()).toEqual([]);

    await shareKeyWith(curator.agent, member.agent, member.address);
    await curator.agent.inviteAgentToContextGraph(contextGraphId, member.address, curator.address);
    // The next attempt comes by itself, some seconds later.
    expect(await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved, 40_000))
      .toMatchObject({ status: 'approved' });
    expect(requests()).toMatchObject([
      { to: curator.agent.peerId, message: { contextGraphId, delegation: { agentAddress: member.address } } },
    ]);
  }, 90_000);

  it('joins after a restart that restored the subscription', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const subscriptions = new Map<string, ContextGraphSubscriptionRecord>();
    const before = await startNode('Member', chain, { subscriptions });
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [before.address] },
    );
    // Its curator is out of reach until after the restart.
    before.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(() => subscriptions.get(contextGraphId)?.subscribed, Boolean)).toBe(true);
    await before.agent.stop();
    const after = await startNode('Member', chain, { wallet: before.wallet, dataDir: before.dataDir, subscriptions });
    expect(after.address).toBe(before.address);
    await connect(after.agent, curator.agent);
    expect(await eventually(() => joinState(after.agent, contextGraphId, after.address), isApproved, 40_000))
      .toMatchObject({ status: 'approved' });
  }, 90_000);

  it('sends its join request only to the curator\'s node when others claim to be it', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    const deploymentId = chain.first.deploymentId;
    const answers = {
      // A proof by a wallet of its own, and the curator's genuine one for the curator's node.
      forger: async () => {
        const wallet = ethers.Wallet.createRandom();
        return signCuratorNodeProof({
          deploymentId, contextGraphId, peerId: forger.agent.peerId,
          curatorAddress: wallet.address, curatorPrivateKey: wallet.privateKey,
        });
      },
      replayer: () => signCuratorNodeProof({
        deploymentId, contextGraphId, peerId: curator.agent.peerId,
        curatorAddress: curator.address, curatorPrivateKey: curator.wallet.privateKey,
      }),
    };
    const asked: string[] = [];
    const startImpostor = (name: keyof typeof answers) => startNode(name, chain, {
      beforeStart: (agent) => {
        agent.startListedMemberJoin = () => {
          agent.router.register(PROTOCOL_CURATOR_NODE_PROOF, async () => {
            asked.push(name);
            return encodeCuratorNodeProofResponse({ version: 1, status: 'found', ...await answers[name]() });
          });
        };
      },
    });
    const forger = await startImpostor('forger');
    const replayer = await startImpostor('replayer');
    for (const { agent } of [forger, replayer, curator]) await connect(member.agent, agent);
    // Anyone can write a profile that names the curator's wallet.
    vi.spyOn(member.agent.discovery, 'findCurrentAgentPeerIds')
      .mockResolvedValue([forger.agent.peerId, replayer.agent.peerId]);
    const forwarded = vi.spyOn(member.agent, 'forwardAutomaticJoinRequest');
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved))
      .toMatchObject({ status: 'approved', curatorPeerId: curator.agent.peerId });
    expect(asked).toEqual(['forger', 'replayer']);
    expect(forwarded.mock.calls.map((call) => call[2])).toEqual([curator.agent.peerId]);
  }, 90_000);

  it('leaves a graph that changed owner to its user: its id no longer names the curator', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    await chain.viewOf(curator.address).__transferContextGraphOwnership(
      BigInt(onChainId), ethers.Wallet.createRandom().address,
    );
    const asked = proofQuestionsOf(member.agent);
    const requests = joinMessagesOf(member.agent);
    await subscribeAndLook(member.agent, contextGraphId, onChainId, { kind: 'not-applicable' }, 'has changed owner');
    expect(asked()).toEqual([]);
    expect(requests()).toEqual([]);
    expect(await joinState(member.agent, contextGraphId, member.address)).toBeNull();
  }, 60_000);

  it('does not ask again after the curator rejected the member', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, {});
    await member.agent.forwardJoinRequest(
      contextGraphId, await member.agent.signJoinRequest(contextGraphId), 'member', curator.agent.peerId,
    );
    await curator.agent.rejectJoinRequest(contextGraphId, member.address, curator.address);
    expect(await eventually(
      () => joinState(member.agent, contextGraphId, member.address), (state) => state?.status === 'rejected',
    )).toMatchObject({ status: 'rejected' });
    await curator.agent.inviteAgentToContextGraph(contextGraphId, member.address, curator.address);
    const asked = proofQuestionsOf(member.agent);
    const requests = joinMessagesOf(member.agent);
    await subscribeAndLook(
      member.agent, contextGraphId, onChainId, { kind: 'listed', agents: [member.address] }, 'rejected the join request',
    );
    expect(asked()).toEqual([]);
    expect(requests()).toEqual([]);
  }, 60_000);

  it('still joins a curator on an earlier version by hand', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain, {
      beforeStart: (agent) => { agent.startListedMemberJoin = () => {}; },
    });
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    const requests = joinMessagesOf(member.agent);
    await subscribeAndLook(
      member.agent, contextGraphId, onChainId,
      { kind: 'listed', agents: [member.address] }, 'no node of the curator answered (0 asked)',
    );
    expect(requests()).toEqual([]);
    expect(await joinState(member.agent, contextGraphId, member.address)).toBeNull();
    const delegation = await member.agent.signJoinRequest(contextGraphId, member.address);
    await member.agent.forwardJoinRequest(contextGraphId, delegation, 'member', curator.agent.peerId);
    expect(await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved))
      .toMatchObject({ status: 'approved' });
  }, 90_000);
});
