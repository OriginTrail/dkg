// SPDX-License-Identifier: Apache-2.0

import { CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE, DKG_ONTOLOGY as D } from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  asksAboutList, duringAuthorityLook, isAuthorityLookRunning, lookAgainWhileListsDiffer, startLooksAfresh,
} from '../src/internal/authority-looks.js';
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

/** The pauses that a look sets from here on when its two lists differ. Each of them is over after a moment. */
function shortPauses(): number[] {
  const pauses: number[] = [];
  const wait = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number, ...rest: []) => {
    if (!new Error().stack!.includes(lookAgainWhileListsDiffer.name)) return wait(run, ms, ...rest);
    pauses.push(ms!);
    return wait(run, 300);
  }) as typeof setTimeout);
  return pauses;
}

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
 * The member's node after the graph was registered on chain. `chain.members` is the list the contract answers with,
 * `chain.final` the one in the node's index. `chain.read` is called before each answer of the contract.
 */
async function registeredMember(others: string[] = [], named = true) {
  const chain = {
    members: [] as string[], final: [] as string[], revision: 'one' as string | null, reads: 0, read: () => undefined as void,
    /** A later registration of the same name. */
    second: undefined as { id: string; members: string[] } | undefined,
  };
  const membersOf = (id: string, first: string[]) => (id === chain.second?.id ? chain.second.members : first);
  const snapshot = (id = '9') => ({
    chainId: '20430', governanceContract: `0x${'33'.repeat(20)}`, contextGraphId: id, owner: OWNER, active: true,
    accessPolicy: 1, publishPolicy: 0, publishAuthority: OWNER, publishAuthorityAccountId: '0',
    participantAgents: membersOf(id, chain.final), nameHash: ethers.keccak256(ethers.toUtf8Bytes(GRAPH)),
    ownershipEra: '0', policyVersion: '0', rosterVersion: '0', sourceBlockNumber: '42', sourceBlockHash: `0x${'44'.repeat(32)}`,
  });
  const forAll = <T>(answer: (id: string) => T) => async (ids: readonly string[]) => new Map(ids.map((id) => [id, answer(id)]));
  const node = await startPrivateMember(h, {
    getContextGraphLiveAuthority: async (id: bigint) => {
      chain.reads += 1;
      chain.read();
      return { owner: OWNER, active: true, accessPolicy: 1, participantAgents: membersOf(String(id), chain.members) };
    },
    contextGraphAuthorityIndexRevisionReader: {
      readContextGraphAuthorityIndexRevisions: async (ids: readonly string[]) => (
        chain.revision === null ? new Map() : forAll(() => chain.revision)(ids)),
      readContextGraphAuthorityIndexSnapshots: forAll(snapshot),
      resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: forAll(() => snapshot(chain.second?.id)),
      whenIdle: async () => undefined,
    },
  });
  const { agent, member } = node;
  chain.members = chain.final = [OWNER, member, ...others];
  const receivePage = (quads: Quad[]) => Reflect.get(agent, 'insertSyncedQuadsAndInvalidateListCache')
    .call(agent, quads, { fromPeerId: CURATOR_PEER });
  const receive = (rows: [string, string][]) => receivePage(node.rootFacts(rows));
  // Which registration is the graph's own says the owner's metadata.
  const registration = [[CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE, '"9"'], [D.DKG_REGISTRATION_STATUS, '"registered"']] as [string, string][];
  await receive([...(named ? registration : []), ...others.map((address): [string, string] => [D.DKG_ALLOWED_AGENT, `"${address}"`])]);
  const follow = () => {
    Reflect.get(agent, 'subscribedContextGraphs').set(GRAPH, {
      subscribed: true, metaSynced: true, synced: false, syncMode: 'always-on', onChainId: '9', onChainHash: snapshot().nameHash,
    });
    agent.subscribeToContextGraph(GRAPH);
  };
  const members = (): string[] => Reflect.get(agent, 'rfc64PublicCatalogServiceV1')
    .acceptedPolicySnapshot(RFC64_ROLLOUT_DEPLOYMENT.networkId, GRAPH)
    ?.roster?.members.map(({ agentAddress }: { agentAddress: string }) => agentAddress) ?? [];
  /** How often the member list was read from the chain within a second and a half. */
  const reads = async () => {
    chain.reads = 0;
    await new Promise((resolve) => { setTimeout(resolve, 1_500); });
    return chain.reads;
  };
  const nextPass = () => Reflect.get(agent, 'rfc64PublicCatalogOwnerV1').requestAuthorityRefresh();
  const followed = () => agent.readRfc64CatalogResponsibilityV1(GRAPH).responsible;
  /** This agent is registered on the node, too. Its keys are elsewhere. */
  const registerHere = (address: string) => {
    const agents = Reflect.get(agent, 'localAgents') as Map<string, object>;
    agents.set(address, { ...[...agents.values()][0], agentAddress: address, mode: 'self-sovereign' });
  };
  /** The keys of all these agents are here, and no approval of a request to join is stored. */
  const allKeysHere = () => {
    for (const record of (Reflect.get(agent, 'localAgents') as Map<string, { mode: string }>).values()) record.mode = 'custodial';
    Reflect.get(agent, 'localApprovedAgentByCG').delete(GRAPH);
  };
  return { ...node, chain, registration, members, receivePage, receive, reads, follow, nextPass, followed, registerHere, allKeysHere };
}

/** The same once it has accepted the member list and nothing is looked at any more. */
async function settledRegisteredMember(others: string[] = [], named = true) {
  const node = await registeredMember(others, named);
  node.follow();
  await vi.waitFor(() => expect(node.members()).toEqual(expect.arrayContaining([node.member, ...others])), 20_000);
  await vi.waitFor(async () => expect(await node.reads()).toBe(0), 20_000);
  return node;
}

describe('a changed member list of a private graph that is registered', () => {
  it('takes effect at once when the owner\'s new list arrives', async () => {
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

  it('takes effect at once when the owner\'s metadata names the registration', async () => {
    const node = await settledRegisteredMember([], false);
    // The registration has a member that the owner's list doesn't have yet.
    node.chain.members = node.chain.final = [OWNER, node.member, LATER];
    node.chain.revision = 'two';
    node.nextPass();
    await node.reads();
    expect(node.members()).not.toContain(LATER);

    await node.receive(node.registration);
    await vi.waitFor(() => expect(node.members()).toContain(LATER), soon);
  });

  it.each(['the chain', 'the owner'] as const)('takes effect at once when the graph has a later registration, which %s tells first', async (first) => {
    const node = await settledRegisteredMember([LATE]);
    const { agent } = node;
    const say = (...what: unknown[]) => console.log('DEBUG ' + first + ' ' + what.map((one) => (typeof one === 'string' ? one : JSON.stringify(one, (_k, v) => (typeof v === 'bigint' ? String(v) : v)))).join(' ').slice(0, 700));
    for (const level of ['warn', 'error', 'info'] as const) {
      const log = Reflect.get(node.agent, 'log'); const tell = log[level].bind(log);
      log[level] = (...line: unknown[]) => { say(level, ...line.slice(1)); return tell(...line); };
    }
    const state = async (when: string) => say(when, (await node.agent.getCgMeta(GRAPH)).ownRegistration.onChainId, Reflect.get(node.agent, 'subscribedContextGraphs').get(GRAPH), node.members(), node.followed(), node.chain.reads);
    // The later registration is on chain: another list, with one member more and one less.
    node.chain.second = { id: '10', members: [OWNER, node.member, LATER] };
    const row = () => Reflect.get(agent, 'subscribedContextGraphs').get(GRAPH);
    Reflect.get(agent, 'onChainContextGraphFacts').set('10', {
      onChainId: '10', nameHash: row().onChainHash, owner: OWNER, accessPolicy: 1, publishPolicy: 0,
      publishAuthority: OWNER, createdAt: null, active: true, observedAtBlock: 42,
    });
    if (first === 'the chain') {
      // The owner's metadata still names the first one.
      agent.bindSubscriptionOnChainId(GRAPH, row(), '10');
      await vi.waitFor(async () => expect(await node.reads()).toBe(0), 20_000);
      expect(node.members()).not.toContain(LATER);
    }
    await node.receive([[CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE, '"10"'], [D.DKG_REGISTRATION_STATUS, '"registered"']]);
    // What every catch-up does at its end.
    await agent.refreshMetaSyncedFlags([GRAPH]);
    await state('refreshed');
    await new Promise((resolve) => { setTimeout(resolve, 1_500); });
    await state('later');
    await vi.waitFor(() => expect(node.members()).toContain(LATER), soon);
    expect(node.members()).not.toContain(LATE);
    expect(row().onChainId).toBe('10');
  });

  it('takes effect with the next look at the index, also when it is this node\'s own agent that left', async () => {
    const node = await settledRegisteredMember([LATE]);
    expect(node.followed()).toBe(true);
    node.chain.members = node.chain.final = [OWNER, LATE];
    node.chain.revision = 'two';
    node.nextPass();
    await vi.waitFor(() => expect(node.members()).not.toContain(node.member), soon);
    await vi.waitFor(() => expect(node.followed()).toBe(false), soon);
  });

  it('ends when this node\'s own agent has left, although another one that is only registered here stays', async () => {
    const node = await settledRegisteredMember([LATE]);
    node.registerHere(LATE);
    node.chain.members = node.chain.final = [OWNER, LATE];
    node.chain.revision = 'two';
    node.nextPass();
    await vi.waitFor(() => expect(node.followed()).toBe(false), soon);
  });

  it('does not end when a second agent of this node joins the list', async () => {
    const node = await settledRegisteredMember([]);
    node.registerHere(LATE);
    node.allKeysHere();
    const decisions = vi.spyOn(node.agent, 'scheduleRfc64CatalogResponsibilityReconciliationV1');
    node.chain.members = node.chain.final = [OWNER, node.member, LATE];
    node.chain.revision = 'two';
    node.nextPass();
    await vi.waitFor(() => expect(node.members()).toContain(LATE), soon);
    await node.reads();
    // Which of the two stands for the node isn't clear now, but both are members.
    expect(await node.agent.resolveRfc64CatalogLocalAgentAddressV1(GRAPH)).toBeNull();
    expect(decisions).not.toHaveBeenCalled();
    expect(node.followed()).toBe(true);
  });

  it.each([['after ten minutes', false], ['about the next new list', true]])(
    'decides only once about following when the contract still names the agent that has left, and again %s', async (_when, newList) => {
      const node = await settledRegisteredMember([LATE]);
      node.allKeysHere();
      // Without revisions every pass looks at the graph.
      node.chain.revision = null;
      const decisions = vi.spyOn(node.agent, 'scheduleRfc64CatalogResponsibilityReconciliationV1');
      await node.receive([[D.DKG_REVOKED_AGENT, `"${node.member}"`]]);
      await vi.waitFor(() => expect(node.members()).not.toContain(node.member), soon);
      await node.reads();
      // Now the contract's answer has moved on, too. The accepted list stays as it is.
      node.chain.members = node.chain.final = [OWNER, LATE];
      node.nextPass();
      await node.reads();
      expect(node.followed()).toBe(true);
      expect(decisions).toHaveBeenCalledTimes(1);
      const now = performance.now.bind(performance);
      if (newList) node.chain.members = node.chain.final = [OWNER];
      else vi.spyOn(performance, 'now').mockImplementation(() => now() + 10 * 60_000);
      node.nextPass();
      await vi.waitFor(() => expect(node.followed()).toBe(false), soon);
    },
  );

  it('decides about following again when the very first look finds that its own agent has left', async () => {
    const node = await registeredMember([LATE]);
    node.registerHere(LATE);
    const commit = Reflect.get(node.agent, 'commitRfc64CatalogResponsibilityV1');
    const decided = vi.spyOn(node.agent as any, 'commitRfc64CatalogResponsibilityV1').mockImplementation((...args: unknown[]) => {
      // It leaves between the decision to follow the graph and the first look.
      if (args[1] === 'private-membership') {
        node.chain.members = node.chain.final = [OWNER, LATE];
        node.chain.revision += ' and one more';
      }
      return commit.apply(node.agent, args);
    });
    node.follow();
    await vi.waitFor(() => expect(decided).toHaveBeenCalledWith(GRAPH, 'private-membership'), 20_000);
    await vi.waitFor(() => expect(node.followed()).toBe(false), soon);
    // It is taken back, and leaves in the same moment once more.
    decided.mockClear();
    node.chain.members = node.chain.final = [OWNER, node.member, LATE];
    node.follow();
    await vi.waitFor(() => expect(decided).toHaveBeenCalledWith(GRAPH, 'private-membership'), 20_000);
    await vi.waitFor(() => expect(node.followed()).toBe(false), soon);
  });

  it('takes effect at once when the owner takes a member back', async () => {
    const node = await settledRegisteredMember([LATE]);
    const at = Date.now() - 60_000;
    const time = (name: string, atMs: number): [string, string] => [`https://dkg.network/ontology#${name}`, `"${LATE} ${atMs}"`];
    await node.receive([[D.DKG_REVOKED_AGENT, `"${LATE}"`], time('revokedAgentAt', at)]);
    await vi.waitFor(() => expect(node.members()).not.toContain(LATE), soon);
    // The store takes a while to end the removal, and the owner's list is already compared by then.
    const { store } = node.agent;
    const update = store.update!.bind(store);
    vi.spyOn(store, 'update').mockImplementation(async (...args) => {
      await new Promise((resolve) => { setTimeout(resolve, 500); });
      return update(...args);
    });
    await node.receivePage([...node.definition([LATE], 2), ...node.rootFacts([time('readmittedAgentAt', at + 1)])]);
    await vi.waitFor(() => expect(node.members()).toContain(LATE), soon);
  });

  it.each([['did not follow the graph', false], ['had no subscription to the graph', true]])(
    'takes effect when it was stored while this node %s for a moment', async (_what, unsubscribed) => {
      const node = await settledRegisteredMember([LATE]);
      const decide = Reflect.get(node.agent, 'commitRfc64CatalogResponsibilityV1').bind(node.agent, GRAPH);
      const subscriptions = Reflect.get(node.agent, 'subscribedContextGraphs') as Map<string, object>;
      const subscription = subscriptions.get(GRAPH)!;
      if (unsubscribed) subscriptions.delete(GRAPH);
      decide(null);
      await node.receive([[D.DKG_REVOKED_AGENT, `"${LATE}"`]]);
      subscriptions.set(GRAPH, subscription);
      decide('private-membership');
      await vi.waitFor(() => expect(node.members()).not.toContain(LATE), soon);
    },
  );

  it('is read again with the next pass when a look that somebody else had asked for came to nothing', async () => {
    const node = await settledRegisteredMember([LATE]);
    const active = () => node.agent.resolveRfc64CatalogServingAuthorityV1(GRAPH).active;
    expect(active()).toBe(true);
    const unsettled = () => node.agent.isRfc64CatalogAuthorityUnsettledV1(GRAPH);
    const whileReading: boolean[] = [];
    node.chain.read = () => { whileReading.push(unsettled()); throw new Error('the chain did not answer'); };
    await expect(node.agent.reconcileRfc64CatalogAccessAuthorityV1(GRAPH)).rejects.toThrow();
    expect([active(), unsettled(), ...whileReading]).toEqual([false, true, false]);
    node.chain.read = () => undefined;
    node.nextPass();
    await vi.waitFor(() => expect(active()).toBe(true), soon);
    expect(unsettled()).toBe(false);
  });

  it('is read again while the index and the contract name different members', async () => {
    const node = await settledRegisteredMember([LATE]);
    const { chain, member } = node;
    const pauses = shortPauses();
    // One member goes and another one comes, first in the index, and in the contract's answers with the third look.
    chain.final = [OWNER, member, LATER];
    chain.revision = 'two';
    let looks = 0;
    chain.read = () => {
      // Asking the other members for their lists reads it as well.
      if (!isAuthorityLookRunning(node.agent, GRAPH)) return;
      looks += 1;
      if (looks === 2) chain.members = [OWNER, member];
      if (looks === 3) chain.members = chain.final;
    };
    node.nextPass();
    await vi.waitFor(() => expect(looks).toBe(3), soon);
    await node.reads();
    expect(looks).toBe(3);

    // What the owner's list has said already is no difference.
    chain.members = [OWNER, member];
    await node.receive([[D.DKG_REVOKED_AGENT, `"${LATER}"`]]);
    await node.reads();
    expect(looks).toBe(4);
    expect(pauses).toEqual([15_000, 30_000]);
  });

  it('is not read again while the owner\'s metadata leaves out a member that the index and the contract both name', async () => {
    const node = await settledRegisteredMember([], false);
    const pauses = shortPauses();
    node.chain.members = node.chain.final = [OWNER, node.member, LATER];
    node.chain.revision = 'two';
    node.nextPass();
    await vi.waitFor(() => expect(node.chain.reads).toBeGreaterThan(0), soon);
    await vi.waitFor(async () => expect(await node.reads()).toBe(0), 20_000);
    expect(pauses).toEqual([]);
    expect(node.members()).not.toContain(LATER);
  });

  it('is read again at once when they still differ and the node follows the graph again', async () => {
    const node = await settledRegisteredMember([LATE]);
    const pauses = shortPauses();
    node.chain.final = [...node.chain.members, LATER];
    node.chain.revision = 'two';
    node.nextPass();
    await vi.waitFor(() => expect(pauses).toEqual([15_000, 30_000]), soon);
    const decide = Reflect.get(node.agent, 'commitRfc64CatalogResponsibilityV1').bind(node.agent, GRAPH);
    // A decision that changes nothing does not start the pauses afresh.
    decide('private-membership');
    await vi.waitFor(() => expect(pauses).toEqual([15_000, 30_000, 60_000]), soon);
    decide(null);
    decide('private-membership');
    await vi.waitFor(() => expect(pauses.slice(3)).toContain(15_000), soon);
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

describe('the looks at a graph', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('ask about following once for each new list, and about the same one again after ten minutes', () => {
    vi.useFakeTimers();
    const agent = {};
    const ask = (changed: boolean, afterSeconds = 0) => {
      vi.advanceTimersByTime(afterSeconds * 1_000);
      return asksAboutList(agent, GRAPH, changed);
    };
    expect([ask(false), ask(false), ask(true), ask(false, 599), ask(false, 1), ask(false, 599), ask(true), ask(false, 1)])
      .toEqual([true, false, true, false, true, false, true, false]);
    expect(asksAboutList(agent, 'another', false)).toBe(true);
    // The node follows the graph again.
    startLooksAfresh(agent, GRAPH);
    expect([ask(false), ask(false)]).toEqual([true, false]);
  });

  it('are running until the last one has ended', async () => {
    const agent = {};
    const ends: (() => void)[] = [];
    const looks = [1, 2].map(() => duringAuthorityLook(agent, GRAPH, () => new Promise<void>((resolve) => { ends.push(resolve); })));
    const running = () => isAuthorityLookRunning(agent, GRAPH);
    expect([running(), isAuthorityLookRunning(agent, 'another')]).toEqual([true, false]);
    ends[0]!();
    await looks[0];
    expect(running()).toBe(true);
    ends[1]!();
    await looks[1];
    expect(running()).toBe(false);
    await expect(duringAuthorityLook(agent, GRAPH, async () => { throw new Error('no answer'); })).rejects.toThrow('no answer');
    expect(running()).toBe(false);
  });
});

describe('a look whose two member lists differ', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('is repeated after growing pauses until they are the same', () => {
    vi.useFakeTimers();
    const agent = {};
    let looks = 0;
    const look = (differ: boolean) => lookAgainWhileListsDiffer(agent, GRAPH, differ, () => { looks += 1; });
    /** The looks that came a second before the pause is over, and at its end. */
    const during = (seconds: number) => {
      vi.advanceTimersByTime(seconds * 1_000 - 1_000);
      const before = looks;
      vi.advanceTimersByTime(1_000);
      return [before, looks];
    };
    look(false);
    expect(during(3_600)).toEqual([0, 0]);
    look(true);
    vi.advanceTimersByTime(5_000);
    // One that somebody else asked for meanwhile puts nothing off.
    look(true);
    expect(during(10)).toEqual([0, 1]);
    expect(during(3_600)).toEqual([1, 1]);
    for (const [repeat, seconds] of [30, 60, 120, 240, 300, 300].entries()) {
      look(true);
      expect(during(seconds), `${seconds} s`).toEqual([repeat + 1, repeat + 2]);
    }
    look(true);
    look(false);
    expect(during(3_600)).toEqual([7, 7]);
    look(true);
    expect(during(15)).toEqual([7, 8]);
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
    beginMemberListWatch(agent, GRAPH, true, false);
    await vi.waitFor(() => expect(node.reads).toBe(1));
    expect(await write()).toBe(0);
    beginMemberListWatch(agent, GRAPH, false, true);
    node.facts = 'two';
    expect(await write()).toBe(1);
    expect(node.reads).toBe(3);
  });

  it('compares once more when the node follows the graph again', async () => {
    const { agent, node, write } = watch();
    beginMemberListWatch(agent, GRAPH, true, false);
    await vi.waitFor(() => expect(node.reads).toBe(1));
    beginMemberListWatch(agent, GRAPH, true, true);
    await vi.waitFor(() => expect(node.reads).toBe(2));
    node.watched = false;
    node.facts = 'two';
    expect(await write()).toBe(0);
    node.watched = true;
    beginMemberListWatch(agent, GRAPH, true, true);
    await vi.waitFor(() => expect(node.refreshes).toBe(1));
    // Nothing is known any more, but the authority that was accepted then still counts.
    forgetMemberList(agent, GRAPH);
    beginMemberListWatch(agent, GRAPH, true, true);
    await vi.waitFor(() => expect(node.refreshes).toBe(2));
    // Without an accepted authority the graph is looked at anyway.
    forgetMemberList(agent, GRAPH);
    beginMemberListWatch(agent, GRAPH, true, false);
    await vi.waitFor(() => expect(node.reads).toBe(5));
    expect(await write()).toBe(2);
  });

  it('refreshes when the first write arrives during that first reading', async () => {
    const { agent, node, written } = watch();
    node.whileReading = () => { node.whileReading = () => undefined; written(GRAPH); };
    beginMemberListWatch(agent, GRAPH, true, false);
    await vi.waitFor(() => expect(node.refreshes).toBe(1));
  });

  it('reads nothing for a graph whose authority does not rest on stored facts', async () => {
    const { node, write } = watch();
    node.watched = false;
    expect(await write()).toBe(0);
    expect(node.reads).toBe(0);
  });

  it('compares members, delegations, access and the registration, in any order', () => {
    const meta = (overrides: object = {}) => ({
      accessPolicy: 'private', creators: [], curators: [], allowedAgents: ['a', 'b'], participantAgents: [], participantIdentityIds: [],
      revokedAgents: [], allowedPeers: [], ownRegistration: { curators: ['c', 'd'] },
      delegations: [{ uri: 'd', agents: ['a'], allowedPeers: ['p', 'q'], allowedKeys: [], expiresAtValues: [], signed: [] }],
      ...overrides,
    }) as never;
    const base = memberListFacts(meta(), '1', { status: 'approved' });
    expect(memberListFacts(meta({
      allowedAgents: ['b', 'a'], ownRegistration: { curators: ['d', 'c'] },
      delegations: [{ uri: 'd', agents: ['a'], allowedPeers: ['q', 'p'], allowedKeys: [], expiresAtValues: [], signed: [] }],
    }), '1', { status: 'approved' })).toBe(base);
    const changed = [
      memberListFacts(meta({ allowedAgents: ['a'] }), '1', { status: 'approved' }),
      memberListFacts(meta({ revokedAgents: ['b'] }), '1', { status: 'approved' }),
      memberListFacts(meta({ delegations: [] }), '1', { status: 'approved' }),
      memberListFacts(meta({ accessPolicy: 'public' }), '1', { status: 'approved' }),
      memberListFacts(meta({ ownRegistration: { curators: ['c', 'd'], onChainId: '9' } }), '1', { status: 'approved' }),
      memberListFacts(meta({ ownRegistration: { curators: ['c', 'd'], accessPolicy: 'private' } }), '1', { status: 'approved' }),
      memberListFacts(meta({ ownRegistration: { curators: ['c'] } }), '1', { status: 'approved' }),
      memberListFacts(meta({ registrationStatus: 'registered' }), '1', { status: 'approved' }),
      memberListFacts(meta(), '2', { status: 'approved' }),
      memberListFacts(meta(), '1', { status: 'rejected' }),
      memberListFacts(meta(), '1', undefined),
    ];
    expect(new Set([base, ...changed]).size).toBe(changed.length + 1);
  });
});
