// SPDX-License-Identifier: Apache-2.0

/**
 * A member who was on a private graph's list from the start may have no
 * approval of a join request, so nothing told its node which peer the graph's
 * owner is, and an Edge keeps no `agents` phonebook. The node asks the phonebook
 * for the owner's peer and connects to it. It takes only a peer that has shown
 * that it is the owner's. Only the network edges are replaced here.
 */
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { createOperationContext, SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';
import { createCuratorNodeProofHandler, PROTOCOL_CURATOR_NODE_PROOF } from '../src/curator-node-proof.js';
import { DKGAgent } from '../src/index.js';
import { signedPeerWalletsOf } from '../src/private-graph-member-proof.js';
import { buildAgentProfile } from '../src/profile.js';
import { emptyDetailedSync } from './_helpers/sync-on-connect-test-fixture.js';

const OWNER_WALLET = new ethers.Wallet(`0x${'a7'.repeat(32)}`);
const OWNER = OWNER_WALLET.address.toLowerCase();
const MEMBER = '0x00000000000000000000000000000000000000b1';
const GRAPH = `${OWNER}/listed-from-the-start`;
const OWNER_PEER = '12D3KooWHgiPDA9sub2NCvWnCM1hAgK6YcXZYBzi7hALYMHGtgxm';
/** The phonebook names this one for the owner's wallet too, with a newer profile. */
const OTHER_PEER = '12D3KooWDCuLesNUYHGEUY5ksEsfJGbShbZ9ep2Pu7uqCNGvgwnb';
const CORE_PEER = '12D3KooWCoreAAAAAAAA';
const MEMBER_PEER = '12D3KooWListedMember';
const PULLED = { insertedTriples: 1, failedPeers: 0, failedPhases: 0, timedOutPhases: 0, deniedPhases: 0 };

describe('connecting to the owner of a private graph', () => {
  const agents: DKGAgent[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await Promise.all(agents.splice(0).map(async (agent) => {
      await agent.stop().catch(() => {});
      await agent.store.close().catch(() => {});
    }));
  });

  /** An Edge connected to one Core, whose phonebook lists the owner unless `listed` is false. */
  async function createMember(options: { listed?: boolean; beforeAnswer?: Promise<void> } = {}) {
    const agent = await DKGAgent.create({
      name: 'ListedMember',
      nodeRole: 'edge',
      listenHost: '127.0.0.1',
      chainAdapter: new MockChainAdapter(),
      rfc64CatalogActivation: { enabled: false },
    });
    agents.push(agent);
    const internals = agent as unknown as Record<string, any>;
    const connected = new Set([CORE_PEER]);
    const onDisconnect: Array<(event: { detail: string }) => void> = [];
    const disconnect = (peerId: string) => {
      connected.delete(peerId);
      for (const listener of onDisconnect) listener({ detail: peerId });
    };
    /** The owner's node answers the proof question with its key, unless a test says otherwise; no other peer can. */
    const owner = { answers: true, beforeAnswer: Promise.resolve() };
    const proofs: string[] = [];
    internals.router = {
      send: async (peerId: string, protocol: string, data: Uint8Array) => {
        expect(protocol).toBe(PROTOCOL_CURATOR_NODE_PROOF);
        proofs.push(peerId);
        await owner.beforeAnswer;
        if (peerId === OWNER_PEER && !owner.answers) throw new Error('protocol not supported');
        return createCuratorNodeProofHandler({
          deploymentId: () => agent.chain.deploymentId,
          peerId: () => peerId,
          ownWalletGraphs: () => (peerId === OWNER_PEER ? [GRAPH] : []),
          curatorSigner: async () => ({ address: OWNER_WALLET.address, privateKey: OWNER_WALLET.privateKey }),
          allow: () => true,
        })(data, { toString: () => MEMBER_PEER });
      },
    };
    internals.node = {
      peerId: MEMBER_PEER,
      isStarted: true,
      libp2p: {
        getConnections: () => [...connected].map((peerId) => ({ remotePeer: { toString: () => peerId } })),
        getPeers: () => [...connected].map((peerId) => ({ toString: () => peerId })),
        addEventListener: (type: string, listener: (event: { detail: string }) => void) => {
          if (type === 'peer:disconnect') onDisconnect.push(listener);
        },
      },
      stop: async () => {},
    };
    internals.localAgents.clear();
    internals.localAgents.set(MEMBER, { agentAddress: MEMBER });
    internals.subscribedContextGraphs.set(GRAPH, { subscribed: true });
    internals.resolveRfc64CatalogReceiverAuthorityV1 = () => ({ legacySyncAllowed: true });
    internals.canUseSharedMemoryForContextGraph = async () => true;
    internals.isPrivateContextGraph = async () => true;
    internals.refreshMetaFromCurator = async () => false;
    internals.onDemandAgentsPhonebookEnabled = () => true;
    internals.ensurePeerAdmittedForRecovery = async () => true;
    internals.waitForSyncProtocol = async () => true;
    const dials: string[] = [];
    internals.ensurePeerConnected = async (peerId: string) => {
      dials.push(peerId);
      connected.add(peerId);
    };
    /** The peers whose `agents` graph was read. */
    const phonebookReads: string[] = [];
    internals.syncFromPeerDetailed = async (peerId: string, graphIds: string[]) => {
      expect(graphIds).toEqual([SYSTEM_CONTEXT_GRAPHS.AGENTS]);
      phonebookReads.push(peerId);
      await options.beforeAnswer;
      const quads = options.listed === false ? [] : buildAgentProfile({
        peerId: OWNER_PEER, name: 'owner', skills: [], nodeRole: 'edge', agentAddress: OWNER, lastSeen: new Date().toISOString(),
      }).quads;
      await agent.store.insert(quads);
      return {
        ...emptyDetailedSync({ completedPhases: 1, insertedTriples: quads.length }),
        fetchedDataTriples: quads.length,
        fetchedMetaTriples: 0,
        complete: true,
      };
    };
    const plan = async (peerId: string) => (await agent.planSharedMemorySyncContextGraphs(
      peerId, [GRAPH], createOperationContext('sync'),
    )).targets.map(({ contextGraphId }) => contextGraphId);
    /** Waits for the look-ups the passes started and did not wait for. */
    const background: Promise<void>[] = [];
    const pullIfDue = internals.pullFromPrivateGraphOwnerIfDue.bind(agent);
    internals.pullFromPrivateGraphOwnerIfDue = (graphId: string, ownerIsKnown: boolean) => {
      const run = pullIfDue(graphId, ownerIsKnown);
      background.push(run);
      return run;
    };
    const settled = () => Promise.all(background);
    const listOwner = () => agent.store.insert(buildAgentProfile({
      peerId: OWNER_PEER, name: 'owner', skills: [], nodeRole: 'edge', agentAddress: OWNER, lastSeen: new Date().toISOString(),
    }).quads);
    const listOther = () => agent.store.insert(buildAgentProfile({
      peerId: OTHER_PEER, name: 'other', skills: [], nodeRole: 'edge', agentAddress: OWNER, lastSeen: new Date(Date.now() + 1_000).toISOString(),
    }).quads);
    return { agent, internals, connected, disconnect, owner, proofs, dials, phonebookReads, plan, settled, listOwner, listOther };
  }

  it('asks the phonebook for the owner\'s peer, connects to it and then pulls from it alone', async () => {
    const h = await createMember();
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(h.phonebookReads).toEqual([CORE_PEER]);
    expect(h.dials).toEqual([OWNER_PEER]);
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
    expect(await h.plan(CORE_PEER)).toEqual([]);
  });

  it('does not hold up a background pass, and the next one pulls from the owner', async () => {
    let answer!: () => void;
    const h = await createMember({ beforeAnswer: new Promise<void>((resolve) => { answer = resolve; }) });
    expect(await h.plan(CORE_PEER)).toEqual([]);
    expect(await h.plan(CORE_PEER)).toEqual([]);
    await vi.waitFor(() => expect(h.phonebookReads).toEqual([CORE_PEER]));
    expect(h.dials).toEqual([]);
    answer();
    await vi.waitFor(() => expect(h.dials).toEqual([OWNER_PEER]));
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
    expect(h.phonebookReads).toEqual([CORE_PEER]);
  });

  it('looks for an owner once per pause, however many passes and peers there are', async () => {
    const h = await createMember({ listed: false });
    const lookUp = vi.spyOn(h.internals, 'lookUpGraphOwnerPeers');
    /** One pass, with the look-up it may have started. */
    const pass = async (peerId: string) => {
      await h.plan(peerId);
      await h.settled();
    };
    await pass(CORE_PEER);
    expect(lookUp).toHaveBeenCalledTimes(1);
    await pass(CORE_PEER);
    await pass(OWNER_PEER);
    expect(lookUp).toHaveBeenCalledTimes(1);

    // A new subscription, as after an approved join, does not wait for the pause.
    h.agent.requestOnDemandAgentsPhonebook(GRAPH, 'reconcile');
    await pass(CORE_PEER);
    expect(lookUp).toHaveBeenCalledTimes(1);
    h.agent.requestOnDemandAgentsPhonebook(GRAPH, 'subscribe');
    await pass(CORE_PEER);
    expect(lookUp).toHaveBeenCalledTimes(2);

    // Neither does a caller that waits for the owner.
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(lookUp).toHaveBeenCalledTimes(3);

    // A profile that arrives in the meantime is used at once.
    await h.listOwner();
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
    expect(lookUp).toHaveBeenCalledTimes(3);
  });

  it('pulls from an owner that was connected before the phonebook named it', async () => {
    const h = await createMember();
    h.connected.add(OWNER_PEER);
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(PULLED);
    // The sync of the connection itself: the owner is not known yet.
    expect(await h.plan(OWNER_PEER)).toEqual([]);
    await vi.waitFor(() => expect(pull).toHaveBeenCalledTimes(1));
    expect(pull).toHaveBeenCalledWith(OWNER_PEER, [GRAPH], { source: 'reconcile' });
    expect(h.dials).toEqual([]);
  });

  /** Passes over the Core, each after the pause of the one before. */
  const passes = async (h: Awaited<ReturnType<typeof createMember>>, count: number) => {
    for (let pass = 0; pass < count; pass += 1) {
      await h.plan(CORE_PEER);
      await h.settled();
      vi.setSystemTime(Date.now() + 60_000);
    }
  };

  it('connects to an owner whose profile arrives after a look-up in vain', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await createMember({ listed: false });
    await passes(h, 1);
    expect(h.dials).toEqual([]);
    await h.listOwner();
    await passes(h, 2);
    expect(h.dials).toEqual([OWNER_PEER]);
  });

  it('pulls from a connected owner whose profile arrives after a look-up in vain, once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await createMember({ listed: false });
    h.connected.add(OWNER_PEER);
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(PULLED);
    await passes(h, 1);
    expect(pull).not.toHaveBeenCalled();
    await h.listOwner();
    await passes(h, 3);
    expect(pull).toHaveBeenCalledExactlyOnceWith(OWNER_PEER, [GRAPH], { source: 'reconcile' });
  });

  it.each([
    ['broke off', { ...PULLED, insertedTriples: 0, failedPhases: 1 }],
    ['ran out of time', { ...PULLED, timedOutPhases: 1 }],
    ['was refused', { ...PULLED, insertedTriples: 0, deniedPhases: 1 }],
    ['found no free slot', { ...PULLED, insertedTriples: 0, deferredBackpressure: 1 }],
  ])('pulls again from a connected owner when the pull %s, three times at most', async (_how, inVain) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await createMember();
    h.connected.add(OWNER_PEER);
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(inVain);
    await passes(h, 2);
    expect(pull).toHaveBeenCalledTimes(2);
    pull.mockResolvedValueOnce(PULLED);
    await passes(h, 3);
    expect(pull).toHaveBeenCalledTimes(3);

    // For a graph that never gets a complete answer, too, the regular passes take over.
    const other = await createMember();
    other.connected.add(OWNER_PEER);
    const pullInVain = vi.spyOn(other.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(inVain);
    await passes(other, 6);
    expect(pullInVain).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['stopped', (h: Awaited<ReturnType<typeof createMember>>) => { h.internals.node.stopSignal = AbortSignal.abort(); }],
    ['left the graph', (h: Awaited<ReturnType<typeof createMember>>) => { h.internals.subscribedContextGraphs.delete(GRAPH); }],
  ])('looks for no owner and pulls nothing once the node has %s', async (_what, change) => {
    const h = await createMember();
    h.connected.add(OWNER_PEER);
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(PULLED);
    change(h);
    await h.internals.pullFromPrivateGraphOwnerIfDue(GRAPH, false);
    expect(h.phonebookReads).toEqual([]);
    expect(pull).not.toHaveBeenCalled();
  });

  it('leaves the pull from an owner it connected to itself to that connection', async () => {
    const h = await createMember();
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(PULLED);
    await h.plan(CORE_PEER);
    await h.settled();
    expect(h.dials).toEqual([OWNER_PEER]);
    expect(pull).not.toHaveBeenCalled();
  });

  it('goes on to the next peer when the first one it reaches has not shown that it is the owner\'s', async () => {
    const h = await createMember();
    await h.listOther();
    await h.listOwner();
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(PULLED);
    await h.internals.pullFromPrivateGraphOwnerIfDue(GRAPH, false);
    expect(h.dials).toEqual([OTHER_PEER, OWNER_PEER]);
    expect(h.proofs).toEqual([OTHER_PEER, OWNER_PEER]);
    expect(pull).not.toHaveBeenCalled();
    // The syncs of the two new connections.
    expect(await h.plan(OTHER_PEER)).toEqual([]);
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
  });

  it('pulls from the connected peer that has shown that it is the owner\'s, and from no other', async () => {
    const h = await createMember();
    await h.listOther();
    await h.listOwner();
    for (const peerId of [OTHER_PEER, OWNER_PEER]) h.connected.add(peerId);
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(PULLED);
    await h.internals.pullFromPrivateGraphOwnerIfDue(GRAPH, false);
    expect(h.dials).toEqual([]);
    expect(pull).toHaveBeenCalledExactlyOnceWith(OWNER_PEER, [GRAPH], { source: 'reconcile' });
  });

  it('pulls itself when the sync of the new connection came before the peer had shown that it is the owner\'s', async () => {
    const h = await createMember();
    let answer!: () => void;
    h.owner.beforeAnswer = new Promise<void>((resolve) => { answer = resolve; });
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(PULLED);
    const search = h.internals.pullFromPrivateGraphOwnerIfDue(GRAPH, false);
    await vi.waitFor(() => expect(h.proofs).toEqual([OWNER_PEER]));
    expect(await h.plan(OWNER_PEER)).toEqual([]);
    answer();
    await search;
    expect(pull).toHaveBeenCalledExactlyOnceWith(OWNER_PEER, [GRAPH], { source: 'reconcile' });
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
  });

  /** An owner's node that does not support the question, which the search has connected to. */
  const reachedInVain = async () => {
    const h = await createMember();
    h.owner.answers = false;
    const pull = vi.spyOn(h.internals, 'syncSharedMemoryFromPeerDetailed').mockResolvedValue(PULLED);
    await h.internals.pullFromPrivateGraphOwnerIfDue(GRAPH, false);
    expect(h.dials).toEqual([OWNER_PEER]);
    expect(pull).not.toHaveBeenCalled();
    expect(await h.plan(OWNER_PEER)).toEqual([]);
    return h;
  };

  it('leaves the graph to the next connection when the owner\'s node can\'t show what it is', async () => {
    const h = await reachedInVain();
    h.disconnect(OWNER_PEER);
    h.connected.add(OWNER_PEER);
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
  });

  it('lets a catch-up that somebody asked for go on with the peer that this node\'s records name', async () => {
    const h = await reachedInVain();
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(await h.plan(OWNER_PEER)).toEqual([]);
    h.internals.preferredSyncPeers.set(GRAPH, OWNER_PEER);
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
  });

  it('pulls once the owner\'s wallet has signed a sync request on such a connection', async () => {
    const h = await reachedInVain();
    signedPeerWalletsOf(h.agent).note(GRAPH, OWNER_PEER, MEMBER);
    expect(await h.plan(OWNER_PEER)).toEqual([]);
    signedPeerWalletsOf(h.agent).note(GRAPH, OWNER_PEER, OWNER);
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
  });

  it.each([
    ['its wallet signed a sync request', (h: Awaited<ReturnType<typeof createMember>>) => {
      signedPeerWalletsOf(h.agent).note(GRAPH, OWNER_PEER, OWNER);
    }],
    ['it approved this node\'s join', (h: Awaited<ReturnType<typeof createMember>>) => {
      h.internals.localApprovedAgentByCG.set(GRAPH, MEMBER);
      h.internals.readRequesterJoinRequestState = async () => ({ status: 'approved', curatorPeerId: OWNER_PEER });
    }],
  ])('does not ask a peer for the proof when %s', async (_why, show) => {
    const h = await createMember();
    show(h);
    await h.internals.searchPrivateGraphOwner(GRAPH);
    expect(h.dials).toEqual([OWNER_PEER]);
    expect(h.proofs).toEqual([]);
    expect(await h.plan(OWNER_PEER)).toEqual([GRAPH]);
  });

  it('does not ask again while the proof holds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await createMember();
    h.connected.add(OWNER_PEER);
    for (const [minutes, asked] of [[0, 1], [14, 1], [2, 2]] as const) {
      vi.setSystemTime(Date.now() + minutes * 60_000);
      expect(await h.internals.searchPrivateGraphOwner(GRAPH)).toEqual({ toPullFrom: [OWNER_PEER], unreached: false });
      expect(h.proofs).toHaveLength(asked);
    }
  });

  it('shares one lookup between calls for the same graph', async () => {
    const h = await createMember();
    await Promise.all([h.agent.connectPrivateGraphOwner(GRAPH), h.agent.connectPrivateGraphOwner(GRAPH)]);
    expect(h.phonebookReads).toEqual([CORE_PEER]);
    expect(h.dials).toEqual([OWNER_PEER]);
  });

  it('dials an owner the phonebook already names without reading it again', async () => {
    const h = await createMember();
    await h.agent.connectPrivateGraphOwner(GRAPH);
    h.disconnect(OWNER_PEER);
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(h.dials).toEqual([OWNER_PEER, OWNER_PEER]);
    expect(h.phonebookReads).toEqual([CORE_PEER]);
  });

  it.each([
    ['on the owner\'s own node', (internals: Record<string, any>) => { internals.localAgents.set(OWNER, { agentAddress: OWNER }); }],
    ['for a public graph', (internals: Record<string, any>) => { internals.isPrivateContextGraph = async () => false; }],
    ['for a graph with pinned providers', (internals: Record<string, any>) => {
      internals.resolveRfc64CompleteSwmProviderPeerIdsV1 = () => [CORE_PEER];
    }],
  ])('asks nobody %s', async (_label, change) => {
    const h = await createMember();
    change(h.internals);
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(h.phonebookReads).toEqual([]);
    expect(h.dials).toEqual([]);
  });

  it('says why a peer was not asked, and keeps the pause between two phonebook reads', async () => {
    const h = await createMember({ listed: false });
    h.internals.createSwmTargetExecutorSessionV1 = () => ({
      recoverPrivateTarget: async () => { throw new Error('nobody may be asked'); },
    });
    await h.agent.connectPrivateGraphOwner(GRAPH);
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(h.phonebookReads).toEqual([CORE_PEER]);
    expect(h.dials).toEqual([]);
    const unknownOwner = await h.agent.syncSharedMemoryFromPeerDetailed(CORE_PEER, [GRAPH]);
    expect(unknownOwner).toMatchObject({ insertedTriples: 0, failedPeers: 0 });
    expect(unknownOwner.notAsked).toMatch(/does not know the peer of the private graph's owner/);

    await h.listOwner();
    const otherPeer = await h.agent.syncSharedMemoryFromPeerDetailed(CORE_PEER, [GRAPH]);
    expect(otherPeer.notAsked).toMatch(/is not the private graph's owner/);
  });
});
