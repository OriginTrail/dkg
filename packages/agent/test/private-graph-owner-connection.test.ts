// SPDX-License-Identifier: Apache-2.0

/**
 * A member who was on a private graph's list from the start sent no join
 * request, so nothing told its node which peer the graph's owner is, and an
 * Edge keeps no `agents` phonebook. The node asks the phonebook for the owner's
 * peer and connects to it. Only the network edges are replaced here.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { createOperationContext, SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';
import { DKGAgent } from '../src/index.js';
import { buildAgentProfile } from '../src/profile.js';
import { emptyDetailedSync } from './_helpers/sync-on-connect-test-fixture.js';

const OWNER = '0x64529c023d853371228923b4fda5fb22f929bf51';
const MEMBER = '0x00000000000000000000000000000000000000b1';
const GRAPH = `${OWNER}/listed-from-the-start`;
const OWNER_PEER = '12D3KooWHgiPDA9sub2NCvWnCM1hAgK6YcXZYBzi7hALYMHGtgxm';
const CORE_PEER = '12D3KooWCoreAAAAAAAA';
const MEMBER_PEER = '12D3KooWListedMember';

describe('connecting to the owner of a private graph', () => {
  const agents: DKGAgent[] = [];
  afterEach(async () => {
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
    internals.node = {
      peerId: MEMBER_PEER,
      isStarted: true,
      libp2p: {
        getConnections: () => [...connected].map((peerId) => ({ remotePeer: { toString: () => peerId } })),
        getPeers: () => [...connected].map((peerId) => ({ toString: () => peerId })),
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
    return { agent, internals, connected, dials, phonebookReads, plan };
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

  it('shares one lookup between calls for the same graph', async () => {
    const h = await createMember();
    await Promise.all([h.agent.connectPrivateGraphOwner(GRAPH), h.agent.connectPrivateGraphOwner(GRAPH)]);
    expect(h.phonebookReads).toEqual([CORE_PEER]);
    expect(h.dials).toEqual([OWNER_PEER]);
  });

  it('dials an owner the phonebook already names without reading it again', async () => {
    const h = await createMember();
    await h.agent.connectPrivateGraphOwner(GRAPH);
    h.connected.delete(OWNER_PEER);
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

    await h.agent.store.insert(buildAgentProfile({
      peerId: OWNER_PEER, name: 'owner', skills: [], nodeRole: 'edge', agentAddress: OWNER, lastSeen: new Date().toISOString(),
    }).quads);
    const otherPeer = await h.agent.syncSharedMemoryFromPeerDetailed(CORE_PEER, [GRAPH]);
    expect(otherPeer.notAsked).toMatch(/is not the private graph's owner/);
  });
});
