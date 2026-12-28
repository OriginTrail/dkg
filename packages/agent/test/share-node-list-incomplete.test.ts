// SPDX-License-Identifier: Apache-2.0
/**
 * A private graph may have a list of node ids. A share goes to every member, so
 * while a member has no node on that list the share ends with one error that
 * names every such member and says how the owner adds their nodes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  DKG_ONTOLOGY, SWM_SENDER_KEY_PACKAGE_ACK_TYPE, SWM_SENDER_KEY_PACKAGE_VERSION, WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519,
  WORKSPACE_RECIPIENT_ENCRYPTION_KEY_PURPOSE, contextGraphDataUri, contextGraphMetaUri, encodeSwmSenderKeyPackageAck,
  generateWorkspaceRecipientEncryptionKey, type OperationContext,
} from '@origintrail-official/dkg-core';
import type { WorkspaceAgentRecipient } from '@origintrail-official/dkg-publisher';
import {
  CONTEXT_GRAPH_NODE_LIST_INCOMPLETE_CODE, ContextGraphNodeListIncompleteError, DKGAgent, agentFromPrivateKey, type AgentKeyRecord,
} from '../src/index.js';
import { splitByNodeList } from '../src/context-graph-node-list.js';
import type { ReliableSendResult } from '../src/p2p/messenger.js';
import { admitMember, graphsHolding, shareText, type RuleNode } from './_helpers/graph-rule-nodes.js';
import { connect, eventually, sharedChain, startNode, stopNodes } from './_helpers/listed-member-nodes.js';

const failureOf = (work: Promise<unknown>) => work.then(() => undefined, (error: unknown) => error as Error & { code?: string });
const sorted = (values: readonly string[]) => [...values].sort();

/** Puts a list of node ids into the owner's copy of the graph, as one made at the graph's creation or by invitations. */
const writeList = (owner: RuleNode, id: string, nodes: readonly RuleNode[]) => owner.agent.store.insert(nodes.map(({ agent }) => ({
  subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.DKG_ALLOWED_PEER, object: `"${agent.peerId}"`, graph: contextGraphMetaUri(id),
})));

describe.each([
  ['on the chain', { registered: true, catalog: true }],
  ['not on the chain', { registered: false, catalog: true }],
  // Without the catalog the owner's node sends the keys, and a member's node keeps them for later.
  ['not on the chain, on nodes without the catalog', { registered: false, catalog: false }],
] as const)('a share between nodes while the list of node ids is incomplete, in a graph %s', (kind, { registered, catalog }) => {
  let owner: RuleNode;
  let first: RuleNode;
  let second: RuleNode;
  let id: string;
  /** The nodes of the members take the owner's list over. */
  const copyList = async () => {
    for (const { agent } of [first, second]) await agent.refreshMetaFromCurator(id, { force: true });
  };

  beforeAll(async () => {
    const chain = sharedChain();
    [owner, first, second] = [
      await startNode('owner', chain, { catalog }), await startNode('first', chain, { catalog }), await startNode('second', chain, { catalog }),
    ];
    for (const { agent } of [owner, first, second]) await agent.publishProfile();
    await connect(first.agent, owner.agent);
    await connect(second.agent, owner.agent);
    await connect(second.agent, first.agent);
    id = `${owner.address.toLowerCase()}/incomplete`;
    await owner.agent.createContextGraph({ id, name: id, accessPolicy: 1, callerAgentAddress: owner.address });
    if (registered) await owner.agent.registerContextGraph(id, { callerAgentAddress: owner.address });
    for (const member of [first, second]) await admitMember(owner, member, id);
  }, 120_000);
  afterAll(stopNodes, 60_000);

  it(`${catalog ? 'names every member without a listed node' : 'is accepted'}, and arrives once the owner has invited them`, async () => {
    await writeList(owner, id, [owner]);
    await copyList();

    const failure = await failureOf(shareText(owner.agent, id, 'report', `the report, ${kind}`));

    if (!catalog) expect(failure).toBeUndefined();
    else {
      expect(failure).toBeInstanceOf(ContextGraphNodeListIncompleteError);
      expect(failure).toMatchObject({ code: CONTEXT_GRAPH_NODE_LIST_INCOMPLETE_CODE, contextGraphId: id });
      expect(sorted((failure as ContextGraphNodeListIncompleteError).agentAddresses)).toEqual(sorted([first.address, second.address]));
      for (const { address } of [first, second]) expect(failure!.message).toContain(address);
      expect(failure!.message).not.toContain(`agent ${owner.address}`);
      expect(failure!.message).toContain('POST /api/context-graph/invite');
      expect(failure!.message).toContain('sends its join request again (dkg context-graph request-join)');
    }

    for (const { agent } of [first, second]) await owner.agent.inviteToContextGraph(id, agent.peerId, owner.address);
    // As the message says: a member's node takes the new list over once its agent asks to join again.
    for (const { agent, address } of [first, second]) {
      await agent.forwardJoinRequest(id, await agent.signJoinRequest(id, address), 'member', owner.agent.peerId);
      expect(await eventually(() => agent.getContextGraphAllowedPeers(id), (list) => list?.length === 3, 30_000)).toHaveLength(3);
    }
    if (catalog) await owner.agent.assertion.promote(id, 'report');
    else await shareText(owner.agent, id, 'next', 'the next one');
    for (const member of [first, second]) {
      expect(await eventually(
        () => graphsHolding(member.agent, id, catalog ? `the report, ${kind}` : 'the next one'), (graphs) => graphs.length > 0, 30_000,
      )).not.toEqual([]);
    }
  }, 120_000);
});

type Send = (peer: string, protocol: string, payload: Uint8Array, options?: { messageId?: string }) => Promise<ReliableSendResult>;
interface Internals {
  messenger: { sendReliable: Send };
  pendingSenderKeyByAgent: Map<string, unknown[]>;
  hasLocalAgent(address: string): boolean;
  resolveSwmAllowedPeersForCurrentAuthority(contextGraphId: string): Promise<string[] | null>;
  createAndDistributeSwmSenderKeyEpoch(input: {
    contextGraphId: string; sender: AgentKeyRecord & { privateKey: string }; recipients: readonly WorkspaceAgentRecipient[];
    membershipHash: string; ctx: OperationContext;
  }): Promise<{ epochId: string }>;
}

describe('the key setup of a share in a graph that is not on the chain', () => {
  const agents: DKGAgent[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const agent of agents.splice(0)) await agent.stop().catch(() => undefined);
  });

  const recipient = (peerId: string | undefined, agentAddress = ethers.Wallet.createRandom().address): WorkspaceAgentRecipient => {
    const recipientId = `did:dkg:agent:${agentAddress}`;
    const recipientKeyId = `${recipientId}#x25519-${peerId ?? 'none'}`;
    return {
      agentAddress, peerId, recipientId, recipientKeyId, purpose: WORKSPACE_RECIPIENT_ENCRYPTION_KEY_PURPOSE,
      encryptionKeyAlgorithm: WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519,
      publicKeyBytes: generateWorkspaceRecipientEncryptionKey(recipientId, recipientKeyId).publicKeyBytes!,
    } as WorkspaceAgentRecipient;
  };
  const answer = (reasonCode?: string): ReliableSendResult => ({
    delivered: true, attempts: 1, messageId: 'test',
    response: encodeSwmSenderKeyPackageAck({
      version: SWM_SENDER_KEY_PACKAGE_VERSION, type: SWM_SENDER_KEY_PACKAGE_ACK_TYPE, accepted: reasonCode === undefined,
      ...(reasonCode === undefined ? {} : { reasonCode: reasonCode as never, reason: 'the answer of the member\'s node' }),
    }),
  });
  const offline: ReliableSendResult = { delivered: false, queued: true, error: 'no route', attempts: 1, messageId: 'test' } as never;

  /** What the members' nodes answer, by peer; the list this node has. */
  async function setup(recipients: WorkspaceAgentRecipient[], answers: Record<string, () => Promise<ReliableSendResult>>, list: string[] | null | Error) {
    const agent = await DKGAgent.create({ name: 'NodeListOwner', chainAdapter: new MockChainAdapter() });
    agents.push(agent);
    const internal = agent as unknown as Internals;
    internal.messenger = { sendReliable: (peer) => answers[peer]!() };
    const readList = vi.spyOn(internal, 'resolveSwmAllowedPeersForCurrentAuthority').mockImplementation(async () => {
      if (list instanceof Error) throw list;
      return list;
    });
    const distribute = () => internal.createAndDistributeSwmSenderKeyEpoch({
      contextGraphId: 'node-list', sender: agentFromPrivateKey(ethers.Wallet.createRandom().privateKey, 'sender') as never,
      recipients, membershipHash: 'sha256:node-list', ctx: { operationId: 'test', operationName: 'share' },
    });
    return { internal, readList, distribute };
  }

  it('ends without waiting for the other members, and a late answer of one queues nothing', async () => {
    const [listed, unlisted, alsoUnlisted] = [recipient('listed'), recipient('unlisted'), recipient('also-unlisted')];
    let answerLate!: (result: ReliableSendResult) => void;
    const late = new Promise<ReliableSendResult>((resolve) => { answerLate = resolve; });
    const { internal, distribute } = await setup([listed, unlisted, alsoUnlisted], {
      listed: () => late, unlisted: async () => answer('recipient-not-allowed'), 'also-unlisted': () => late,
    }, ['owner', 'listed']);

    const failure = await failureOf(distribute());

    expect(failure).toMatchObject({ code: CONTEXT_GRAPH_NODE_LIST_INCOMPLETE_CODE, contextGraphId: 'node-list' });
    expect(sorted((failure as ContextGraphNodeListIncompleteError).agentAddresses))
      .toEqual(sorted([unlisted.agentAddress, alsoUnlisted.agentAddress]));
    expect((failure!.cause as Error).message).toBe('recipient-not-allowed: the answer of the member\'s node');
    answerLate(offline);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(internal.pendingSenderKeyByAgent.size).toBe(0);
  });

  it('goes on when a member without a listed node is offline or takes the key, and reads no list for it', async () => {
    const [accepts, away] = [recipient('accepts'), recipient('away')];
    const { internal, readList, distribute } = await setup([accepts, away], {
      accepts: async () => answer(), away: async () => offline,
    }, ['owner']);

    expect(await distribute()).toMatchObject({ epochId: expect.any(String) });
    expect(readList).not.toHaveBeenCalled();
    expect([...internal.pendingSenderKeyByAgent.keys()]).toEqual([away.agentAddress.toLowerCase()]);
  });

  it('goes on when one of two nodes of a member takes the key', async () => {
    const { agentAddress } = recipient('refuses');
    const { distribute } = await setup([recipient('refuses', agentAddress), recipient('accepts', agentAddress)], {
      refuses: async () => answer('recipient-not-allowed'), accepts: async () => answer(),
    }, ['owner']);
    expect(await distribute()).toMatchObject({ epochId: expect.any(String) });
  });

  it.each([
    ['this node\'s list has the member\'s node', ['owner', 'refuses'], 'recipient-not-allowed'],
    ['this node has no list', null, 'recipient-not-allowed'],
    ['this node cannot read its list', new Error('store closed'), 'sender-not-allowed'],
    ['the member\'s node refuses for another reason', ['owner'], 'revoked-key'],
  ])('reports the refusal as it came when %s', async (_when, list, reasonCode) => {
    const refusing = recipient('refuses');
    const { distribute } = await setup([refusing], { refuses: async () => answer(reasonCode) }, list);
    const failure = await failureOf(distribute());
    expect(failure!.code).toBeUndefined();
    expect(failure!.message).toContain('SWM Sender Key setup rejected by 1 agent(s)');
    expect(failure!.message).toContain(`${reasonCode}: the answer of the member's node`);
  });

  it('keeps what it had queued for a member that was offline before the refusal came', async () => {
    const [away, refusing] = [recipient('away'), recipient('refuses')];
    const { internal, distribute } = await setup([away, refusing], {
      away: async () => offline,
      refuses: async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); return answer('sender-not-allowed'); },
    }, ['owner', 'away']);
    expect(await failureOf(distribute())).toMatchObject({ code: CONTEXT_GRAPH_NODE_LIST_INCOMPLETE_CODE, agentAddresses: [refusing.agentAddress] });
    expect([...internal.pendingSenderKeyByAgent.keys()]).toEqual([away.agentAddress.toLowerCase()]);
  });
});

describe('the members without a listed node', () => {
  it('are those with no recipient on the list, each once', () => {
    const [a, b, c] = [1, 2, 3].map(() => ethers.Wallet.createRandom().address);
    const recipients = [
      { agentAddress: a!, peerId: 'one' }, { agentAddress: a!, peerId: 'two' },
      { agentAddress: b!, peerId: 'three' }, { agentAddress: b!, peerId: undefined }, { agentAddress: c!, peerId: undefined },
    ];
    expect(splitByNodeList(recipients, ['two'])).toEqual({ listed: [recipients[1]], unlistedAgents: [b!.toLowerCase(), c!.toLowerCase()] });
  });
});
