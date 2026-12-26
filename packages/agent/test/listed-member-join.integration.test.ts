// SPDX-License-Identifier: Apache-2.0
/**
 * Two real agents over libp2p on 127.0.0.1 and one in-memory chain (#2862): a
 * member the curator added by wallet address only subscribes, and receives the
 * private graph's Shared Working Memory without anybody handing it the
 * curator's peer id.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { PROTOCOL_JOIN_REQUEST } from '@origintrail-official/dkg-core';
import {
  encodeCuratorNodeProofResponse,
  signCuratorNodeProof,
  PROTOCOL_CURATOR_NODE_PROOF,
} from '../src/curator-node-proof.js';
import { curatorPeerCandidates } from '../src/curator-peer-candidates.js';
import { DKGAgent, type ContextGraphSubscriptionRecord } from '../src/index.js';
import type { ContextGraphMembershipRecord } from '../src/dkg-agent-types.js';
import { LISTED_MEMBER_JOIN_DECISION_WAIT_MS } from '../src/listed-member-join.js';
import {
  requesterJoinStateRows, requesterJoinStateSubject, REQUESTER_JOIN_STATE_GRAPH,
} from '../src/requester-join-state-record.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';

const NAME = 'http://schema.org/name';
const agents: DKGAgent[] = [];
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(agents.splice(0).map((agent) => agent.stop()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}, 60_000);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function eventually<T>(read: () => Promise<T> | T, accept: (value: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!accept(value) && Date.now() < deadline) {
    await sleep(200);
    value = await read();
  }
  return value;
}

/** One chain, seen by each node through an adapter that signs with that node's own wallet. */
function sharedChain() {
  const first = new MockChainAdapter('mock:31337', ethers.Wallet.createRandom().address);
  return {
    first,
    viewOf(signer: string): MockChainAdapter {
      const view = new MockChainAdapter('mock:31337', signer);
      Object.assign(view, { contextGraphs: Reflect.get(first, 'contextGraphs') });
      return view;
    },
  };
}

/** What a node keeps of its subscriptions and memberships across a restart. */
function savedRows() {
  return {
    subscriptions: new Map<string, ContextGraphSubscriptionRecord>(),
    memberships: new Map<string, ContextGraphMembershipRecord & { updatedAt: number }>(),
  };
}

interface NodeOptions {
  readonly wallet?: ethers.HDNodeWallet;
  readonly signer?: string;
  readonly dataDir?: string;
  readonly subscriptions?: Map<string, ContextGraphSubscriptionRecord>;
  readonly memberships?: ReturnType<typeof savedRows>['memberships'];
  readonly beforeStart?: (agent: DKGAgent) => void;
}

async function startNode(name: string, chain: ReturnType<typeof sharedChain>, options: NodeOptions = {}) {
  const wallet = options.wallet ?? ethers.Wallet.createRandom();
  const dataDir = options.dataDir ?? await mkdtemp(join(tmpdir(), 'dkg-listed-member-'));
  if (options.dataDir === undefined) dirs.push(dataDir);
  const { subscriptions, memberships } = options;
  const memberKey = (graph: string, type: string, id: string) => `${graph}|${type}|${id}`;
  const agent = await DKGAgent.create({
    name,
    chainAdapter: chain.viewOf(options.signer ?? wallet.address),
    bootstrapPeers: [],
    listenHost: '127.0.0.1',
    listenPort: 0,
    skills: [],
    dataDir,
    kaNumberAllocator: makeTestKaNumberAllocator(),
    chainConfig: { rpcUrl: 'http://127.0.0.1:0', hubAddress: ethers.ZeroAddress, operationalKeys: [wallet.privateKey] },
    ...(subscriptions === undefined ? {} : {
      contextGraphSubscriptionStore: {
        loadAll: async () => [...subscriptions.values()],
        save: async (record) => { subscriptions.set(record.id, { ...record }); },
        delete: async (id) => { subscriptions.delete(id); },
      },
    }),
    ...(memberships === undefined ? {} : {
      contextGraphMembershipStore: {
        loadAll: async () => [...memberships.values()],
        upsert: async (row) => { memberships.set(memberKey(row.contextGraphId, row.principalType, row.principalId), { ...row }); },
        delete: async (graph, type, id) => { memberships.delete(memberKey(graph, type, id)); },
      },
    }),
  });
  agents.push(agent);
  options.beforeStart?.(agent);
  await agent.start();
  return { agent, wallet, dataDir, address: agent.getDefaultAgentAddress()! };
}

async function connect(from: DKGAgent, to: DKGAgent): Promise<void> {
  await from.connectTo(to.multiaddrs.find((address) => address.includes('/tcp/') && !address.includes('/p2p-circuit'))!);
  const known = await eventually(
    () => from.node.libp2p.peerStore.get(to.node.libp2p.peerId).then((peer) => peer.protocols.length, () => 0),
    (count) => count > 0,
  );
  expect(known, 'identify has completed').toBeGreaterThan(0);
}

/** The curator's private graph; `members` are listed on chain at its registration. */
async function privateGraph(curator: DKGAgent, owner: string, members: Record<string, string[]>) {
  const contextGraphId = `${owner.toLowerCase()}/listed-members`;
  await curator.createContextGraph({
    id: contextGraphId, name: 'Listed members', accessPolicy: 1, callerAgentAddress: owner, ...members,
  });
  const { onChainId } = await curator.registerContextGraph(contextGraphId, { callerAgentAddress: owner });
  return { contextGraphId, onChainId: String(onChainId) };
}

async function share(curator: DKGAgent, contextGraphId: string, name: string): Promise<void> {
  if (!await curator.assertion.history(contextGraphId, name).catch(() => null)) {
    await curator.assertion.create(contextGraphId, name);
    await curator.assertion.write(contextGraphId, name, [
      { subject: `urn:test:${name}`, predicate: NAME, object: `"${name}"` },
    ]);
  }
  await curator.assertion.promote(contextGraphId, name);
}

/** What the member reads of `name` in the graph's Shared Working Memory. */
async function received(member: DKGAgent, contextGraphId: string, name: string, timeoutMs?: number): Promise<number> {
  return eventually(
    () => member.query(
      `SELECT ?name WHERE { <urn:test:${name}> <${NAME}> ?name }`, { contextGraphId, includeSharedMemory: true },
    ).then((result) => result.bindings.length, () => 0),
    (count) => count > 0,
    timeoutMs,
  );
}

/** The curator holds the member's encryption key already, as it does once it has the member's profile. */
async function shareKeyWith(curator: DKGAgent, member: DKGAgent, address: string): Promise<void> {
  await curator.cacheVerifiedJoinEncryptionKeys(await member.signJoinRequest('elsewhere', address), member.peerId);
}

/** A request gets a minute before the next one goes out. */
function aMinuteLater(): void {
  const now = Date.now.bind(Date);
  vi.spyOn(Date, 'now').mockImplementation(() => now() + LISTED_MEMBER_JOIN_DECISION_WAIT_MS);
}

/** What the first call of a spied method resolved with; one that failed fails the test. */
async function answerOf(spy: { mock: { settledResults: ReadonlyArray<{ type: string; value: unknown }> } }): Promise<unknown> {
  const first = await eventually(() => spy.mock.settledResults[0], (result) => (result?.type ?? 'incomplete') !== 'incomplete');
  expect(first).toMatchObject({ type: 'fulfilled' });
  return first!.value;
}

/** What the node logs of the graph from now on, for its user or for whoever looks into it. */
function logOf(agent: DKGAgent, contextGraphId: string): () => string[] {
  const log = Reflect.get(agent, 'log') as Record<'info' | 'debug', (...args: unknown[]) => void>;
  const spies = (['info', 'debug'] as const).map((level) => vi.spyOn(log, level));
  return () => spies.flatMap((spy) => spy.mock.calls.map(([, message]) => String(message)))
    .filter((message) => message.includes(`"${contextGraphId}"`));
}

/** Subscribe, and wait until the member's node found this listing, and said what it did about it. */
async function subscribeAndLook(
  member: DKGAgent, contextGraphId: string, onChainId: string, listing: object, outcome: string,
): Promise<void> {
  const look = vi.spyOn(member, 'resolveMemberListing');
  const logged = logOf(member, contextGraphId);
  member.subscribeToContextGraph(contextGraphId, { onChainId });
  expect(await answerOf(look)).toMatchObject(listing);
  const said = await eventually(logged, (messages) => messages.some((message) => message.includes(outcome)), 40_000);
  expect(said).toContainEqual(expect.stringContaining(outcome));
}

type Messenger = { sendReliable(peerId: string, protocol: string, payload: Uint8Array, options?: object): Promise<unknown> };
const messengerOf = (agent: DKGAgent) => Reflect.get(agent, 'messenger') as Messenger;
const decoded = (bytes: unknown) => JSON.parse(new TextDecoder().decode(bytes as Uint8Array));

/** What the node sends over the join protocol from now on; `answer` once it is known, with its response decoded. */
function joinMessagesOf(agent: DKGAgent) {
  const { mock } = vi.spyOn(messengerOf(agent), 'sendReliable');
  return () => mock.calls.flatMap(([, protocol, payload], index) => {
    if (protocol !== PROTOCOL_JOIN_REQUEST) return [];
    const settled = mock.settledResults[index];
    const { response, ...answer } = (settled?.type === 'fulfilled' ? settled.value : {}) as { response?: Uint8Array };
    return [{
      message: decoded(payload),
      answer: (settled?.type ?? 'incomplete') === 'incomplete' ? undefined
        : { type: settled!.type, ...answer, ...(response === undefined ? {} : { response: decoded(response) }) },
    }];
  });
}

const intentsOf = (agent: DKGAgent) => Reflect.get(agent, 'localApprovedAgentByCG') as Map<string, string>;
const always = () => true;

const joinState = (member: DKGAgent, contextGraphId: string, address: string) => (
  member.readRequesterJoinRequestState(contextGraphId, address)
);
const isApproved = (state: { status: string } | null) => state?.status === 'approved';

describe('a member listed by wallet address (#2862)', () => {
  it('receives what was shared before it subscribed, and a later update, by subscribing alone', async () => {
    const chain = sharedChain();
    // The registering wallet is not the curator's: a node may register with a shared one.
    const curator = await startNode('Curator', chain, { signer: ethers.Wallet.createRandom().address });
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    await shareKeyWith(curator.agent, member.agent, member.address);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    await share(curator.agent, contextGraphId, 'before');
    await sleep(500);
    // Being listed changes nothing on the member's node.
    expect(await joinState(member.agent, contextGraphId, member.address)).toBeNull();

    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved))
      .toMatchObject({ status: 'approved', curatorPeerId: curator.agent.peerId });
    expect(await eventually(() => member.agent.hasConfirmedMetaState(contextGraphId), Boolean)).toBe(true);
    await share(curator.agent, contextGraphId, 'after');
    expect(await received(member.agent, contextGraphId, 'after')).toBe(1);
    expect(await received(member.agent, contextGraphId, 'before', 60_000)).toBe(1);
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
    expect(await received(member.agent, contextGraphId, 'first')).toBe(1);
  }, 90_000);

  it('asks nobody while it is not listed, and joins once it is', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, {});
    const asked = vi.spyOn(member.agent, 'askForCuratorNodeProof');
    await subscribeAndLook(
      member.agent, contextGraphId, onChainId, { kind: 'not-yet', unlisted: true }, 'names no agent whose key this node holds',
    );
    expect(asked).not.toHaveBeenCalled();
    expect(await curator.agent.listPendingJoinRequests(contextGraphId)).toEqual([]);

    await shareKeyWith(curator.agent, member.agent, member.address);
    await curator.agent.inviteAgentToContextGraph(contextGraphId, member.address, curator.address);
    // The next attempt comes by itself, some seconds later.
    expect(await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved, 40_000))
      .toMatchObject({ status: 'approved' });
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
    expect(forwarded.mock.calls.map((call) => call[3])).toEqual([curator.agent.peerId]);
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
    const asked = vi.spyOn(member.agent, 'askForCuratorNodeProof');
    await subscribeAndLook(member.agent, contextGraphId, onChainId, { kind: 'not-applicable' }, 'has changed owner');
    expect(asked).not.toHaveBeenCalled();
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
    const asked = vi.spyOn(member.agent, 'askForCuratorNodeProof');
    await subscribeAndLook(
      member.agent, contextGraphId, onChainId, { kind: 'listed', agents: [member.address] }, 'rejected the join request',
    );
    expect(asked).not.toHaveBeenCalled();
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
    await subscribeAndLook(
      member.agent, contextGraphId, onChainId,
      { kind: 'listed', agents: [member.address] }, 'no node of the curator answered (0 asked)',
    );
    expect(await joinState(member.agent, contextGraphId, member.address)).toBeNull();
    const delegation = await member.agent.signJoinRequest(contextGraphId, member.address);
    await member.agent.forwardJoinRequest(contextGraphId, delegation, 'member', curator.agent.peerId);
    expect(await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved))
      .toMatchObject({ status: 'approved' });
  }, 90_000);
});

describe('what the user chose, across a join the node does by itself', () => {
  it('asks again when the curator\'s node only stored the first request', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    // The curator cannot read its chain for a moment, so it leaves the decision to its user.
    const authority = vi.spyOn(curator.agent, 'resolveSwmRegisteredAuthority')
      .mockResolvedValue({ kind: 'unavailable', reason: 'chain-access-policy-unavailable', detail: 'busy' } as never);
    const forwarded = vi.spyOn(member.agent, 'forwardAutomaticJoinRequest');
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await answerOf(forwarded)).toMatchObject({ kind: 'delivery', delivered: 1 });
    expect(await joinState(member.agent, contextGraphId, member.address)).toMatchObject({ status: 'pending', automatic: true });
    expect(await curator.agent.listPendingJoinRequests(contextGraphId)).toHaveLength(1);
    authority.mockRestore();
    aMinuteLater();
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved))
      .toMatchObject({ status: 'approved' });
    expect(await eventually(() => member.agent.hasConfirmedMetaState(contextGraphId), Boolean)).toBe(true);
  }, 90_000);

  it('lets a rejection stand that arrives while the node prepares to ask again', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    // The curator's node cannot read its chain, so it leaves the decision to its user.
    vi.spyOn(curator.agent, 'resolveSwmRegisteredAuthority')
      .mockResolvedValue({ kind: 'unavailable', reason: 'chain-access-policy-unavailable', detail: 'busy' } as never);
    const state = () => joinState(member.agent, contextGraphId, member.address);
    const forwarded = vi.spyOn(member.agent, 'forwardAutomaticJoinRequest');
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await answerOf(forwarded)).toMatchObject({ kind: 'delivery', delivered: 1 });
    const first = await state();
    expect(first).toMatchObject({ status: 'pending', automatic: true });

    let publish!: () => void;
    const held = new Promise<void>((resolve) => { publish = resolve; });
    const profile = vi.spyOn(member.agent, 'ensureProfilePublished').mockImplementation(() => held);
    const requests = joinMessagesOf(member.agent);
    const logged = logOf(member.agent, contextGraphId);
    forwarded.mockClear();
    aMinuteLater();
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(() => profile.mock.calls.length, (count) => count > 0)).toBe(1);
    await curator.agent.rejectJoinRequest(contextGraphId, member.address, curator.address);
    const rejected = await eventually(state, (current) => current?.status === 'rejected');
    expect(rejected).toEqual({ ...first, status: 'rejected' });
    publish();
    expect(await answerOf(forwarded)).toEqual({ kind: 'decided', status: 'rejected' });
    expect(await state()).toEqual(rejected);
    expect(requests()).toEqual([]);
    expect(logged()).not.toContainEqual(expect.stringContaining('did not take its request'));
    expect(intentsOf(member.agent).has(contextGraphId)).toBe(false);

    // The user can still ask again.
    expect(await member.agent.forwardJoinRequest(
      contextGraphId, await member.agent.signJoinRequest(contextGraphId), 'member', curator.agent.peerId,
    )).toMatchObject({ delivered: 1 });
    expect(requests()).toHaveLength(1);
    expect(await state()).toMatchObject({ status: 'pending' });
  }, 90_000);

  it('gives way to the join by hand of another agent while the node publishes its profile', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { agentAddress: second } = await member.agent.registerAgent('second', { framework: 'test' });
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    let publish!: () => void;
    const held = new Promise<void>((resolve) => { publish = resolve; });
    const profile = vi.spyOn(member.agent, 'ensureProfilePublished').mockImplementation(() => held);
    const requests = joinMessagesOf(member.agent);
    const logged = logOf(member.agent, contextGraphId);
    const joined = vi.spyOn(member.agent, 'sendListedMemberJoin');
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(() => profile.mock.calls.length, (count) => count > 0)).toBe(1);
    expect(await member.agent.forwardJoinRequest(
      contextGraphId, await member.agent.signJoinRequest(contextGraphId, second), 'second', curator.agent.peerId,
    )).toMatchObject({ delivered: 1 });
    publish();
    expect(await answerOf(joined)).toEqual({ kind: 'superseded' });
    expect(await joinState(member.agent, contextGraphId, member.address)).toBeNull();
    // The next attempt tells the user why the listed agent does not join.
    const notice = `Agent ${second} asked to join`;
    expect(await eventually(logged, (messages) => messages.some((message) => message.includes(notice))))
      .toContainEqual(expect.stringContaining(notice));
    expect(requests().map(({ message }) => message.delegation.agentAddress)).toEqual([second]);
    expect(await joinState(member.agent, contextGraphId, second)).toMatchObject({ status: 'pending' });
    expect(intentsOf(member.agent).get(contextGraphId)).toBe(second.toLowerCase());
  }, 90_000);

  it.each(['readRequesterJoinRequestSummaries', 'rememberJoinIntent'] as const)(
    'keeps the graph with the agent the user asked for last, when they ask while the node is at %s', async (step) => {
      const chain = sharedChain();
      const curator = await startNode('Curator', chain);
      const { agent, address } = await startNode('Member', chain);
      await connect(agent, curator.agent);
      const { agentAddress: second } = await agent.registerAgent('second', { framework: 'test' });
      const { contextGraphId } = await privateGraph(curator.agent, curator.address, {});
      const requests = joinMessagesOf(agent);
      let reach!: () => void;
      let goOn!: () => void;
      const reached = new Promise<void>((resolve) => { reach = resolve; });
      const released = new Promise<void>((resolve) => { goOn = resolve; });
      const pause = async () => { reach(); await released; };
      if (step === 'rememberJoinIntent') {
        const remember = agent.rememberJoinIntent.bind(agent);
        vi.spyOn(agent, step).mockImplementationOnce(async (...args) => { await pause(); return remember(...args); });
      } else {
        // What it has read is out of date once the user asks.
        const read = agent.readRequesterJoinRequestSummaries.bind(agent);
        vi.spyOn(agent, step).mockImplementationOnce(async (...args) => { const known = await read(...args); await pause(); return known; });
      }
      const automatic = agent.forwardAutomaticJoinRequest(
        contextGraphId, await agent.signJoinRequest(contextGraphId, address), 'member', curator.agent.peerId,
        (known) => known.length === 0,
      );
      await reached;
      const byHand = agent.forwardJoinRequest(
        contextGraphId, await agent.signJoinRequest(contextGraphId, second), 'second', curator.agent.peerId,
      );
      await sleep(200);
      expect(await joinState(agent, contextGraphId, second), 'it waits for its turn').toBeNull();
      goOn();
      expect(await automatic).toMatchObject({ kind: 'delivery', delivered: 1 });
      expect(await byHand).toMatchObject({ delivered: 1 });
      expect(requests()).toHaveLength(2);
      expect(intentsOf(agent).get(contextGraphId)).toBe(second.toLowerCase());
    }, 60_000,
  );

  it('leaves a request the rest of its time across a restart, and takes the approval of it', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    const before = await startNode('Member', chain, saved);
    await connect(before.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [before.address] },
    );
    // The curator's node cannot read its chain, so it leaves the decision to its user.
    const authority = vi.spyOn(curator.agent, 'resolveSwmRegisteredAuthority')
      .mockResolvedValue({ kind: 'unavailable', reason: 'chain-access-policy-unavailable', detail: 'busy' } as never);
    const forwarded = vi.spyOn(before.agent, 'forwardAutomaticJoinRequest');
    const start = Date.now();
    before.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await answerOf(forwarded)).toMatchObject({ kind: 'delivery', delivered: 1 });
    const asked = await joinState(before.agent, contextGraphId, before.address);
    expect(asked).toMatchObject({ status: 'pending', automatic: true, sentAt: expect.any(Number) });
    expect(asked!.sentAt).toBeGreaterThanOrEqual(start);
    await before.agent.stop();

    let logged!: ReturnType<typeof logOf>;
    let requests!: ReturnType<typeof joinMessagesOf>;
    const after = await startNode('Member', chain, {
      wallet: before.wallet, dataDir: before.dataDir, ...saved,
      beforeStart: (agent) => { logged = logOf(agent, contextGraphId); },
    });
    requests = joinMessagesOf(after.agent);
    await connect(after.agent, curator.agent);
    const waits = 'its join request has just been sent';
    expect(await eventually(logged, (messages) => messages.some((message) => message.includes(waits))))
      .toContainEqual(expect.stringContaining(waits));
    expect(await joinState(after.agent, contextGraphId, after.address)).toEqual(asked);
    authority.mockRestore();
    await curator.agent.approveJoinRequest(contextGraphId, after.address, curator.address);
    expect(await eventually(() => joinState(after.agent, contextGraphId, after.address), isApproved))
      .toMatchObject({ status: 'approved', requestGeneration: asked!.requestGeneration });
    expect(await eventually(() => after.agent.hasConfirmedMetaState(contextGraphId), Boolean)).toBe(true);
    expect(requests()).toEqual([]);
  }, 120_000);

  it.each(['approved', 'rejected'] as const)(
    'judges a repeated request under the lock that records a decision: %s stands, except when the user asks', async (status) => {
      const { agent, address } = await startNode('Member', sharedChain());
      const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
      const generation = (digit: number) => `0x${String(digit).repeat(64)}`;
      const ask = (digit: number) => agent.startAutomaticJoinRequest(graph, address, generation(digit), 'curator', always);
      agent.setContextGraphSubscription(graph, { subscribed: true, synced: false });
      expect(await ask(1)).toEqual({ kind: 'started', previous: null });
      const [decision, repeated] = await Promise.all([
        agent.decideRequesterJoinRequest(graph, address, generation(1), status, 'curator'), ask(2),
      ]);
      expect(decision).toMatchObject({ kind: status });
      expect(repeated).toEqual({ kind: 'decided', status });
      const decided = await joinState(agent, graph, address);
      expect(decided).toMatchObject({ status, requestGeneration: generation(1) });
      expect(await agent.setRequesterJoinRequestPending(graph, address, generation(3), 'curator')).toEqual(decided);
      expect(await joinState(agent, graph, address)).toMatchObject({ status: 'pending', requestGeneration: generation(3) });
    }, 60_000);

  it('keeps an on-demand subscription on demand, and fetches the graph again when it is subscribed after a restart', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const subscriptions = new Map<string, ContextGraphSubscriptionRecord>();
    const before = await startNode('Member', chain, { subscriptions });
    await connect(before.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [before.address] },
    );
    const onDemand = { onChainId, syncMode: 'on-demand' as const };
    // Approved, but the node stops before the metadata has arrived.
    const sync = vi.spyOn(before.agent, 'runImmediatePostApprovalSync').mockImplementation(() => new Promise(() => {}));
    before.agent.subscribeToContextGraph(contextGraphId, onDemand);
    expect(await eventually(() => joinState(before.agent, contextGraphId, before.address), isApproved))
      .toMatchObject({ status: 'approved', automatic: true });
    expect(await eventually(() => sync.mock.calls.length, (count) => count > 0)).toBe(1);
    expect(before.agent.subscribedContextGraphs.get(contextGraphId))
      .toMatchObject({ subscribed: true, syncMode: 'on-demand', pendingMeta: true });
    await before.agent.stop();
    expect([...subscriptions.keys()]).not.toContain(contextGraphId);

    const after = await startNode('Member', chain, { wallet: before.wallet, dataDir: before.dataDir, subscriptions });
    expect(after.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed).not.toBe(true);
    expect(await joinState(after.agent, contextGraphId, after.address)).toMatchObject({ status: 'approved', automatic: true });
    await connect(after.agent, curator.agent);
    const requests = joinMessagesOf(after.agent);
    after.agent.subscribeToContextGraph(contextGraphId, onDemand);
    expect(await eventually(() => after.agent.hasConfirmedMetaState(contextGraphId), Boolean, 40_000)).toBe(true);
    await share(curator.agent, contextGraphId, 'after');
    expect(await received(after.agent, contextGraphId, 'after')).toBe(1);
    expect(requests()).toEqual([]);
    expect(after.agent.subscribedContextGraphs.get(contextGraphId)).toMatchObject({ subscribed: true, syncMode: 'on-demand' });
    expect([...subscriptions.keys()]).not.toContain(contextGraphId);
  }, 150_000);

  it('sends nothing when the user unsubscribed while the node published its profile', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    const forwarded = vi.spyOn(member.agent, 'forwardAutomaticJoinRequest');
    const sent = vi.spyOn(member.agent, 'sendListedMemberJoin');
    vi.spyOn(member.agent, 'ensureProfilePublished').mockImplementation(async () => {
      member.agent.unsubscribeFromContextGraph(contextGraphId);
    });
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await answerOf(sent)).toEqual({ kind: 'failed', reason: 'the graph no longer waits for it' });
    expect(forwarded).not.toHaveBeenCalled();
    expect(await joinState(member.agent, contextGraphId, member.address)).toBeNull();
  }, 60_000);

  it.each([
    ['before the approval was decided', 'pending'],
    ['before it was stored', 'pending'],
    ['while it was stored', 'pending'],
    ['once it was stored', 'approved'],
  ] as const)('does not subscribe the graph again when the user left it %s', async (when, status) => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    const member = await startNode('Member', chain, saved);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    /** Leaves, and resolves once the stored subscription is gone. */
    const leave = async () => {
      member.agent.unsubscribeFromContextGraph(contextGraphId);
      await member.agent.enqueueContextGraphSubscriptionPersistWrite(contextGraphId, async () => {});
      expect(saved.subscriptions.get(contextGraphId)?.subscribed).not.toBe(true);
    };
    const approvals = joinMessagesOf(curator.agent);
    const decided = vi.spyOn(member.agent, 'decideRequesterJoinRequest');
    const isTrusted = member.agent.isTrustedJoinDecisionSender.bind(member.agent);
    const persist = member.agent.persistJoinApprovalStateStrict.bind(member.agent);
    if (when === 'before the approval was decided') {
      vi.spyOn(member.agent, 'isTrustedJoinDecisionSender').mockImplementation(async (...args) => {
        await leave();
        return isTrusted(...args);
      });
    } else {
      vi.spyOn(member.agent, 'persistJoinApprovalStateStrict').mockImplementation(async (...args) => {
        if (when === 'before it was stored') await leave();
        // Its own write waits until the approval's is done.
        const save = saved.subscriptions.set.bind(saved.subscriptions);
        if (when === 'while it was stored') {
          saved.subscriptions.set = (id, row) => {
            member.agent.unsubscribeFromContextGraph(contextGraphId);
            return save(id, row);
          };
        }
        await persist(...args).finally(() => { saved.subscriptions.set = save; });
        if (when === 'once it was stored') await leave();
      });
    }
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    const kind = when === 'before the approval was decided' ? 'withdrawn' : 'approved';
    expect(await answerOf(decided)).toMatchObject({ kind });
    // The curator's node has its answer, so it keeps no approval to send again.
    expect(await eventually(approvals, ([first]) => first?.answer !== undefined)).toMatchObject([{
      message: { type: 'join-approved', contextGraphId, agentAddress: member.address },
      answer: { type: 'fulfilled', delivered: true, response: { ok: true, skipped: true } },
    }]);
    expect(decided).toHaveBeenCalledTimes(1);
    expect(member.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed).not.toBe(true);
    expect(saved.subscriptions.get(contextGraphId)?.subscribed).not.toBe(true);
    expect([...saved.memberships.values()].filter(({ source }) => source === 'join-approved'))
      .toHaveLength(status === 'approved' ? 1 : 0);
    expect(await joinState(member.agent, contextGraphId, member.address)).toMatchObject({ status, automatic: true });

    await member.agent.stop();
    const after = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
    expect(after.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed).not.toBe(true);
    // The user can still come back to the graph; the request from before gets its time first.
    await connect(after.agent, curator.agent);
    aMinuteLater();
    after.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(() => after.agent.hasConfirmedMetaState(contextGraphId), Boolean, 40_000)).toBe(true);
    expect(await joinState(after.agent, contextGraphId, after.address)).toMatchObject({ status: 'approved' });
  }, 120_000);

  it('still subscribes for good after a join by hand, also one the node sends again', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    const member = await startNode('Member', chain, saved);
    await connect(member.agent, curator.agent);
    const { contextGraphId } = await privateGraph(curator.agent, curator.address, {});
    const request = async () => [
      contextGraphId, await member.agent.signJoinRequest(contextGraphId), 'member', curator.agent.peerId,
    ] as const;
    const state = () => joinState(member.agent, contextGraphId, member.address);
    await member.agent.forwardAutomaticJoinRequest(...await request(), always);
    expect(await state()).toMatchObject({ status: 'pending', automatic: true });
    await member.agent.forwardJoinRequest(...await request());
    expect(await state()).not.toHaveProperty('automatic');
    await member.agent.forwardAutomaticJoinRequest(...await request(), always);
    expect(await state()).toMatchObject({ status: 'pending' });
    expect(await state()).not.toHaveProperty('automatic');
    expect(saved.subscriptions.has(contextGraphId)).toBe(false);
    // The node stops before the metadata has arrived, whose sync would store the subscription as well.
    const sync = vi.spyOn(member.agent, 'runImmediatePostApprovalSync').mockImplementation(() => new Promise(() => {}));
    await curator.agent.approveJoinRequest(contextGraphId, member.address, curator.address);
    expect(await eventually(state, isApproved)).toMatchObject({ status: 'approved' });
    expect(await eventually(() => member.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed, Boolean)).toBe(true);
    expect(member.agent.subscribedContextGraphs.get(contextGraphId)).toMatchObject({ syncMode: 'always-on' });
    expect(await eventually(() => sync.mock.calls.length, (count) => count > 0)).toBe(1);
    await member.agent.stop();

    // The approval alone brings the graph back: nobody subscribes it again.
    const after = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
    expect(await eventually(() => after.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed, Boolean)).toBe(true);
    expect(after.agent.subscribedContextGraphs.get(contextGraphId)).toMatchObject({ syncMode: 'always-on', pendingMeta: true });
    await connect(after.agent, curator.agent);
    expect(await eventually(() => after.agent.hasConfirmedMetaState(contextGraphId), Boolean, 60_000)).toBe(true);
  }, 120_000);

  it('leaves the graph to the user who asked for an agent that is not listed', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { agentAddress: second } = await member.agent.registerAgent('second', { framework: 'test' });
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    await member.agent.forwardJoinRequest(
      contextGraphId, await member.agent.signJoinRequest(contextGraphId, second), 'second', curator.agent.peerId,
    );
    expect(await member.agent.readRequesterJoinRequestSummaries(contextGraphId, [member.address, second]))
      .toEqual([{ agentAddress: second, status: 'pending', sentAt: expect.any(Number) }]);
    const asked = vi.spyOn(member.agent, 'askForCuratorNodeProof');
    await subscribeAndLook(
      member.agent, contextGraphId, onChainId,
      { kind: 'listed', agents: [member.address] }, `Agent ${second} asked to join`,
    );
    expect(asked).not.toHaveBeenCalled();
    expect(await joinState(member.agent, contextGraphId, member.address)).toBeNull();
    expect(intentsOf(member.agent).get(contextGraphId)).toBe(second.toLowerCase());
  }, 60_000);
});

describe('the agent\'s side of a listed member\'s join', () => {
  it('dials a curator that only the directory names, with the time a join by hand gives it', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    vi.spyOn(member.agent.discovery, 'findCurrentAgentPeerIds').mockResolvedValue([curator.agent.peerId]);
    const resolver = Reflect.get(member.agent, 'peerResolver') as { connect(...args: unknown[]): Promise<unknown> };
    const dial = vi.spyOn(resolver, 'connect').mockImplementationOnce(async () => {
      await connect(member.agent, curator.agent);
      return { status: 'connected' };
    });
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved))
      .toMatchObject({ status: 'approved', curatorPeerId: curator.agent.peerId });
    expect(dial.mock.calls[0]?.[0]).toBe(curator.agent.peerId);
    // Finding the address alone takes longer than a proof question may.
    expect(dial.mock.calls[0]?.[1]).toMatchObject({ recovery: { resolverTimeoutMs: 15_000 } });

    // A failed dial only means that this peer is not asked; the end of the node ends the search.
    const stop = new AbortController();
    const again = () => member.agent.dialCuratorCandidate(curator.agent.peerId, stop.signal);
    dial.mockRejectedValue(new Error('no route'));
    expect(await again()).toBe(false);
    stop.abort();
    await expect(again()).rejects.toThrow();
  }, 60_000);

  it('knows its peers from its connections, the directory and what they told of themselves', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const wallet = curator.address.toLowerCase();
    const near = curator.agent.peerId;
    const [far, rejected] = await Promise.all(Array.from({ length: 2 }, async () => (
      peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString()
    )));
    const directory = vi.spyOn(member.agent.discovery, 'findCurrentAgentPeerIds')
      .mockResolvedValue([far, member.agent.peerId, rejected, near]);
    vi.spyOn(member.agent.networkAdmissionCoordinator, 'isRejectedPeer').mockImplementation((peerId) => peerId === rejected);
    const fetched = vi.spyOn(member.agent, 'ensureAgentsInOnDemandPhonebook').mockResolvedValue(new Set());
    const dialed = vi.spyOn(member.agent, 'dialCuratorCandidate').mockResolvedValue(true);
    const { signal } = new AbortController();
    const peers = member.agent.curatorPeerDiscovery(`${wallet}/notes`);
    expect(peers.connectedPeers()).toEqual([near]);
    expect(await peers.directoryPeers(signal)).toEqual([far, near]);
    const [asked, options] = directory.mock.calls[0]!;
    expect(asked).toBe(wallet);
    expect([far, near].map((peerId) => options!.isLive!(peerId))).toEqual([false, true]);
    expect(await Promise.all([near, far].map((peerId) => peers.speaksProofProtocol(peerId)))).toEqual([true, undefined]);

    const found: string[] = [];
    for await (const peerId of curatorPeerCandidates(peers, 0, signal)) found.push(peerId);
    expect(found).toEqual([near, far]);
    expect(dialed.mock.calls).toEqual([[far, signal]]);
    expect(fetched.mock.calls).toEqual([[[wallet], expect.any(AbortSignal), 'peer']]);
    // A directory that cannot be read names nobody.
    directory.mockRejectedValue(new Error('store busy'));
    expect(await peers.directoryPeers(signal)).toEqual([]);
  }, 60_000);

  it('puts the agent its user picked first, then the default one, and leaves out agents without a key', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    const second = await member.agent.registerAgent('second', { framework: 'test' });
    const third = await member.agent.registerAgent('third', { framework: 'test' });
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, {
      allowedAgents: [third.agentAddress, second.agentAddress, member.address],
    });
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    const listing = () => member.agent.resolveMemberListing(contextGraphId, new AbortController().signal);
    expect(await listing()).toMatchObject({ kind: 'listed', agents: [member.address, expect.any(String), expect.any(String)] });
    Reflect.set(member.agent, 'defaultAgentAddress', second.agentAddress);
    expect(await listing()).toMatchObject({ kind: 'listed', agents: [second.agentAddress, member.address, third.agentAddress] });
    await member.agent.rememberJoinIntent(contextGraphId, third.agentAddress);
    expect(await listing()).toMatchObject({
      kind: 'listed', agents: [third.agentAddress, second.agentAddress, member.address],
    });
    for (const agent of member.agent.localAgents.values()) agent.privateKey = undefined;
    expect(await listing()).toMatchObject({ kind: 'not-yet' });
  }, 60_000);

  it('reads the join requests of all agents with one query, and has them as the single read does', async () => {
    const { agent } = await startNode('Member', sharedChain());
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const addresses = Array.from({ length: 5 }, () => ethers.Wallet.createRandom().address);
    const [none, asked, approved, rejected, unusable] = addresses;
    const generation = (digit: number) => `0x${String(digit).repeat(64)}`;
    const store = Reflect.get(agent, 'store') as {
      query(sparql: string): Promise<unknown>; insert(quads: unknown[]): Promise<void>;
    };
    await agent.startAutomaticJoinRequest(graph, asked, generation(1), 'curator', always);
    for (const [address, digit, status] of [[approved, 2, 'approved'], [rejected, 3, 'rejected']] as const) {
      await agent.setRequesterJoinRequestPending(graph, address, generation(digit), 'curator');
      expect(await agent.decideRequesterJoinRequest(graph, address, generation(digit), status, 'curator'))
        .toMatchObject({ kind: status });
    }
    await store.insert(requesterJoinStateRows({ status: 'approved', requestGeneration: 'none' }).map(
      ([predicate, object]) => ({
        graph: REQUESTER_JOIN_STATE_GRAPH, subject: requesterJoinStateSubject(graph, unusable), predicate, object,
      }),
    ));
    agent.requesterJoinStateCache().clear();
    const query = vi.spyOn(store, 'query');
    const reads = () => query.mock.calls.filter(([sparql]) => sparql.includes(REQUESTER_JOIN_STATE_GRAPH)).length;
    const read = () => agent.readRequesterJoinRequestSummaries(graph, addresses);
    const sentAt = expect.any(Number);
    const summaries = [
      { agentAddress: asked, status: 'pending', automatic: true, sentAt },
      { agentAddress: approved, status: 'approved', sentAt },
      { agentAddress: rejected, status: 'rejected', sentAt },
    ];
    expect(await read()).toEqual(summaries);
    expect(reads()).toBe(1);
    const single = await Promise.all(addresses.map((address) => joinState(agent, graph, address)));
    expect(single).toEqual([
      null, ...summaries.map(({ agentAddress: _address, ...state }) => expect.objectContaining(state)), null,
    ]);
    expect(none).toBe(addresses[0]);
    // A change is seen at once, and only what is not known is read.
    await agent.setRequesterJoinRequestPending(graph, none, generation(5), 'curator');
    expect(await read()).toEqual([{ agentAddress: none, status: 'pending', sentAt }, ...summaries]);
  }, 60_000);

  it('fetches as the agent whose approval it goes on with, not as one that has left the list', async () => {
    const { agent, address } = await startNode('Member', sharedChain());
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const generation = `0x${'1'.repeat(64)}`;
    const intents = intentsOf(agent);
    intents.set(graph, ethers.Wallet.createRandom().address.toLowerCase());
    const fetchedAs: unknown[] = [];
    const recovered = vi.spyOn(agent, 'recoverPendingJoinApprovalMetadata').mockImplementation(async () => {
      fetchedAs.push(intents.get(graph));
    });
    await agent.setRequesterJoinRequestPending(graph, address, generation, 'curator');
    await agent.resumeListedMemberApproval(graph, address);
    expect(recovered, 'not approved yet').not.toHaveBeenCalled();
    await agent.decideRequesterJoinRequest(graph, address, generation, 'approved', 'curator');
    await agent.resumeListedMemberApproval(graph, address);
    expect(recovered.mock.calls).toEqual([[graph, 'curator', undefined]]);
    expect(fetchedAs).toEqual([address.toLowerCase()]);
  }, 60_000);

  it('does not read the chain for a graph that is public or not registered as far as the node knows', async () => {
    const member = await startNode('Member', sharedChain());
    const read = vi.spyOn(member.agent, 'readRfc64RegisteredAuthoritySnapshotV1');
    const listing = (id: string) => member.agent.resolveMemberListing(id, new AbortController().signal);
    const foreign = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    member.agent.subscribeToContextGraph(foreign);
    expect(await listing(foreign)).toMatchObject({ kind: 'not-yet' });
    member.agent.setContextGraphSubscription(foreign, { subscribed: true, synced: false, onChainId: '77' });
    (Reflect.get(member.agent, 'onChainAccessPolicyCache') as Map<string, number>).set('77', 0);
    expect(await listing(foreign)).toEqual({ kind: 'not-applicable' });
    expect(read).not.toHaveBeenCalled();
  }, 60_000);

  it('remembers the agent it asks for only while the request or its approval stands', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId } = await privateGraph(curator.agent, curator.address, { allowedAgents: [member.address] });
    member.agent.setContextGraphSubscription(contextGraphId, { subscribed: true, synced: false });
    const own = member.address.toLowerCase();
    const intents = intentsOf(member.agent);
    const messenger = messengerOf(member.agent);
    const deliver = messenger.sendReliable.bind(messenger);
    const request = vi.spyOn(messenger, 'sendReliable').mockResolvedValue({
      delivered: true, response: new TextEncoder().encode(JSON.stringify({ ok: false, error: 'busy' })),
    });
    const send = () => member.agent.sendListedMemberJoin(contextGraphId, member.address, curator.agent.peerId, always);
    expect(await send()).toEqual({ kind: 'failed', reason: 'busy' });
    expect(intents.has(contextGraphId)).toBe(false);
    // A choice made before stays.
    intents.set(contextGraphId, own);
    await send();
    expect(intents.get(contextGraphId)).toBe(own);
    // So does another agent's, also after an error.
    intents.set(contextGraphId, '0x1');
    request.mockRejectedValueOnce(new Error('connection lost'));
    expect(await send()).toEqual({ kind: 'failed', reason: expect.stringContaining('connection lost') });
    expect(intents.get(contextGraphId)).toBe('0x1');
    // Without a profile no request goes out, the choice stays, and the user is told why.
    const sent = request.mock.calls.length;
    vi.spyOn(member.agent, 'ensureProfilePublished').mockRejectedValueOnce(new Error('profile not out'));
    expect(await send()).toEqual({ kind: 'failed', reason: 'profile not out' });
    expect(request).toHaveBeenCalledTimes(sent);
    expect(intents.get(contextGraphId)).toBe('0x1');
    // The curator approves, but its answer to the request is lost on the way.
    intents.delete(contextGraphId);
    request.mockImplementationOnce(async (...args) => {
      await deliver(...args);
      await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved);
      throw new Error('connection lost');
    });
    expect(await send()).toEqual({ kind: 'failed', reason: expect.stringContaining('connection lost') });
    expect(await joinState(member.agent, contextGraphId, member.address)).toMatchObject({ status: 'approved' });
    expect(intents.get(contextGraphId)).toBe(own);
  }, 60_000);

  it('proves a node only for a graph its own wallet still curates', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const { contextGraphId } = await privateGraph(curator.agent, curator.address, {});
    const foreign = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    curator.agent.subscribeToContextGraph(foreign);
    curator.agent.subscribeToContextGraph('no-wallet-in-this-id');
    expect(curator.agent.contextGraphsOfLocalWallets()).toEqual([contextGraphId]);
    expect(await curator.agent.curatorProofSigner(contextGraphId))
      .toEqual({ address: curator.address, privateKey: curator.wallet.privateKey });
    expect(await curator.agent.curatorProofSigner(foreign)).toBeNull();
    expect(await curator.agent.curatorProofSigner('no-wallet-in-this-id')).toBeNull();
    vi.spyOn(curator.agent, 'getContextGraphOwner')
      .mockResolvedValue(`did:dkg:agent:${ethers.Wallet.createRandom().address}`);
    expect(await curator.agent.curatorProofSigner(contextGraphId)).toBeNull();
  }, 60_000);
});
