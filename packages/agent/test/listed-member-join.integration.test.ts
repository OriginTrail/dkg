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
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  encodeCuratorNodeProofResponse,
  signCuratorNodeProof,
  PROTOCOL_CURATOR_NODE_PROOF,
} from '../src/curator-node-proof.js';
import { DKGAgent, type ContextGraphSubscriptionRecord } from '../src/index.js';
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

interface NodeOptions {
  readonly wallet?: ethers.HDNodeWallet;
  readonly signer?: string;
  readonly dataDir?: string;
  readonly subscriptions?: Map<string, ContextGraphSubscriptionRecord>;
  readonly beforeStart?: (agent: DKGAgent) => void;
}

async function startNode(name: string, chain: ReturnType<typeof sharedChain>, options: NodeOptions = {}) {
  const wallet = options.wallet ?? ethers.Wallet.createRandom();
  const dataDir = options.dataDir ?? await mkdtemp(join(tmpdir(), 'dkg-listed-member-'));
  if (options.dataDir === undefined) dirs.push(dataDir);
  const subscriptions = options.subscriptions;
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

/** Subscribe, and wait until the member's node has looked at its listing once and is done with it. */
async function subscribeAndLook(member: DKGAgent, contextGraphId: string, onChainId: string): Promise<void> {
  const look = vi.spyOn(member, 'resolveMemberListing');
  member.subscribeToContextGraph(contextGraphId, { onChainId });
  expect(await eventually(() => look.mock.settledResults.length, (count) => count > 0)).toBe(1);
  await sleep(1_000);
}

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
    await subscribeAndLook(member.agent, contextGraphId, onChainId);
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
    const forwarded = vi.spyOn(member.agent, 'forwardJoinRequest');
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
    await subscribeAndLook(member.agent, contextGraphId, onChainId);
    expect(await member.agent.resolveMemberListing(contextGraphId, new AbortController().signal))
      .toMatchObject({ kind: 'not-applicable', notice: expect.stringContaining('changed owner') });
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
    await subscribeAndLook(member.agent, contextGraphId, onChainId);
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
    await subscribeAndLook(member.agent, contextGraphId, onChainId);
    expect(await joinState(member.agent, contextGraphId, member.address)).toBeNull();
    const delegation = await member.agent.signJoinRequest(contextGraphId, member.address);
    await member.agent.forwardJoinRequest(contextGraphId, delegation, 'member', curator.agent.peerId);
    expect(await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved))
      .toMatchObject({ status: 'approved' });
  }, 60_000);
});

describe('the agent\'s side of a listed member\'s join', () => {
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
    await member.agent.signJoinRequest(contextGraphId, third.agentAddress);
    expect(await listing()).toMatchObject({
      kind: 'listed', agents: [third.agentAddress, second.agentAddress, member.address],
    });
    for (const agent of member.agent.localAgents.values()) agent.privateKey = undefined;
    expect(await listing()).toMatchObject({ kind: 'not-yet' });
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

  it('forgets the agent it signed for when the curator\'s node did not take the request', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    const { contextGraphId } = await privateGraph(curator.agent, curator.address, { allowedAgents: [member.address] });
    const intents = Reflect.get(member.agent, 'localApprovedAgentByCG') as Map<string, string>;
    const forward = vi.spyOn(member.agent, 'forwardJoinRequest')
      .mockResolvedValue({ delivered: 0, errors: ['busy'], refusal: 'busy' });
    const send = () => member.agent.sendListedMemberJoin(contextGraphId, member.address, curator.agent.peerId);
    expect(await send()).toEqual({ accepted: false, reason: 'busy' });
    expect(intents.has(contextGraphId)).toBe(false);
    // A choice made before stays.
    intents.set(contextGraphId, member.address.toLowerCase());
    await send();
    expect(intents.has(contextGraphId)).toBe(true);
    forward.mockResolvedValue({ delivered: 0, queued: true, errors: [] });
    expect(await send()).toEqual({ accepted: true });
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
