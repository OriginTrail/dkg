// SPDX-License-Identifier: Apache-2.0

/**
 * A member of a private graph whose `agents` phonebook names no peer for the
 * graph's owner, as on an Edge. Only a pull from the owner brings the shares
 * made before the member joined; the peer that approved the join is that peer
 * for as long as the approval and the membership hold, also when the phonebook
 * names another one.
 */
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter, NoChainAdapter } from '@origintrail-official/dkg-chain';
import {
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  createOperationContext,
  DKG_ONTOLOGY as D,
  PROTOCOL_SYNC,
} from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import {
  DKGAgent,
  type ContextGraphMembershipRecord,
  type ContextGraphSubscriptionRecord,
} from '../src/index.js';
import { signedPeerWalletsOf } from '../src/private-graph-member-proof.js';
import { buildAgentProfile } from '../src/profile.js';
import { toSyncTransportFailureError } from '../src/sync/error-tags.js';
import { createRfc64RolloutAgentHarness, RFC64_ROLLOUT_DEPLOYMENT } from './_helpers/rfc64-rollout-agent-harness.js';
import {
  allowAllNetworkAdmission,
  asSyncOnConnectTestAgent,
  emptyDetailedSync,
  peerSyncSessionDriver,
  resetPeerSyncSessionForTest,
} from './_helpers/sync-on-connect-test-fixture.js';

const OWNER = '0x64529c023d853371228923b4fda5fb22f929bf51';
const OTHER_WALLET = '0x00000000000000000000000000000000000000a2';
const MEMBER = '0x00000000000000000000000000000000000000b1';
const GRAPH = `${OWNER}/joined-late`;
const SECOND_GRAPH = `${OWNER}/joined-late-too`;
const OWNER_PEER = '12D3KooWHgiPDA9sub2NCvWnCM1hAgK6YcXZYBzi7hALYMHGtgxm';
const NEW_OWNER_PEER = '12D3KooWDCuLesNUYHGEUY5ksEsfJGbShbZ9ep2Pu7uqCNGvgwnb';
const CORE_PEER = '12D3KooWCoreAAAAAAAA';
const MEMBER_PEER = '12D3KooWLateMember';
const GENERATION = `0x${'12'.repeat(32)}`;
const NEXT_GENERATION = `0x${'34'.repeat(32)}`;

/** The graph's definition and member list as the owner's node serves them. */
function definition(graphId: string, member: string, memberPeer: string): Quad[] {
  const graph = contextGraphMetaGraphUri(graphId);
  const root = (predicate: string, object: string) => ({
    graph, subject: contextGraphDataGraphUri(graphId), predicate, object,
  });
  const delegation = (predicate: string, value: string) => ({
    graph, subject: `did:dkg:agent-delegation:${graphId}:${member}`, predicate, object: JSON.stringify(value),
  });
  return [
    root(D.RDF_TYPE, D.DKG_CONTEXT_GRAPH),
    root(D.DKG_ACCESS_POLICY, JSON.stringify('private')),
    root(D.DKG_CREATOR, `did:dkg:agent:${OWNER_PEER}`),
    root(D.DKG_CURATOR, `did:dkg:agent:${OWNER}`),
    root(D.DKG_REGISTRATION_STATUS, JSON.stringify('unregistered')),
    root(D.DKG_ALLOWED_AGENT, JSON.stringify(OWNER)),
    root(D.DKG_ALLOWED_AGENT, JSON.stringify(member)),
    delegation(D.DKG_DELEGATION_AGENT, member),
    delegation(D.DKG_DELEGATION_ISSUED_AT, String(Date.now() - 1_000)),
    delegation(D.DKG_ALLOWED_DELEGATEE_PEER, memberPeer),
  ];
}

async function plan(agent: DKGAgent, peerId: string, graphIds: string[]): Promise<string[]> {
  const { targets } = await agent.planSharedMemorySyncContextGraphs(
    peerId, graphIds, createOperationContext('sync'),
  );
  return targets.map(({ contextGraphId }) => contextGraphId);
}

describe('pulling a private graph from the peer that approved the join', () => {
  const agents: DKGAgent[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(agents.splice(0).map(async (agent) => {
      await agent.stop().catch(() => {});
      await agent.store.close().catch(() => {});
    }));
  });

  async function createMember(nodeRole: 'edge' | 'core' = 'edge') {
    const agent = await DKGAgent.create({
      name: `LateMember-${nodeRole}`,
      nodeRole,
      listenHost: '127.0.0.1',
      chainAdapter: new MockChainAdapter(),
      rfc64CatalogActivation: { enabled: false },
    });
    agents.push(agent);
    // Only the network and the read decision are replaced. The join state, the
    // graph's metadata, the phonebook and planning are the agent's own.
    const internals = agent as unknown as Record<string, any>;
    internals.node = {
      peerId: MEMBER_PEER,
      isStarted: true,
      libp2p: { getConnections: () => [], getPeers: () => [] },
      stop: async () => {},
    };
    internals.localAgents.clear();
    internals.localAgents.set(MEMBER, { agentAddress: MEMBER });
    internals.resolveRfc64CatalogReceiverAuthorityV1 = () => ({ legacySyncAllowed: true });
    internals.canUseSharedMemoryForContextGraph = async () => true;
    internals.isPrivateContextGraph = async () => true;
    internals.refreshMetaFromCurator = async () => false;

    const follow = async (graphId: string) => {
      await agent.store.insert(definition(graphId, MEMBER, MEMBER_PEER));
      internals.contextGraphMetaProjection.markDirty(graphId);
      internals.subscribedContextGraphs.set(graphId, { subscribed: true });
    };
    /** Ask the owner's peer and take its approval, as the join handlers do. */
    const approve = async (graphId: string, options: { generation?: string; owner?: string; era?: string } = {}) => {
      const generation = options.generation ?? GENERATION;
      await agent.setRequesterJoinRequestPending(graphId, MEMBER, generation, OWNER_PEER);
      await expect(agent.decideRequesterJoinRequest(graphId, MEMBER, generation, 'approved', OWNER_PEER, {
        agentAddress: options.owner ?? OWNER, authorityEra: options.era ?? '0',
      })).resolves.toMatchObject({ kind: 'approved' });
      internals.localApprovedAgentByCG.set(graphId, MEMBER);
    };
    const setMeta = async (graphId: string, predicate: string, object: string) => {
      await agent.store.insert([{
        graph: contextGraphMetaGraphUri(graphId), subject: contextGraphDataGraphUri(graphId), predicate, object,
      }]);
      internals.contextGraphMetaProjection.markDirty(graphId);
    };
    /** The phonebook learns that the owner's agent runs on `peerId`. */
    const phonebookNames = (peerId: string) => agent.store.insert(buildAgentProfile({
      peerId, name: 'owner', skills: [], nodeRole: 'edge', agentAddress: OWNER, lastSeen: new Date().toISOString(),
    }).quads);
    return { agent, internals, follow, approve, setMeta, phonebookNames };
  }

  it.each(['edge', 'core'] as const)('pulls each graph from that peer and from nobody else (%s)', async (nodeRole) => {
    const h = await createMember(nodeRole);
    for (const graphId of [GRAPH, SECOND_GRAPH]) {
      await h.follow(graphId);
      await h.approve(graphId);
    }
    expect(await h.agent.discovery.findAgents()).toEqual([]);
    expect(await plan(h.agent, OWNER_PEER, [GRAPH, SECOND_GRAPH])).toEqual([GRAPH, SECOND_GRAPH]);
    expect(await plan(h.agent, CORE_PEER, [GRAPH, SECOND_GRAPH])).toEqual([]);
  });

  it('pulls at the next sync with that peer when the first pull fails', async () => {
    const h = await createMember();
    await h.follow(GRAPH);
    await h.approve(GRAPH);
    const agent = asSyncOnConnectTestAgent(h.agent);
    resetPeerSyncSessionForTest(agent);
    allowAllNetworkAdmission(agent);
    agent.started = true;
    agent.getPeerProtocols = async () => [PROTOCOL_SYNC];
    agent.refreshMetaSyncedFlags = async () => undefined;
    agent.discoverContextGraphsFromStore = async () => 0;
    h.agent.config.syncContextGraphs = [GRAPH];
    h.internals.syncDurableRecoveryContextGraph = async () => (
      { result: { ...emptyDetailedSync({ completedPhases: 1 }), complete: true } }
    );
    h.internals.syncFromPeerDetailed = async () => ({ ...emptyDetailedSync({ completedPhases: 1 }), complete: true });
    const asked: Array<[string, string[]]> = [];
    h.internals.syncSharedMemoryFromPeerDetailed = async (peerId: string, graphIds: string[]) => {
      asked.push([peerId, graphIds]);
      if (asked.length === 1) throw new Error('the owner went away');
      return emptyDetailedSync({ completedPhases: 1 });
    };

    await agent.trySyncFromPeer(OWNER_PEER).catch(() => undefined);
    expect(asked).toEqual([[OWNER_PEER, [GRAPH]]]);
    await agent.trySyncFromPeer(OWNER_PEER, undefined, 'reconcile');
    expect(asked).toEqual([[OWNER_PEER, [GRAPH]], [OWNER_PEER, [GRAPH]]]);
  });

  it.each([
    {
      name: 'goes on with the other graphs of a peer that refuses some, and does not pause it',
      failure: (graphId: string) => Object.assign(
        new Error(`Sync denied by ${OWNER_PEER} for "${graphId}" (meta)`), { syncDenied: true },
      ),
      asksTheReadableGraph: true,
      pauses: undefined,
    },
    {
      name: 'pauses a peer whose connection breaks',
      failure: () => toSyncTransportFailureError(new Error('stream reset')),
      asksTheReadableGraph: false,
      pauses: 1,
    },
  ])('$name', async ({ failure, asksTheReadableGraph, pauses }) => {
    // Three rounds in a row that never reached the peer end the batch. The names
    // contain words that a broken connection's message has too.
    const failing = ['closed-beta', 'presets', 'aborted-trial'].map((name) => `${OWNER}/${name}`);
    const readable = `${OWNER}/still-member`;
    const graphIds = [...failing, readable];
    const h = await createMember();
    for (const graphId of graphIds) {
      await h.follow(graphId);
      await h.approve(graphId);
    }
    const agent = asSyncOnConnectTestAgent(h.agent);
    resetPeerSyncSessionForTest(agent);
    allowAllNetworkAdmission(agent);
    agent.started = true;
    agent.getPeerProtocols = async () => [PROTOCOL_SYNC];
    agent.refreshMetaSyncedFlags = async () => undefined;
    agent.discoverContextGraphsFromStore = async () => 0;
    h.agent.config.syncContextGraphs = graphIds;
    h.internals.node.libp2p.getPeers = () => [{ toString: () => OWNER_PEER }];
    h.internals.syncDurableRecoveryContextGraph = async () => (
      { result: { ...emptyDetailedSync({ completedPhases: 1 }), complete: true } }
    );
    h.internals.syncFromPeerDetailed = async () => ({ ...emptyDetailedSync({ completedPhases: 1 }), complete: true });
    const asked: string[] = [];
    h.internals.createSwmTargetExecutorSessionV1 = () => ({
      recoverPrivateTarget: async ({ contextGraphId }: { contextGraphId: string }) => {
        asked.push(contextGraphId);
        if (contextGraphId !== readable) throw failure(contextGraphId);
        return { completed: true, insertedDataQuads: 1, insertedMetaQuads: 1, droppedDataTriples: 0 };
      },
    });

    await agent.attemptSyncFromPeerWithReconcilerAccounting(OWNER_PEER, {
      protocolsKey: PROTOCOL_SYNC,
      connectionKey: null,
    });

    expect(asked).toEqual(asksTheReadableGraph ? graphIds : failing);
    const state = peerSyncSessionDriver(agent).snapshot(OWNER_PEER);
    expect(state.backoff?.failures).toBe(pauses);
    // Neither round makes the peer count as fully synced.
    expect(state.lastSuccessfulSync).toBeUndefined();
  });

  it('ends when the member is removed', async () => {
    const h = await createMember();
    await h.follow(GRAPH);
    await h.approve(GRAPH);
    expect(await plan(h.agent, OWNER_PEER, [GRAPH])).toEqual([GRAPH]);
    await h.setMeta(GRAPH, D.DKG_REVOKED_AGENT, JSON.stringify(MEMBER));
    expect(await plan(h.agent, OWNER_PEER, [GRAPH])).toEqual([]);
  });

  it('counts a removal that the refresh before the pull brings', async () => {
    const h = await createMember();
    await h.follow(GRAPH);
    await h.approve(GRAPH);
    h.internals.refreshMetaFromCurator = async () => {
      await h.setMeta(GRAPH, D.DKG_REVOKED_AGENT, JSON.stringify(MEMBER));
      return true;
    };
    expect(await plan(h.agent, OWNER_PEER, [GRAPH])).toEqual([]);
  });

  it('ends when the graph is no longer followed', async () => {
    const h = await createMember();
    await h.follow(GRAPH);
    await h.approve(GRAPH);
    h.internals.subscribedContextGraphs.set(GRAPH, { subscribed: false });
    expect(await plan(h.agent, OWNER_PEER, [GRAPH])).toEqual([]);
  });

  it('ends with a new join request and holds again with its approval', async () => {
    const h = await createMember();
    await h.follow(GRAPH);
    await h.approve(GRAPH);
    await h.agent.setRequesterJoinRequestPending(GRAPH, MEMBER, NEXT_GENERATION, NEW_OWNER_PEER);
    expect(await plan(h.agent, OWNER_PEER, [GRAPH])).toEqual([]);
    expect(await plan(h.agent, NEW_OWNER_PEER, [GRAPH])).toEqual([]);
    await h.approve(GRAPH, { generation: NEXT_GENERATION });
    expect(await plan(h.agent, OWNER_PEER, [GRAPH])).toEqual([GRAPH]);
  });

  it('still pulls from that peer when the phonebook names another one for the owner, until the approval ends', async () => {
    const h = await createMember();
    await h.follow(GRAPH);
    await h.approve(GRAPH);
    await h.phonebookNames(NEW_OWNER_PEER);
    expect(await plan(h.agent, OWNER_PEER, [GRAPH])).toEqual([GRAPH]);
    expect(await plan(h.agent, NEW_OWNER_PEER, [GRAPH])).toEqual([GRAPH]);
    expect(await plan(h.agent, CORE_PEER, [GRAPH])).toEqual([]);
    await h.setMeta(GRAPH, D.DKG_REVOKED_AGENT, JSON.stringify(MEMBER));
    expect(await plan(h.agent, OWNER_PEER, [GRAPH])).toEqual([]);
  });

  it.each([
    ['names another wallet than the graph id', { owner: OTHER_WALLET }],
    ['was made after the graph changed hands', { era: '1' }],
  ])('does not count an approval that %s', async (_label, approval) => {
    const h = await createMember();
    await h.follow(GRAPH);
    await h.approve(GRAPH, approval);
    expect(await plan(h.agent, OWNER_PEER, [GRAPH])).toEqual([]);
  });

  it('asks the phonebook for the owner only while that peer is not connected', async () => {
    const h = await createMember();
    await h.follow(GRAPH);
    await h.approve(GRAPH);
    let connected = OWNER_PEER;
    h.internals.node.libp2p.getPeers = () => [{ toString: () => connected }];
    const asked = vi.spyOn(h.agent, 'ensureAgentsInOnDemandPhonebook').mockResolvedValue(new Set<string>());
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(asked).not.toHaveBeenCalled();
    connected = CORE_PEER;
    await h.agent.connectPrivateGraphOwner(GRAPH);
    expect(asked).toHaveBeenCalledExactlyOnceWith([OWNER], expect.anything(), 'owner');
  });

  it('says of another peer that it is not the owner\'s, and that the owner is not known only without an approval', async () => {
    const h = await createMember();
    await h.follow(GRAPH);
    const notAsked = async (peerId: string) => (
      await h.agent.planSharedMemorySyncContextGraphs(peerId, [GRAPH], createOperationContext('sync'))
    ).notAsked;
    expect(await notAsked(CORE_PEER)).toMatch(/does not know the peer of the private graph's owner yet/);
    await h.approve(GRAPH);
    expect(await notAsked(CORE_PEER)).toMatch(/this peer is not the private graph's owner/);
    expect(await notAsked(OWNER_PEER)).toBeUndefined();
    expect(await plan(h.agent, OWNER_PEER, [GRAPH])).toEqual([GRAPH]);
  });

  it('says it also when the owner\'s wallet signed on a peer', async () => {
    const h = await createMember();
    await h.follow(GRAPH);
    signedPeerWalletsOf(h.agent).note(GRAPH, OWNER_PEER, OWNER);
    const { notAsked, targets } = await h.agent.planSharedMemorySyncContextGraphs(CORE_PEER, [GRAPH], createOperationContext('sync'));
    expect(targets).toEqual([]);
    expect(notAsked).toMatch(/this peer is not the private graph's owner/);
  });

  it('changes nothing for a member who was listed without a join request', async () => {
    const h = await createMember();
    await h.follow(GRAPH);
    expect(await plan(h.agent, OWNER_PEER, [GRAPH])).toEqual([]);
    await h.phonebookNames(OWNER_PEER);
    expect(await plan(h.agent, OWNER_PEER, [GRAPH])).toEqual([GRAPH]);
  });
});

describe('after a restart of the member', () => {
  const h = createRfc64RolloutAgentHarness();
  afterEach(h.cleanup);

  it('still pulls from the peer that approved the join', async () => {
    const dataDir = await h.createDataDir('approved-join-owner-pull');
    const subscriptions = new Map<string, ContextGraphSubscriptionRecord>();
    const memberships = new Map<string, ContextGraphMembershipRecord & { updatedAt: number }>();
    const membershipKey = (contextGraphId: string, type: string, id: string) => (
      `${contextGraphId}\0${type}\0${id.toLowerCase()}`
    );
    const startOptions = (name: string) => ({
      name,
      dataDir,
      persistentStorePath: join(dataDir, 'store'),
      config: {
        chainAdapter: Object.assign(new NoChainAdapter(), {
          resolveContextGraphIdByNameHash: async () => null,
          contextGraphAuthorityIndexRevisionReader: {
            resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: async () => new Map(),
            whenIdle: async () => undefined,
            readContextGraphAuthorityIndexRevisions: async () => new Map(),
          },
        }),
        rfc64CatalogDeploymentProfile: RFC64_ROLLOUT_DEPLOYMENT,
        contextGraphSubscriptionStore: {
          loadAll: async () => [...subscriptions.values()].map((row) => ({ ...row })),
          load: async (id: string) => subscriptions.get(id) ?? null,
          save: async (row: ContextGraphSubscriptionRecord) => { subscriptions.set(row.id, { ...row }); },
          delete: async (id: string) => { subscriptions.delete(id); },
        },
        contextGraphMembershipStore: {
          loadAll: async () => [...memberships.values()].map((row) => ({ ...row })),
          upsert: async (row: ContextGraphMembershipRecord & { updatedAt: number }) => {
            memberships.set(membershipKey(row.contextGraphId, row.principalType, row.principalId), { ...row });
          },
          delete: async (id: string, type: string, principal: string) => {
            memberships.delete(membershipKey(id, type, principal));
          },
        },
      },
    });

    const first = await h.startAgent(startOptions('approved-join-first'));
    const member = (await first.registerAgent('late member')).agentAddress.toLowerCase();
    await first.setRequesterJoinRequestPending(GRAPH, member, GENERATION, OWNER_PEER);
    await first.decideRequesterJoinRequest(GRAPH, member, GENERATION, 'approved', OWNER_PEER, {
      agentAddress: OWNER, authorityEra: '0',
    });
    await first.store.insert(definition(GRAPH, member, first.peerId));
    await first.persistJoinApprovalStateStrict(GRAPH, {
      contextGraphId: GRAPH,
      principalType: 'agent',
      principalId: member,
      role: 'participant',
      status: 'active',
      source: 'join-approved',
      metadata: { curatorPeerId: OWNER_PEER },
    }, {
      syncMode: 'always-on', subscribed: true, pendingMeta: false, synced: false, sharedMemorySynced: false, metaSynced: true,
    });

    const restarted = await h.restartAgent(first, startOptions('approved-join-restarted'));
    const internals = restarted as unknown as Record<string, any>;
    internals.refreshMetaFromCurator = async () => false;
    internals.resolveRfc64CatalogReceiverAuthorityV1 = () => ({ legacySyncAllowed: true });
    expect(await restarted.discovery.findAgents().then((found) => (
      found.filter(({ agentAddress }) => agentAddress?.toLowerCase() === OWNER)
    ))).toEqual([]);
    expect(await plan(restarted, OWNER_PEER, [GRAPH])).toEqual([GRAPH]);
    expect(await plan(restarted, CORE_PEER, [GRAPH])).toEqual([]);
  });
});
