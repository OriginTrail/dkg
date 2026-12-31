import { describe, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { PROTOCOL_SWM_UPDATE, type OperationContext } from '@origintrail-official/dkg-core';
import { SwmSubstrateMethods } from '../src/dkg-agent-swm-substrate.js';
import {
  createCGMemberEnumerator,
  type CGMemberEnumeratorDeps,
} from '../src/swm/enumerate-cg-members.js';
import {
  SHARE_DELIVERY_MIN_RELAYED_BYTES,
  SHARE_DELIVERY_MIN_RELAYED_SECONDS,
  connectionCarriesShareDelivery,
} from '../src/swm/relayed-connection-allowance.js';
import {
  SHARED_MEMORY_FOLLOWER_TTL_MS,
  SharedMemoryFollowers,
  noteCatalogHeadReplayFollower,
  sharedMemoryFollowersOf,
} from '../src/swm/shared-memory-followers.js';
import { chooseFanOutTier } from '../src/swm/substrate-fanout.js';
import { registerSyncHandler } from '../src/sync/responder/sync-handler.js';
import type { SyncRequestEnvelope } from '../src/sync/auth/request-build.js';
import {
  DELIVERED,
  GRAPH,
  OWNER_WALLET,
  PEER_A,
  PEER_B,
  PEER_C,
  REFUSED,
  RETRY_LATER,
  SELF,
  SHARE_PROTOCOL,
  agentWith,
} from './_helpers/swm-share-fanout-agent.js';

// Two edge nodes that reach each other only through a relay have a connection
// with an allowance, and GossipSub does not run over it. A share into a public
// context graph went to the graph's GossipSub subscribers over a direct
// connection, so it never went to such a peer. These tests cover the pieces
// that deliver it: who follows the graph, which connection may carry the
// share, and the recipient list that results. A share that no recipient holds
// for others goes to the connected Cores (`swm-share-holder-cores.test.ts`),
// and one that reached nobody, or not the owner, is kept and sent again
// (`swm-owed-public-share-wiring.test.ts`).

/** What a Core node grants for one circuit today. */
const CORE_CIRCUIT = { bytes: 256n * 1024n * 1024n, seconds: 30 * 60 };
/** What a relay with libp2p's defaults grants. */
const SMALL_CIRCUIT = { bytes: 128n * 1024n, seconds: 2 * 60 };

describe('connectionCarriesShareDelivery', () => {
  it('accepts a direct connection, which has no allowance', () => {
    expect(connectionCarriesShareDelivery(undefined)).toBe(true);
    expect(connectionCarriesShareDelivery(null)).toBe(true);
  });

  it('accepts a relayed connection with what a Core node grants', () => {
    expect(connectionCarriesShareDelivery(CORE_CIRCUIT)).toBe(true);
  });

  it('rejects a relayed connection with a small allowance', () => {
    expect(connectionCarriesShareDelivery(SMALL_CIRCUIT)).toBe(false);
  });

  it('rejects a small allowance by its bytes when the seconds read 1,000 times too large', () => {
    // What a client reads through a relay that sends its duration in milliseconds.
    expect(connectionCarriesShareDelivery({ bytes: 128n * 1024n, seconds: 120_000 })).toBe(false);
    expect(connectionCarriesShareDelivery({ bytes: 256n * 1024n * 1024n - 620n, seconds: 1_800_000 })).toBe(true);
  });

  it('judges the bytes and the seconds each on its own', () => {
    const enoughBytes = SHARE_DELIVERY_MIN_RELAYED_BYTES;
    const enoughSeconds = SHARE_DELIVERY_MIN_RELAYED_SECONDS;
    expect(connectionCarriesShareDelivery({ bytes: enoughBytes, seconds: enoughSeconds })).toBe(true);
    expect(connectionCarriesShareDelivery({ bytes: enoughBytes - 1n, seconds: enoughSeconds })).toBe(false);
    expect(connectionCarriesShareDelivery({ bytes: enoughBytes, seconds: enoughSeconds - 1 })).toBe(false);
  });

  it('reads a limit the relay did not set as no restriction', () => {
    expect(connectionCarriesShareDelivery({ seconds: 30 * 60 })).toBe(true);
    expect(connectionCarriesShareDelivery({ bytes: 256n * 1024n * 1024n })).toBe(true);
    expect(connectionCarriesShareDelivery({})).toBe(true);
  });

  it('accepts the bytes as a number as well as a bigint', () => {
    expect(connectionCarriesShareDelivery({ bytes: 64 * 1024 * 1024, seconds: 600 })).toBe(true);
    expect(connectionCarriesShareDelivery({ bytes: 1024, seconds: 600 })).toBe(false);
  });

  it('does not rely on an allowance it cannot read', () => {
    expect(connectionCarriesShareDelivery('limited')).toBe(false);
    expect(connectionCarriesShareDelivery({ bytes: 'many', seconds: 600 })).toBe(false);
    expect(connectionCarriesShareDelivery({ bytes: Number.NaN })).toBe(false);
    expect(connectionCarriesShareDelivery({ seconds: '600' })).toBe(false);
  });
});

describe('SharedMemoryFollowers', () => {
  function withClock(options: { perGraphLimit?: number; graphLimit?: number } = {}) {
    const clock = { now: 1_000_000 };
    return { clock, followers: new SharedMemoryFollowers({ ...options, now: () => clock.now }) };
  }

  it('lists a peer after its request, once, and only for that graph', () => {
    const { followers } = withClock();
    expect(followers.followers(GRAPH)).toEqual([]);
    followers.note(GRAPH, PEER_A);
    followers.note(GRAPH, PEER_A);
    followers.note(GRAPH, PEER_B);
    expect(followers.followers(GRAPH).sort()).toEqual([PEER_A, PEER_B].sort());
    expect(followers.followers('another-graph')).toEqual([]);
  });

  it('drops a peer that has been silent for the whole TTL and keeps one that asked again', () => {
    const { clock, followers } = withClock();
    followers.note(GRAPH, PEER_A);
    followers.note(GRAPH, PEER_B);
    clock.now += SHARED_MEMORY_FOLLOWER_TTL_MS - 1;
    followers.note(GRAPH, PEER_B);
    clock.now += 2;
    expect(followers.followers(GRAPH)).toEqual([PEER_B]);
    // The silent peer is a follower again when it comes back.
    followers.note(GRAPH, PEER_A);
    expect(followers.followers(GRAPH).sort()).toEqual([PEER_A, PEER_B].sort());
  });

  it('forgets a graph whose followers have all gone silent', () => {
    const { clock, followers } = withClock();
    followers.note(GRAPH, PEER_A);
    expect(followers.graphCount).toBe(1);
    clock.now += SHARED_MEMORY_FOLLOWER_TTL_MS + 1;
    expect(followers.followers(GRAPH)).toEqual([]);
    expect(followers.graphCount).toBe(0);
  });

  it('keeps at most the limit per graph and lets the longest silent peer go', () => {
    const { clock, followers } = withClock({ perGraphLimit: 2 });
    followers.note(GRAPH, 'first');
    clock.now += 1;
    followers.note(GRAPH, 'second');
    clock.now += 1;
    followers.note(GRAPH, 'first');
    clock.now += 1;
    followers.note(GRAPH, 'third');
    expect(followers.followers(GRAPH)).toEqual(['first', 'third']);
  });

  it('keeps at most the limit of graphs and lets the longest silent graph go', () => {
    const { clock, followers } = withClock({ graphLimit: 2 });
    followers.note('graph-1', PEER_A);
    clock.now += 1;
    followers.note('graph-2', PEER_A);
    clock.now += 1;
    followers.note('graph-1', PEER_B);
    clock.now += 1;
    followers.note('graph-3', PEER_A);
    expect(followers.graphCount).toBe(2);
    expect(followers.followers('graph-2')).toEqual([]);
    expect(followers.followers('graph-1').sort()).toEqual([PEER_A, PEER_B].sort());
  });

  describe('a request to replay a graph\'s catalog heads', () => {
    const request = { contextGraphId: GRAPH, policyDigest: `0x${'ab'.repeat(32)}` };

    it('makes the peer a follower when it names the policy this node has accepted', () => {
      const { followers } = withClock();
      expect(noteCatalogHeadReplayFollower(followers, request.policyDigest, request, PEER_A)).toBe(true);
      expect(followers.followers(GRAPH)).toEqual([PEER_A]);
    });

    it('records nothing under another policy, or for a graph this node holds no policy for', () => {
      const { followers } = withClock();
      expect(noteCatalogHeadReplayFollower(followers, `0x${'cd'.repeat(32)}`, request, PEER_A)).toBe(false);
      expect(noteCatalogHeadReplayFollower(followers, undefined, request, PEER_A)).toBe(false);
      expect(followers.followers(GRAPH)).toEqual([]);
      expect(followers.graphCount).toBe(0);
    });
  });

  it('gives each agent its own followers and the same ones every time', () => {
    const agentOne = {};
    const agentTwo = {};
    sharedMemoryFollowersOf(agentOne).note(GRAPH, PEER_A);
    expect(sharedMemoryFollowersOf(agentOne).followers(GRAPH)).toEqual([PEER_A]);
    expect(sharedMemoryFollowersOf(agentTwo).followers(GRAPH)).toEqual([]);
  });
});

describe('recipients of a share into a public graph', () => {
  function makeDeps(overrides: Partial<CGMemberEnumeratorDeps>): CGMemberEnumeratorDeps {
    return {
      getContextGraphAllowedPeers: async () => null,
      getContextGraphAllowedAgentPeers: async () => null,
      isPrivateContextGraph: async () => false,
      getTopicSubscribers: () => [],
      topicForCG: (cgId) => `dkg/context-graph/${cgId}/shared-memory`,
      getSelfPeerId: () => SELF,
      ...overrides,
    };
  }

  it('keep a follower that GossipSub does not report apart from the subscribers', async () => {
    const enumerator = createCGMemberEnumerator(makeDeps({
      getTopicSubscribers: () => [PEER_A],
      getSharedMemoryFollowers: () => [PEER_B],
    }));
    const result = await enumerator.enumerate(GRAPH);
    expect(result.source).toBe('topic-subscribers');
    expect(result.members).toEqual([PEER_A]);
    expect(result.directFollowers).toEqual([PEER_B]);
  });

  it('have the followers of a public graph that has no subscriber at all', async () => {
    const enumerator = createCGMemberEnumerator(makeDeps({
      getSharedMemoryFollowers: (cgId) => (cgId === GRAPH ? [PEER_B] : []),
    }));
    const result = await enumerator.enumerate(GRAPH);
    expect(result).toEqual({ source: 'none', members: [], directFollowers: [PEER_B] });
    expect(await enumerator.enumerate('graph-without-followers')).toEqual({ source: 'none', members: [] });
  });

  it('do not list a subscriber or this node among the followers', async () => {
    const enumerator = createCGMemberEnumerator(makeDeps({
      getTopicSubscribers: () => [PEER_A, SELF],
      getSharedMemoryFollowers: () => [PEER_A, SELF, PEER_B, PEER_B],
    }));
    const result = await enumerator.enumerate(GRAPH);
    expect(result.members).toEqual([PEER_A]);
    expect(result.directFollowers).toEqual([PEER_B]);
  });

  it('have only the followers the node can reach', async () => {
    const enumerator = createCGMemberEnumerator(makeDeps({
      getTopicSubscribers: () => [PEER_C],
      getSharedMemoryFollowers: () => [PEER_A, PEER_B],
      isPeerDialable: (peerId) => {
        if (peerId === PEER_A) throw new Error('peer store lookup failed');
        return peerId === PEER_B;
      },
    }));
    const result = await enumerator.enumerate(GRAPH);
    expect(result.members).toEqual([PEER_C]);
    expect(result.source === 'topic-subscribers' ? result.substrateEligibleMembers : undefined).toEqual([]);
    expect(result.directFollowers).toEqual([PEER_B]);
  });

  it('have the connected members of a curated public graph, subscribers or not, beside its followers (#3421)', async () => {
    const asked: string[] = [];
    const enumerator = createCGMemberEnumerator(makeDeps({
      getTopicSubscribers: () => [PEER_A],
      getSharedMemoryFollowers: () => [PEER_B],
      getAllowlistedAgentPeers: async (cgId) => {
        asked.push(cgId);
        return [PEER_A, PEER_C, SELF, PEER_C];
      },
    }));
    const result = await enumerator.enumerate(GRAPH);
    expect(result.source).toBe('topic-subscribers');
    expect(result.members).toEqual([PEER_A]);
    // The member that subscribes is a direct recipient too: the narrowing of subscribers does not apply to it.
    expect(result.directFollowers).toEqual([PEER_A, PEER_C, PEER_B]);
    expect(asked).toEqual([GRAPH]);
  });

  it('have the members of a curated public graph without a subscriber, the reachable ones, and none when the lookup fails (#3421)', async () => {
    const members = createCGMemberEnumerator(makeDeps({
      getAllowlistedAgentPeers: async () => [PEER_A, PEER_C],
      isPeerDialable: (peerId) => peerId === PEER_C,
    }));
    expect(await members.enumerate(GRAPH)).toEqual({ source: 'none', members: [], directFollowers: [PEER_C] });

    const failing = createCGMemberEnumerator(makeDeps({
      getSharedMemoryFollowers: () => [PEER_B],
      getAllowlistedAgentPeers: async () => { throw new Error('agent registry unavailable'); },
    }));
    expect(await failing.enumerate(GRAPH)).toEqual({ source: 'none', members: [], directFollowers: [PEER_B] });
  });

  it('carry no followers field when none can be reached', async () => {
    const enumerator = createCGMemberEnumerator(makeDeps({
      getTopicSubscribers: () => [PEER_C],
      getSharedMemoryFollowers: () => [PEER_A],
      isPeerDialable: (peerId) => peerId === PEER_C,
    }));
    expect(await enumerator.enumerate(GRAPH)).toEqual({
      source: 'topic-subscribers',
      members: [PEER_C],
      substrateEligibleMembers: [PEER_C],
    });
  });

  // The subscriber snapshot is cached for a minute. A follower is not: the
  // peer that asked a moment ago is a recipient of the very next share.
  it('include a new follower at once, while the graph\'s resolution is still cached', async () => {
    const followers = new SharedMemoryFollowers();
    let resolutions = 0;
    const enumerator = createCGMemberEnumerator(makeDeps({
      getContextGraphAllowedPeers: async () => {
        resolutions += 1;
        return null;
      },
      getTopicSubscribers: () => [PEER_A],
      getSharedMemoryFollowers: (cgId) => followers.followers(cgId),
      now: () => 5_000,
    }));
    expect((await enumerator.enumerate(GRAPH)).directFollowers).toBeUndefined();
    followers.note(GRAPH, PEER_B);
    const next = await enumerator.enumerate(GRAPH);
    expect(next.members).toEqual([PEER_A]);
    expect(next.directFollowers).toEqual([PEER_B]);
    expect(resolutions).toBe(1);
  });

  // The cached snapshot can list a peer that has lost its gossip connection
  // since. Once it asks again, through a relay, it is a follower: judged
  // against the subscribers of this moment, not against the snapshot.
  it('treat a peer of the cached snapshot that is no longer a subscriber as a follower', async () => {
    const followers = new SharedMemoryFollowers();
    let subscribersNow = [PEER_A, PEER_C];
    const enumerator = createCGMemberEnumerator(makeDeps({
      getTopicSubscribers: () => subscribersNow,
      getSharedMemoryFollowers: (cgId) => followers.followers(cgId),
      now: () => 5_000,
    }));
    expect((await enumerator.enumerate(GRAPH)).members).toEqual([PEER_A, PEER_C]);
    subscribersNow = [PEER_C];
    followers.note(GRAPH, PEER_A);
    const next = await enumerator.enumerate(GRAPH);
    expect(next.members).toEqual([PEER_A, PEER_C]);
    expect(next.directFollowers).toEqual([PEER_A]);
    // With more subscribers than direct sends allow, the plan still sends to it.
    const plan = chooseFanOutTier({ enumeration: next, maxSubstrateMembers: 1 });
    expect(plan.useSubstrate).toBe(false);
    expect(plan.directFollowers).toEqual([PEER_A]);
  });

  it('join a resolution that is in flight and still read the followers of that moment', async () => {
    const followers = new SharedMemoryFollowers();
    let release: (peers: string[] | null) => void = () => {};
    const enumerator = createCGMemberEnumerator(makeDeps({
      getContextGraphAllowedPeers: () => new Promise((resolve) => { release = resolve; }),
      getTopicSubscribers: () => [PEER_A],
      getSharedMemoryFollowers: (cgId) => followers.followers(cgId),
    }));
    const first = enumerator.enumerate(GRAPH);
    const second = enumerator.enumerate(GRAPH);
    followers.note(GRAPH, PEER_B);
    release(null);
    expect((await first).directFollowers).toEqual([PEER_B]);
    expect((await second).directFollowers).toEqual([PEER_B]);
  });

  it('are the roster alone for a private graph and the allowlist alone for an allowlisted one', async () => {
    let asked = 0;
    const getSharedMemoryFollowers = (): string[] => {
      asked += 1;
      return [PEER_B];
    };
    const getAllowlistedAgentPeers = async (): Promise<string[]> => {
      asked += 1;
      return [PEER_C];
    };
    const allowlisted = createCGMemberEnumerator(makeDeps({
      getContextGraphAllowedPeers: async () => [PEER_A],
      getSharedMemoryFollowers,
      getAllowlistedAgentPeers,
    }));
    expect((await allowlisted.enumerate(GRAPH)).members).toEqual([PEER_A]);
    const privateGraph = createCGMemberEnumerator(makeDeps({
      isPrivateContextGraph: async () => true,
      getSharedMemoryFollowers,
      getAllowlistedAgentPeers,
    }));
    expect(await privateGraph.enumerate(GRAPH)).toEqual({ source: 'none', members: [] });
    expect(asked).toBe(0);
  });
});

describe('the fan-out plan for a public graph with followers', () => {
  it.each([
    ['few subscribers', [PEER_A], 100, true],
    ['more subscribers than the cap, where the subscribers get gossip only', [PEER_A, PEER_C], 1, false],
  ] as const)('keeps the followers with %s', (_name, members, cap, useSubstrate) => {
    const plan = chooseFanOutTier({
      enumeration: { source: 'topic-subscribers', members, directFollowers: [PEER_B] },
      maxSubstrateMembers: cap,
    });
    expect(plan.useSubstrate).toBe(useSubstrate);
    expect(plan.substrateMembers).toEqual(useSubstrate ? members : []);
    expect(plan.directFollowers).toEqual([PEER_B]);
  });

  it('keeps the followers of a graph without subscribers', () => {
    const plan = chooseFanOutTier({
      enumeration: { source: 'none', members: [], directFollowers: [PEER_B] },
      maxSubstrateMembers: 100,
    });
    expect(plan).toMatchObject({ useSubstrate: false, useGossip: true, substrateMembers: [], directFollowers: [PEER_B] });
  });

  it('has no followers field without followers, and none for an allowlisted graph', () => {
    expect(chooseFanOutTier({
      enumeration: { source: 'topic-subscribers', members: [PEER_A] },
      maxSubstrateMembers: 100,
    })).not.toHaveProperty('directFollowers');
    expect(chooseFanOutTier({
      enumeration: { source: 'topic-subscribers', members: [PEER_A], directFollowers: [] },
      maxSubstrateMembers: 100,
    })).not.toHaveProperty('directFollowers');
    expect(chooseFanOutTier({
      enumeration: { source: 'allowlist', isPrivate: false, members: [PEER_A], directFollowers: [PEER_B] },
      maxSubstrateMembers: 100,
    })).not.toHaveProperty('directFollowers');
  });
});

describe('a share into a public graph that has followers', () => {
  it('goes to the follower as well as to the subscriber', async () => {
    const { share } = await agentWith({ subscribers: [PEER_A], followers: [PEER_B] });
    expect(await share('reports')).toEqual([PEER_A, PEER_B].sort());
  });

  it('goes to the follower when there is no subscriber', async () => {
    const { share } = await agentWith({ subscribers: [], followers: [PEER_B] });
    expect(await share('reports')).toEqual([PEER_B]);
  });

  it('goes to a peer once when it is a subscriber and a follower', async () => {
    const { share } = await agentWith({ subscribers: [PEER_A], followers: [PEER_A] });
    expect(await share('reports')).toEqual([PEER_A]);
  });

  it('goes to the follower when the graph has more subscribers than direct sends allow', async () => {
    const { host, share } = await agentWith({ subscribers: [PEER_A, PEER_C], followers: [PEER_B] });
    host.swmSubstrateMaxMembers = 1;
    // The subscribers get it by gossip alone; the follower has no gossip path.
    expect(await share('reports')).toEqual([PEER_B]);
  });

  it('goes to every follower, past the number of unknown subscribers one share probes', async () => {
    const followers = ['follower-1', 'follower-2', 'follower-3', 'follower-4', 'follower-5'];
    const { share } = await agentWith({ subscribers: [], followers });
    expect(await share('reports')).toEqual(followers);
  });

  it('goes to every connected member of a curated public graph, past the probe limit and the cap (#3421)', async () => {
    const members = ['member-1', 'member-2', 'member-3', 'member-4', 'member-5'];
    const { host, share } = await agentWith({ subscribers: [PEER_A, PEER_C], followers: [], members });
    host.swmSubstrateMaxMembers = 1;
    // The subscribers get it by gossip alone; every member is sent it directly.
    expect(await share('reports')).toEqual(members);
  });

  it('still goes to a follower that refused the share before', async () => {
    const { agent, share } = await agentWith({
      subscribers: [PEER_A],
      followers: [PEER_B],
      answer: () => REFUSED,
    });
    expect(await share('reports')).toEqual([PEER_A, PEER_B].sort());
    // The refusal is remembered for the subscriber, which gossip also reaches,
    // and not for the follower, for which this send is the only path.
    expect(agent.getSwmFanoutPeerOutcomeForTests(GRAPH, PEER_A)).toBe('failed');
    expect(agent.getSwmFanoutPeerOutcomeForTests(GRAPH, PEER_B)).toBeUndefined();
    expect(await share('reports')).toEqual([PEER_B]);
  });

  // A follower that answers "not now" is sent the share again by the watchdog.
  // That retry must reach every such follower: the narrowing to three peers a
  // round is for subscribers, which gossip also reaches.
  it('is sent again to every follower that asked for a retry, not to three of them', async () => {
    const followers = ['follower-1', 'follower-2', 'follower-3', 'follower-4'];
    let retryLater = true;
    const { agent, share } = await agentWith({
      subscribers: [PEER_A],
      followers,
      answer: (peerId) => (retryLater && peerId !== PEER_A ? RETRY_LATER : DELIVERED),
    });
    expect(await share('reports')).toEqual([PEER_A, ...followers].sort());
    const tracked = agent.getSwmAckQuorumRecordSnapshotForTests('share-1') as
      | { acked: readonly string[]; directMembers?: readonly string[] }
      | undefined;
    expect(tracked?.acked).toEqual([PEER_A]);
    expect([...(tracked?.directMembers ?? [])].sort()).toEqual(followers);

    retryLater = false;
    const sent: string[] = [];
    const messenger = (agent as unknown as { messenger: { sendReliable: (peerId: string, protocolId: string) => Promise<unknown> } }).messenger;
    const sendReliable = messenger.sendReliable;
    messenger.sendReliable = async (peerId, protocolId) => {
      sent.push(peerId);
      return sendReliable(peerId, protocolId);
    };
    await agent.invokeSwmSubstrateTopUpForTests({
      shareOperationId: 'share-1',
      cgId: GRAPH,
      payload: new Uint8Array([1, 2, 3, 1]),
      missingPeers: followers,
    });
    expect([...sent].sort()).toEqual(followers);
    // None of it is remembered against a follower, whatever it answered.
    for (const peerId of followers) expect(agent.getSwmFanoutPeerOutcomeForTests(GRAPH, peerId)).toBeUndefined();
    // Every member has the share now, so the tracking of it has ended.
    expect(agent.getSwmAckQuorumRecordSnapshotForTests('share-1')).toBeUndefined();
  });

  // Nine of ten is the quorum at which a share's tracking used to end.
  it('is still sent again to the one follower that asked for a retry when nine subscribers have it', async () => {
    const subscribers = Array.from({ length: 9 }, (_unused, index) => `subscriber-${index + 1}`);
    let retryLater = true;
    const { agent, host, share } = await agentWith({
      subscribers,
      followers: [PEER_B],
      answer: (peerId) => (retryLater && peerId === PEER_B ? RETRY_LATER : DELIVERED),
    });
    // Every subscriber is sent to: none of them is narrowed away in this case.
    (host as unknown as { selectSwmFanoutPeersForActiveShare: (input: { candidatePeers: readonly string[] }) => unknown })
      .selectSwmFanoutPeersForActiveShare = (input) => ({
        selectedPeers: [...input.candidatePeers],
        knownGoodPeers: [],
        unknownProbedPeers: [],
        skippedRecentPeers: [],
        candidatePeers: [...input.candidatePeers],
      });
    expect(await share('reports')).toEqual([...subscribers, PEER_B].sort());
    const pending = agent.getSwmAckQuorumRecordSnapshotForTests('share-1');
    expect(pending?.ackPct).toBe(0.9);
    expect([...(pending?.acked ?? [])].sort()).toEqual([...subscribers].sort());

    retryLater = false;
    await agent.invokeSwmSubstrateTopUpForTests({
      shareOperationId: 'share-1',
      cgId: GRAPH,
      payload: new Uint8Array([1, 2, 3, 1]),
      missingPeers: [PEER_B],
    });
    expect(agent.getSwmAckQuorumRecordSnapshotForTests('share-1')).toBeUndefined();
  });

  it('is tracked, and sent again, when a follower is the only recipient', async () => {
    let retryLater = true;
    const { agent, share } = await agentWith({
      subscribers: [],
      followers: [PEER_B],
      answer: () => (retryLater ? RETRY_LATER : DELIVERED),
    });
    expect(await share('reports')).toEqual([PEER_B]);
    expect(agent.getSwmAckQuorumRecordSnapshotForTests('share-1')).toMatchObject({ expectedMembers: [PEER_B], acked: [] });
    retryLater = false;
    await agent.invokeSwmSubstrateTopUpForTests({
      shareOperationId: 'share-1',
      cgId: GRAPH,
      payload: new Uint8Array([1, 2, 3, 1]),
      missingPeers: [PEER_B],
    });
    expect(agent.getSwmAckQuorumRecordSnapshotForTests('share-1')).toBeUndefined();
  });

  it('is sent again to a subscriber by the old rules, beside the followers', async () => {
    const subscribers = ['subscriber-1', 'subscriber-2', 'subscriber-3', 'subscriber-4', 'subscriber-5'];
    const { agent, share } = await agentWith({ subscribers, followers: [PEER_B], answer: () => RETRY_LATER });
    await share('reports');
    const sent: string[] = [];
    (agent as unknown as { messenger: { sendReliable: (peerId: string) => Promise<unknown> } }).messenger.sendReliable = async (peerId) => {
      sent.push(peerId);
      return RETRY_LATER;
    };
    await agent.invokeSwmSubstrateTopUpForTests({
      shareOperationId: 'share-1',
      cgId: GRAPH,
      payload: new Uint8Array([1, 2, 3, 1]),
      missingPeers: [...subscribers, PEER_B],
    });
    // Three subscribers this round, as before, and the follower.
    expect(sent.filter((peerId) => peerId !== PEER_B)).toHaveLength(3);
    expect(sent).toContain(PEER_B);
  });

  describe('into the root', () => {
    it.each(['initial', 'watchdog'] as const)('does not penalize a catalog refusal during %s delivery', async stage => {
      const answer = vi.fn(() => REFUSED);
      if (stage === 'watchdog') answer.mockReturnValueOnce(RETRY_LATER);
      const { host, agent, share } = await agentWith({
        subscribers: [PEER_A], followers: [], answer,
      });
      host.rfc64LegacySwmApplyAllowedForScope = () => false;
      expect(await share(null)).toEqual([PEER_A]);
      expect(answer).toHaveBeenCalledOnce();
      if (stage === 'watchdog') {
        expect(agent.getSwmAckQuorumRecordSnapshotForTests('share-1')).toMatchObject({ carriedByCatalog: true });
        await agent.invokeSwmSubstrateTopUpForTests({
          shareOperationId: 'share-1', cgId: GRAPH, payload: new Uint8Array([1, 2, 3, 1]), missingPeers: [PEER_A],
        });
      }
      expect(answer).toHaveBeenCalledTimes(stage === 'watchdog' ? 2 : 1);
      expect(agent.getSwmAckQuorumRecordSnapshotForTests('share-1')).toBeUndefined();
      expect(agent.getOrCreateSwmAckQuorum().stats()).toMatchObject({ completed: 0, deadlineExpired: 0 });
      expect(agent.getSwmFanoutPeerOutcomeForTests(GRAPH, PEER_A)).toBeUndefined();
      expect(await share(null)).toEqual([]);
      expect(await share('reports')).toEqual([PEER_A]);
      expect(agent.getSwmFanoutPeerOutcomeForTests(GRAPH, PEER_A)).toBe('failed');
    });

    it('drops an unreachable subscriber and suppresses both routes after a thrown top-up', async () => {
      const answer = vi.fn((): typeof RETRY_LATER => { throw new Error('transport unavailable'); }).mockReturnValueOnce(RETRY_LATER);
      const { host, agent, share } = await agentWith({ subscribers: [PEER_A], followers: [], answer });
      host.rfc64LegacySwmApplyAllowedForScope = () => false;
      expect(await share(null)).toEqual([PEER_A]);
      expect(agent.getSwmAckQuorumRecordSnapshotForTests('share-1')).toMatchObject({ expectedMembers: [PEER_A] });
      await agent.invokeSwmSubstrateTopUpForTests({
        shareOperationId: 'share-1', cgId: GRAPH, payload: new Uint8Array([1, 2, 3, 1]), missingPeers: [PEER_A],
      });
      expect(agent.getSwmAckQuorumRecordSnapshotForTests('share-1')).toBeUndefined();
      expect(agent.getOrCreateSwmAckQuorum().stats()).toMatchObject({ completed: 0, deadlineExpired: 1 });
      expect(agent.getSwmFanoutPeerOutcomeForTests(GRAPH, PEER_A)).toBe('failed');
      expect(await share(null)).toEqual([]);
      expect(await share('reports')).toEqual([]);
      expect(answer).toHaveBeenCalledTimes(2);
    });

    it('still remembers a refusal on the direct root lane', async () => {
      const { host, share } = await agentWith({ subscribers: [PEER_A], followers: [], answer: () => REFUSED });
      host.rfc64LegacySwmApplyAllowedForScope = () => true;
      expect(await share(null)).toEqual([PEER_A]);
      expect(await share('reports')).toEqual([]);
    });

    it('does not go to the follower when the catalog owns the root, and the next sub-graph share does', async () => {
      const { host, share } = await agentWith({ subscribers: [PEER_A], followers: [PEER_B] });
      const asked: Array<string | null> = [];
      host.rfc64LegacySwmApplyAllowedForScope = (_contextGraphId, subGraphName) => {
        asked.push(subGraphName);
        return subGraphName !== null;
      };
      expect(await share(null)).toEqual([PEER_A]);
      expect(asked).toEqual([null]);
      expect(await share('reports')).toEqual([PEER_A, PEER_B].sort());
      expect(asked).toEqual([null]);
    });

    it('goes to the follower when the root is on the direct lane', async () => {
      const { host, share } = await agentWith({ subscribers: [], followers: [PEER_B] });
      host.rfc64LegacySwmApplyAllowedForScope = () => true;
      expect(await share(null)).toEqual([PEER_B]);
    });

    it('goes to the follower when the caller does not say where the share goes', async () => {
      const { host, share } = await agentWith({ subscribers: [], followers: [PEER_B] });
      host.rfc64LegacySwmApplyAllowedForScope = () => false;
      expect(await share(undefined)).toEqual([PEER_B]);
    });
  });

  // An author that connects only to Cores has no route to the graph's owner:
  // GossipSub does not run over a relayed connection, and the owner never asked
  // it for the graph. The owner needs the share itself, with its author's seal.
  describe('to the graph\'s owner', () => {
    const OWNER = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
    const OWNER_2 = '12D3KooWAbLiM6Xy2TfXtFpUrXqttnTSuctW8Lo1mkauaijsNrWw';

    /** The graph's owner is OWNER; `connected` lists the peers this node holds a connection to. */
    async function withOwner(options: {
      connected?: string[];
      reachable?: boolean;
      /** Peers whose dial fails without an error, as `ensurePeerConnected` lets a failed dial pass. */
      silentlyUnreachable?: string[];
      /** The graph's peer allowlist; none by default. */
      allowedPeers?: string[];
      owners?: string[] | (() => string[]);
      /** This node runs the graph's owner. */
      own?: boolean;
      isPrivate?: boolean;
      graph?: string;
    } = {}) {
      const target = await agentWith({ subscribers: [PEER_A], followers: [], graph: options.graph });
      // Wallet-prefixed graph IDs resolve locally before roster discovery.
      if (options.own) Object.assign(target.host, {
        localAgents: new Map([[OWNER_WALLET, { agentAddress: OWNER_WALLET }]]),
      });
      const connected = options.connected ?? [];
      const connects: string[] = [];
      const owners = options.owners ?? [OWNER];
      target.agent.discovery.findCurrentAgentPeerIds = async () => (typeof owners === 'function' ? owners() : owners);
      Object.assign(target.host, {
        isPrivateContextGraph: async () => options.isPrivate === true,
        resolveCuratorPeerIdsForCg: async () => (options.own === true
          ? { peerIds: [], curatorIsLocal: true, legacyTripleResolved: false }
          : { peerIds: typeof owners === 'function' ? owners() : owners, curatorIsLocal: false, legacyTripleResolved: true }),
        ensurePeerConnected: async (peerId: string) => {
          connects.push(peerId);
          if (options.reachable === false) throw new Error('no route to the owner');
          if (options.silentlyUnreachable?.includes(peerId)) return;
          connected.push(peerId);
        },
        ...(options.allowedPeers === undefined
          ? {}
          : { resolveSwmAllowedPeersForCurrentAuthority: async () => options.allowedPeers }),
      });
      Object.defineProperty(target.host.node, 'libp2p', {
        value: {
          getPeers: () => connected.map((peerId) => ({ toString: () => peerId })),
          peerStore: { get: async () => ({ protocols: [SHARE_PROTOCOL] }) },
        },
        configurable: true,
      });
      return { ...target, connects };
    }

    it('goes to an owner this node is not connected to, through a connection made for it', async () => {
      const { share, connects } = await withOwner();
      expect(await share('reports')).toEqual([PEER_A, OWNER].sort());
      expect(connects).toEqual([OWNER]);
    });

    it('counts an owner peer it could not dial as not reached, though the peer store lists its protocol, and goes to the next', async () => {
      const { share, connects } = await withOwner({ owners: [OWNER, OWNER_2], silentlyUnreachable: [OWNER] });
      expect(await share('reports')).toEqual([PEER_A, OWNER_2].sort());
      expect(connects).toEqual([OWNER, OWNER_2]);
    });

    it('goes to the owner of a public graph whose peer allowlist does not name the owner\'s peer, and once when it does', async () => {
      const offList = await withOwner({ allowedPeers: [PEER_A] });
      expect(await offList.share('reports')).toEqual([PEER_A, OWNER].sort());
      expect(offList.connects).toEqual([OWNER]);

      const onList = await withOwner({ allowedPeers: [PEER_A, OWNER] });
      expect(await onList.share('reports')).toEqual([PEER_A, OWNER].sort());
    });

    it('goes to a connected owner without connecting again', async () => {
      const { share, connects } = await withOwner({ connected: [OWNER] });
      expect(await share('reports')).toEqual([PEER_A, OWNER].sort());
      expect(connects).toEqual([]);
    });

    it('still goes to the others when the owner cannot be reached, and the next share does not wait for it', async () => {
      const { share, connects } = await withOwner({ reachable: false });
      expect(await share('reports')).toEqual([PEER_A]);
      expect(await share('reports')).toEqual([PEER_A]);
      expect(connects).toEqual([OWNER]);
    });

    it('looks an owner the local phonebook does not know up on demand, then goes to it', async () => {
      let phonebookHasOwner = false;
      const lookups: string[][] = [];
      const target = await withOwner({
        graph: `${OWNER_WALLET}/owned-elsewhere`,
        owners: () => (phonebookHasOwner ? [OWNER] : []),
      });
      Object.assign(target.host, {
        ensureAgentsInOnDemandPhonebook: async (wallets: readonly string[]) => {
          lookups.push([...wallets]);
          phonebookHasOwner = true;
          return new Set(wallets.map((wallet) => wallet.toLowerCase()));
        },
      });
      expect(await target.share('reports')).toEqual([PEER_A, OWNER].sort());
      expect(lookups).toEqual([[OWNER_WALLET]]);
      expect(target.connects).toEqual([OWNER]);
    });

    it('goes to the others when a Core\'s phonebook does not know the owner either, and the next share does not look again', async () => {
      const lookups: string[][] = [];
      const target = await withOwner({ graph: `${OWNER_WALLET}/owned-elsewhere`, owners: [] });
      Object.assign(target.host, {
        ensureAgentsInOnDemandPhonebook: async (wallets: readonly string[]) => {
          lookups.push([...wallets]);
          return new Set<string>();
        },
      });
      expect(await target.share('reports')).toEqual([PEER_A]);
      expect(await target.share('reports')).toEqual([PEER_A]);
      expect(lookups).toHaveLength(1);
      expect(target.connects).toEqual([]);
    });

    it('is not routed for a root the catalog owns, on the graph\'s own node, or for a private graph', async () => {
      const root = await withOwner();
      root.host.rfc64LegacySwmApplyAllowedForScope = (_contextGraphId, subGraphName) => subGraphName !== null;
      expect(await root.share(null)).toEqual([PEER_A]);
      const ownNode = await withOwner({ own: true, graph: `${OWNER_WALLET}/owned-here` });
      const lookups: string[][] = [];
      Object.assign(ownNode.host, {
        ensureAgentsInOnDemandPhonebook: async (wallets: readonly string[]) => {
          lookups.push([...wallets]);
          return new Set<string>();
        },
      });
      expect(await ownNode.share('reports')).toEqual([PEER_A]);
      const privateGraph = await withOwner({ isPrivate: true });
      await privateGraph.agent.routeShareToPublicGraphOwnerV1(GRAPH);
      expect([...root.connects, ...ownNode.connects, ...privateGraph.connects]).toEqual([]);
      expect(lookups).toEqual([]);
    });
  });
});

describe('the sync responder reports who follows a graph', () => {
  const noopLog = (_ctx: OperationContext, _message: string): void => {};

  async function responder(authorize: (request: SyncRequestEnvelope) => boolean) {
    const noted: Array<[string, string]> = [];
    let handler: ((data: Uint8Array, peerId: string) => Promise<Uint8Array>) | null = null;
    registerSyncHandler({
      register: (_protocol, registered) => { handler = registered; },
      protocolSync: '/origintrail/dkg/sync/1.0.0',
      syncDeniedResponse: 'sync-denied',
      syncPageSize: 5000,
      sharedMemoryTtlMs: 0,
      store: new OxigraphStore(),
      peerId: SELF,
      parseSyncRequest: (data) => JSON.parse(new TextDecoder().decode(data)) as SyncRequestEnvelope,
      authorizeSyncRequest: async (request) => authorize(request),
      onSharedMemoryRequestAuthorized: (contextGraphId, remotePeerId) => { noted.push([contextGraphId, remotePeerId]); },
      logWarn: noopLog,
      logDebug: noopLog,
    });
    const ask = async (request: SyncRequestEnvelope): Promise<string> => {
      if (handler === null) throw new Error('the sync handler was not registered');
      return new TextDecoder().decode(await handler(new TextEncoder().encode(JSON.stringify(request)), PEER_A));
    };
    return { noted, ask };
  }

  it('for an authorized shared-memory request', async () => {
    const { noted, ask } = await responder(() => true);
    await ask({ contextGraphId: GRAPH, offset: 0, limit: 100, includeSharedMemory: true, phase: 'meta' });
    expect(noted).toEqual([[GRAPH, PEER_A]]);
  });

  it('not for a request it denied', async () => {
    const { noted, ask } = await responder(() => false);
    expect(await ask({ contextGraphId: GRAPH, offset: 0, limit: 100, includeSharedMemory: true, phase: 'meta' }))
      .toBe('sync-denied');
    expect(noted).toEqual([]);
  });

  it('not for a request that does not ask for shared memory', async () => {
    const { noted, ask } = await responder(() => true);
    await ask({ contextGraphId: GRAPH, offset: 0, limit: 100, includeSharedMemory: false, phase: 'meta' });
    expect(noted).toEqual([]);
  });
});

describe('a peer the node may send a share to directly', () => {
  type StubConnection = { limits?: unknown };

  /** The parts of an agent that `isPeerDialable` reads. */
  function host(connections: StubConnection[], protocols: string[] = [PROTOCOL_SWM_UPDATE]) {
    return {
      node: {
        libp2p: {
          getConnections: () => connections,
          getPeers: () => [],
          peerStore: { get: async () => ({ protocols, addresses: [] }) },
        },
      },
    };
  }
  const dialable = (connections: StubConnection[], protocols?: string[]): Promise<boolean> => (
    SwmSubstrateMethods.prototype.isPeerDialable.call(host(connections, protocols) as never, PEER_A)
  );

  it('is one with a direct connection', async () => {
    expect(await dialable([{}])).toBe(true);
  });

  it('is one reached only through a relay that grants what a Core node grants', async () => {
    expect(await dialable([{ limits: CORE_CIRCUIT }])).toBe(true);
  });

  it('is not one reached only through a relay with a small allowance', async () => {
    expect(await dialable([{ limits: SMALL_CIRCUIT }])).toBe(false);
  });

  it('is one with a small relayed connection beside a direct one', async () => {
    expect(await dialable([{ limits: SMALL_CIRCUIT }, {}])).toBe(true);
  });

  it('is not one that does not speak the share protocol, whatever its connection', async () => {
    expect(await dialable([{ limits: CORE_CIRCUIT }], ['/meshsub/1.1.0'])).toBe(false);
  });
});
