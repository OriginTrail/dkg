// SPDX-License-Identifier: Apache-2.0

import { DKG_ONTOLOGY as D } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { beginMemberListWatch, forgetMemberList, memberListFacts, watchMemberLists } from '../src/internal/member-list-watch.js';
import { endReplaySchedule, noteReplayAnswer } from '../src/internal/refused-replay-peers.js';
import { Rfc64PeerRefusedReplayErrorV1 } from '../src/rfc64/public-catalog-transport-v1.js';
import { CURATOR_PEER, GRAPH, OWNER, startPrivateMember } from './_helpers/private-member-agent.js';
import { RFC64_ROLLOUT_DEPLOYMENT, createRfc64RolloutAgentHarness } from './_helpers/rfc64-rollout-agent-harness.js';

/** The next periodic pass is five minutes away: whatever happens within seconds here is due to the change itself. */

const LATE = `0x${'5c'.repeat(20)}`;
const LATER = `0x${'5d'.repeat(20)}`;
const h = createRfc64RolloutAgentHarness();
afterEach(async () => { vi.restoreAllMocks(); await h.cleanup(); });

async function settledMember() {
  const node = await startPrivateMember(h);
  const { agent } = node;
  await node.follow();
  const service = Reflect.get(agent, 'rfc64PublicCatalogServiceV1');
  const refreshes = vi.spyOn(agent, 'scheduleRfc64CatalogResponsibilityReconciliationV1');
  // The owner's node answers a fetch of the metadata with `served`.
  let served = node.definition();
  vi.spyOn(Reflect.get(agent, 'node').libp2p, 'getConnections')
    .mockReturnValue([{ remotePeer: { toString: () => CURATOR_PEER }, close: async () => undefined }]);
  vi.spyOn(agent, 'fetchSyncPages' as never).mockImplementation((async () => (
    { quads: served, checkpointKey: 'owner', resumedFromOffset: 0, completed: true }
  )) as never);
  const quiet = async () => {
    refreshes.mockClear();
    await new Promise((resolve) => { setTimeout(resolve, 1_500); });
    return refreshes.mock.calls.length;
  };
  const fetchOwnersList = async (others: string[], version: number) => {
    served = node.definition(others, version);
    expect(await agent.refreshMetaFromCurator(GRAPH, { force: true, trustedCuratorPeerId: CURATOR_PEER })).toBe(true);
  };
  await fetchOwnersList([], 1);
  await vi.waitFor(async () => expect(await quiet()).toBe(0), 20_000);
  return {
    ...node, refreshes, quiet, fetchOwnersList,
    members: () => service.acceptedPolicySnapshot(RFC64_ROLLOUT_DEPLOYMENT.networkId, GRAPH)
      .roster.members.map(({ agentAddress }: { agentAddress: string }) => agentAddress),
  };
}

const soon = { timeout: 3_000, interval: 20 };

describe('a changed member list of a private graph that is not registered', () => {
  it('takes effect at once when the owner\'s list was fetched, and the same list again changes nothing', async () => {
    const node = await settledMember();
    await node.fetchOwnersList([LATE], 2);
    await vi.waitFor(() => expect(node.members()).toContain(LATE), soon);
    await node.fetchOwnersList([], 3);
    await vi.waitFor(() => expect(node.members()).not.toContain(LATE), soon);
    expect(node.members()).toContain(node.member);

    await vi.waitFor(async () => expect(await node.quiet()).toBe(0), 20_000);
    node.refreshes.mockClear();
    for (let time = 0; time < 5; time += 1) await node.fetchOwnersList([], 3);
    await new Promise((resolve) => { setTimeout(resolve, 1_500); });
    expect(node.refreshes).not.toHaveBeenCalled();
  });

  it('asks a member that still refuses once at once, and starts no new schedule', async () => {
    const node = await settledMember();
    const { agent } = node;
    const service = Reflect.get(agent, 'rfc64PublicCatalogServiceV1');
    const digest = () => service.acceptedPolicySnapshot(RFC64_ROLLOUT_DEPLOYMENT.networkId, GRAPH).policyDigest;
    const refusal = new Rfc64PeerRefusedReplayErrorV1('catalog-transport-policy-denied', 'refused');
    const requests = vi.spyOn(service, 'requestCatalogHeadReplay').mockRejectedValue(refusal);
    vi.spyOn(Reflect.get(agent, 'node').libp2p, 'getPeers').mockReturnValue(['refusing-member']);
    const before = digest();
    // A whole schedule has waited for that member; the round of this pass ends what still ran.
    noteReplayAnswer(agent, GRAPH, 'refusing-member', true, refusal);
    endReplaySchedule(agent, GRAPH, before);
    agent.scheduleRfc64CatalogResponsibilityReconciliationV1(GRAPH);
    await vi.waitFor(() => expect(requests).toHaveBeenCalled(), soon);
    // A schedule that still waits for its next round keeps the node's background work from being idle.
    const idle = () => Promise.race([
      agent.whenRfc64CatalogResponsibilitiesIdleV1().then(() => true),
      new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 3_000); }),
    ]);
    expect(await idle()).toBe(true);
    requests.mockClear();

    await node.fetchOwnersList([LATE], 2);
    await vi.waitFor(() => expect(node.members()).toContain(LATE), soon);
    await vi.waitFor(() => expect(requests).toHaveBeenCalled(), soon);
    expect(await idle()).toBe(true);
    expect(digest()).toBe(before);
    expect(requests).toHaveBeenCalledTimes(1);
  });

  it('takes effect at once when a message from the owner brings it', async () => {
    const node = await settledMember();
    const receive = (rows: [string, string][]) => Reflect.get(node.agent, 'insertSyncedQuadsAndInvalidateListCache')
      .call(node.agent, node.rootFacts(rows), { fromPeerId: CURATOR_PEER });
    await receive([[D.DKG_ALLOWED_AGENT, `"${LATE}"`]]);
    await vi.waitFor(() => expect(node.members()).toContain(LATE), soon);
    await receive([[D.DKG_REVOKED_AGENT, `"${LATE}"`]]);
    await vi.waitFor(() => expect(node.members()).not.toContain(LATE), soon);
  });

  it('takes effect at once when this node\'s own approval ends', async () => {
    const node = await settledMember();
    const active = () => node.agent.resolveRfc64CatalogServingAuthorityV1(GRAPH).active;
    expect(active()).toBe(true);
    await node.agent.writeRequesterJoinRequestState(GRAPH, node.member, { ...node.join, status: 'rejected' });
    await vi.waitFor(() => expect(active()).toBe(false), soon);
  });
});

/**
 * The member's node after the graph was registered on chain, once it has accepted the member list and nothing is
 * looked at any more. `chain.members` is the list the contract answers with, `chain.final` the one in the node's index.
 */
async function settledRegisteredMember(others: string[] = []) {
  const chain = { members: [] as string[], final: [] as string[], revision: 'one', reads: 0 };
  const snapshot = () => ({
    chainId: '20430', governanceContract: `0x${'33'.repeat(20)}`, contextGraphId: '9', owner: OWNER, active: true,
    accessPolicy: 1, publishPolicy: 0, publishAuthority: OWNER, publishAuthorityAccountId: '0',
    participantAgents: chain.final, nameHash: ethers.keccak256(ethers.toUtf8Bytes(GRAPH)),
    ownershipEra: '0', policyVersion: '0', rosterVersion: '0', sourceBlockNumber: '42', sourceBlockHash: `0x${'44'.repeat(32)}`,
  });
  const forAll = <T>(answer: () => T) => async (ids: readonly string[]) => new Map(ids.map((id) => [id, answer()]));
  const node = await startPrivateMember(h, {
    getContextGraphLiveAuthority: async () => {
      chain.reads += 1;
      return { owner: OWNER, active: true, accessPolicy: 1, participantAgents: chain.members };
    },
    contextGraphAuthorityIndexRevisionReader: {
      readContextGraphAuthorityIndexRevisions: forAll(() => chain.revision),
      readContextGraphAuthorityIndexSnapshots: forAll(snapshot),
      resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: forAll(snapshot),
      whenIdle: async () => undefined,
    },
  });
  const { agent, member } = node;
  chain.members = chain.final = [OWNER, member, ...others];
  const receive = (rows: [string, string][]) => Reflect.get(agent, 'insertSyncedQuadsAndInvalidateListCache')
    .call(agent, node.rootFacts(rows), { fromPeerId: CURATOR_PEER });
  await receive(others.map((address) => [D.DKG_ALLOWED_AGENT, `"${address}"`]));
  Reflect.get(agent, 'subscribedContextGraphs').set(GRAPH, {
    subscribed: true, metaSynced: true, synced: false, syncMode: 'always-on', onChainId: '9', onChainHash: snapshot().nameHash,
  });
  agent.subscribeToContextGraph(GRAPH);
  const members = (): string[] => Reflect.get(agent, 'rfc64PublicCatalogServiceV1')
    .acceptedPolicySnapshot(RFC64_ROLLOUT_DEPLOYMENT.networkId, GRAPH)
    ?.roster?.members.map(({ agentAddress }: { agentAddress: string }) => agentAddress) ?? [];
  await vi.waitFor(() => expect(members()).toEqual(expect.arrayContaining([member, ...others])), 20_000);
  /** How often the member list was read from the chain within a second and a half. */
  const reads = async () => {
    chain.reads = 0;
    await new Promise((resolve) => { setTimeout(resolve, 1_500); });
    return chain.reads;
  };
  await vi.waitFor(async () => expect(await reads()).toBe(0), 20_000);
  return { ...node, chain, members, receive, reads };
}

describe('a changed member list of a private graph that is registered', () => {
  it('takes effect at once when the owner\'s list says so, before the chain\'s index shows a change', async () => {
    const node = await settledRegisteredMember([LATE]);
    const decisions = vi.spyOn(node.agent, 'scheduleRfc64CatalogResponsibilityReconciliationV1');
    await node.receive([[D.DKG_REVOKED_AGENT, `"${LATE}"`]]);
    await vi.waitFor(() => expect(node.members()).not.toContain(LATE), soon);
    expect(node.members()).toContain(node.member);

    // The contract knows the new member, the index doesn't yet.
    node.chain.members = [...node.chain.members, LATER];
    await node.receive([[D.DKG_ALLOWED_AGENT, `"${LATER}"`]]);
    await vi.waitFor(() => expect(node.members()).toContain(LATER), soon);
    expect(node.members()).not.toContain(LATE);
    // Whether this node follows the graph is no question then.
    expect(decisions).not.toHaveBeenCalled();
  });

  it('takes effect with the next look at the index, also when it is this node\'s own agent that left', async () => {
    const node = await settledRegisteredMember([LATE]);
    const followed = () => node.agent.readRfc64CatalogResponsibilityV1(GRAPH).responsible;
    expect(followed()).toBe(true);
    node.chain.members = node.chain.final = [OWNER, LATE];
    node.chain.revision = 'two';
    Reflect.get(node.agent, 'rfc64PublicCatalogOwnerV1').requestAuthorityRefresh();
    await vi.waitFor(() => expect(node.members()).not.toContain(node.member), soon);
    await vi.waitFor(() => expect(followed()).toBe(false), soon);
  });

  it('is not read again when the same list arrives, nor when the node stores that it is a member', async () => {
    const node = await settledRegisteredMember([LATE]);
    const same = node.receive([[D.DKG_ALLOWED_AGENT, `"${LATE}"`]]);
    for (let time = 0; time < 5; time += 1) Reflect.get(node.agent, 'persistLocalNodeMembership').call(node.agent, GRAPH);
    await same;
    expect(await node.reads()).toBe(0);
    // A member that the chain's index does show is noticed at that moment, as before.
    node.chain.members = node.chain.final = [...node.chain.members, LATER];
    node.chain.revision = 'two';
    Reflect.get(node.agent, 'persistLocalNodeMembership').call(node.agent, GRAPH);
    await vi.waitFor(() => expect(node.members()).toContain(LATER), soon);
  });
});

describe('a graph whose facts are written all the time', () => {
  it('is read with a pause between two readings', async () => {
    const { agent } = await settledMember();
    const read = agent.getCgMeta.bind(agent);
    const projection = Reflect.get(agent, 'contextGraphMetaProjection');
    let written = true;
    const reads = vi.spyOn(agent, 'getCgMeta').mockImplementation(async (id, options) => {
      if (written) projection.markDirty(GRAPH);
      return read(id, options);
    });
    projection.markDirty(GRAPH);
    await new Promise((resolve) => { setTimeout(resolve, 600); });
    written = false;
    expect(reads.mock.calls.length).toBeGreaterThan(1);
    expect(reads.mock.calls.length).toBeLessThan(15);
  });
});

describe('the watch of the stored member lists', () => {
  function watch() {
    const agent = {};
    const node = { watched: true, facts: 'one' as string | null, refreshes: 0, reads: 0, whileReading: () => undefined as void };
    let work = Promise.resolve();
    const written = watchMemberLists(agent, {
      watches: () => node.watched,
      schedule: (_key, run) => { work = work.then(() => run(new AbortController().signal)); },
      readFacts: async () => {
        node.reads += 1;
        node.whileReading();
        if (node.facts === null) throw new Error('the store is busy');
        return node.facts;
      },
      refresh: () => { node.refreshes += 1; },
    });
    return { agent, node, written, write: async () => { written(GRAPH); await work; return node.refreshes; } };
  }

  it('refreshes once per change, and also when the facts cannot be read', async () => {
    const { agent, node, write } = watch();
    expect([await write(), await write()]).toEqual([1, 1]);
    node.facts = 'two';
    expect([await write(), await write()]).toEqual([2, 2]);
    node.facts = null;
    expect(await write()).toBe(3);
    node.facts = 'two';
    expect([await write(), await write()]).toEqual([4, 4]);
    forgetMemberList(agent, GRAPH);
    expect(await write()).toBe(5);
  });

  it('compares the first write with what was stored when the node began to follow the graph', async () => {
    const { agent, node, write } = watch();
    beginMemberListWatch(agent, GRAPH);
    await vi.waitFor(() => expect(node.reads).toBe(1));
    expect(await write()).toBe(0);
    beginMemberListWatch(agent, GRAPH);
    node.facts = 'two';
    expect(await write()).toBe(1);
    expect(node.reads).toBe(3);
  });

  it('refreshes when the first write arrives during that first reading', async () => {
    const { agent, node, written } = watch();
    node.whileReading = () => { node.whileReading = () => undefined; written(GRAPH); };
    beginMemberListWatch(agent, GRAPH);
    await vi.waitFor(() => expect(node.refreshes).toBe(1));
  });

  it('reads nothing for a graph whose authority does not rest on stored facts', async () => {
    const { node, write } = watch();
    node.watched = false;
    expect(await write()).toBe(0);
    expect(node.reads).toBe(0);
  });

  it('compares members, delegations and access, in any order', () => {
    const meta = (overrides: object = {}) => ({
      accessPolicy: 'private', creators: [], curators: [], allowedAgents: ['a', 'b'], participantAgents: [], participantIdentityIds: [],
      revokedAgents: [], allowedPeers: [],
      delegations: [{ uri: 'd', agents: ['a'], allowedPeers: ['p', 'q'], allowedKeys: [], expiresAtValues: [], signed: [] }],
      ...overrides,
    }) as never;
    const base = memberListFacts(meta(), '1', { status: 'approved' });
    expect(memberListFacts(meta({
      allowedAgents: ['b', 'a'],
      delegations: [{ uri: 'd', agents: ['a'], allowedPeers: ['q', 'p'], allowedKeys: [], expiresAtValues: [], signed: [] }],
    }), '1', { status: 'approved' })).toBe(base);
    const changed = [
      memberListFacts(meta({ allowedAgents: ['a'] }), '1', { status: 'approved' }),
      memberListFacts(meta({ revokedAgents: ['b'] }), '1', { status: 'approved' }),
      memberListFacts(meta({ delegations: [] }), '1', { status: 'approved' }),
      memberListFacts(meta({ accessPolicy: 'public' }), '1', { status: 'approved' }),
      memberListFacts(meta(), '2', { status: 'approved' }),
      memberListFacts(meta(), '1', { status: 'rejected' }),
      memberListFacts(meta(), '1', undefined),
    ];
    expect(new Set([base, ...changed]).size).toBe(changed.length + 1);
  });
});
