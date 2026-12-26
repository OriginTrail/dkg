// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Rfc64CatalogMethods } from '../src/dkg-agent-rfc64-catalog.js';
import {
  awaitsMembers, beginReplaySchedule, endReplaySchedule, forgetReplayRefusals, noteReplayAnswer,
} from '../src/internal/refused-replay-peers.js';
import { scheduleAcceptedCatalogRecovery } from '../src/internal/accepted-catalog-recovery.js';
import { Rfc64BackgroundWorkDispatcherV1 } from '../src/rfc64/background-work-dispatcher-v1.js';
import { GRAPH, startPrivateMember } from './_helpers/private-member-agent.js';
import { RFC64_ROLLOUT_DEPLOYMENT, createRfc64RolloutAgentHarness } from './_helpers/rfc64-rollout-agent-harness.js';
import { Rfc64PeerRefusedReplayErrorV1, Rfc64PublicCatalogTransportErrorV1 } from '../src/rfc64/public-catalog-transport-v1.js';

/**
 * A member that was let in by a join asks the connected nodes for their lists.
 * The curator answers at once; another member refuses until it has the member
 * list that names this node; a third node is not in the graph at all.
 */

const CURATOR = 'curator';
const MEMBER = 'member';
const OUTSIDER = 'outsider';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

type Methods = {
  rfc64CatalogReplayTransportV1(): { requestPeer(graph: string, peer: string): Promise<{ status: string }> };
  scheduleRfc64AuthorityAcceptedCatalogRecoveryV1(
    graph: string, digest: string, options: { awaitsProviderAuthorization?: boolean; retryIncompletePrivate?: boolean },
  ): void;
  noteRfc64CatalogReplayPeerDisconnectedV1(peer: string): void;
};

function joinedNode(promote: () => Promise<void> = async () => undefined) {
  const methods = Rfc64CatalogMethods.prototype as unknown as Methods;
  const dispatcher = new Rfc64BackgroundWorkDispatcherV1(vi.fn());
  const connected = new Set([CURATOR, MEMBER, OUTSIDER]);
  const refusing = new Set([MEMBER]);
  const unreachable = new Set<string>();
  const asked: string[] = [];
  const answered: string[] = [];
  const host = {
    config: { rfc64CatalogDeploymentProfile: { networkId: 'otp:20430' } },
    isRfc64JoinDerivedAcceptedAuthorityV1: () => true,
    rfc64PublicCatalogServiceV1: {
      requestCatalogHeadReplay: async ({ remotePeerId }: { remotePeerId: string }) => {
        asked.push(remotePeerId);
        if (remotePeerId === OUTSIDER) {
          throw new Rfc64PublicCatalogTransportErrorV1('catalog-transport-policy-denied', 'our own policy does not know it');
        }
        if (unreachable.has(remotePeerId)) throw new Error('The operation was aborted due to timeout');
        if (refusing.has(remotePeerId)) throw new Rfc64PeerRefusedReplayErrorV1('catalog-transport-policy-denied', 'refused');
        answered.push(remotePeerId);
        return { heads: [] };
      },
    },
    log: { debug: () => undefined },
    rfc64BackgroundWorkDispatcherV1: dispatcher,
    log: { warn: vi.fn(), debug: vi.fn() },
    promoteRfc64OwnerSignedSwmInventoriesV1: promote,
    rfc64CatalogReplayRecoveryRuntimeV1: () => ({ status: () => ({ failed: false, unverified: false }) }),
    requestRfc64CatalogHeadReplaysFromConnectedPeersV1: async () => {
      const transport = methods.rfc64CatalogReplayTransportV1.call(host as never);
      const answers = await Promise.all([...connected].map((peer) => transport.requestPeer(GRAPH, peer)
        .catch(() => ({ status: 'failed' }))));
      const count = (wanted: string) => answers.filter(({ status }) => status === wanted).length;
      return { requested: count('completed'), failed: count('failed') };
    },
  };
  return {
    connected, refusing, unreachable, dispatcher,
    recover: (options = { awaitsProviderAuthorization: true, retryIncompletePrivate: true }, digest = `0x${'11'.repeat(32)}`) => {
      methods.scheduleRfc64AuthorityAcceptedCatalogRecoveryV1.call(host as never, GRAPH, digest, options);
    },
    leaves: (peer: string) => {
      connected.delete(peer);
      methods.noteRfc64CatalogReplayPeerDisconnectedV1.call(host as never, peer);
    },
    forget: () => forgetReplayRefusals(host, GRAPH),
    rounds: () => asked.filter((peer) => peer === CURATOR).length,
    /** How often the member was asked, and how often it answered. */
    member: () => [asked, answered].map((peers) => peers.filter((peer) => peer === MEMBER).length),
  };
}

describe('the requests of a joined member while another member refuses it', () => {
  it('go on until that member answers, and then stop', async () => {
    const node = joinedNode();
    node.recover();
    await vi.advanceTimersByTimeAsync(1_250);
    expect(node.rounds()).toBe(3);
    expect(node.member()).toEqual([3, 0]);
    node.refusing.clear();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(node.rounds()).toBe(4);
    expect(node.member()).toEqual([4, 1]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(node.rounds()).toBe(4);
    expect(node.member()).toEqual([4, 1]);
    await node.dispatcher.closeAndDrain();
  });

  it('stop when that member has left', async () => {
    const node = joinedNode();
    node.recover();
    await vi.advanceTimersByTimeAsync(0);
    node.leaves(MEMBER);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(node.rounds()).toBe(2);
    await node.dispatcher.closeAndDrain();
  });

  it('end after nine rounds when it never accepts, and each later pass makes one', async () => {
    const node = joinedNode();
    node.recover();
    const passes = setInterval(() => node.recover(), 5 * 60_000);
    await vi.advanceTimersByTimeAsync(299_000);
    expect(node.rounds()).toBe(8);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    // The pass at five minutes got its round, and the schedule its last one.
    expect(node.rounds()).toBe(10);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(node.rounds()).toBe(10 + 12);
    expect(node.member()).toEqual([10 + 12, 0]);
    clearInterval(passes);

    // Another policy is a reason to wait for that member again.
    node.recover(undefined, `0x${'22'.repeat(32)}`);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(node.rounds()).toBe(10 + 12 + 9);
    node.recover(undefined, `0x${'22'.repeat(32)}`);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(node.rounds()).toBe(10 + 12 + 9 + 1);
    // So is following the graph anew, also under the same policy.
    node.forget();
    node.recover(undefined, `0x${'22'.repeat(32)}`);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(node.rounds()).toBe(10 + 12 + 9 + 1 + 9);
    await node.dispatcher.closeAndDrain();
  });

  it('answer a new demand at once while they wait, and keep their schedule', async () => {
    const node = joinedNode();
    node.recover();
    await vi.advanceTimersByTimeAsync(235_000);
    expect(node.rounds()).toBe(8);
    node.recover();
    await vi.advanceTimersByTimeAsync(0);
    expect(node.rounds()).toBe(9);
    // The last round is due 240 seconds after the eighth one, which came after 230.25 seconds.
    await vi.advanceTimersByTimeAsync(235_000);
    expect(node.rounds()).toBe(9);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(node.rounds()).toBe(10);
    await node.dispatcher.closeAndDrain();
  });

  it('go on when that member cannot be reached for a moment after it refused', async () => {
    const node = joinedNode();
    node.recover();
    await vi.advanceTimersByTimeAsync(0);
    node.unreachable.add(MEMBER);
    await vi.advanceTimersByTimeAsync(1_250);
    expect(node.member()).toEqual([3, 0]);
    node.unreachable.clear();
    node.refusing.clear();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(node.member()).toEqual([4, 1]);
    await node.dispatcher.closeAndDrain();
  });

  it('stay at one for each pass when a member that never accepts cannot be reached now and then', async () => {
    const node = joinedNode();
    node.recover();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(node.rounds()).toBe(9);
    for (let pass = 1; pass <= 6; pass += 1) {
      if (pass % 2 === 1) node.unreachable.add(MEMBER);
      else node.unreachable.clear();
      node.recover();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(node.rounds()).toBe(9 + pass);
    }
    await node.dispatcher.closeAndDrain();
  });

  it('end after nine rounds also when new demands keep arriving, and each demand makes one', async () => {
    const node = joinedNode();
    node.recover();
    const demands = setInterval(() => node.recover(), 100_000);
    await vi.advanceTimersByTimeAsync(1_000_000);
    clearInterval(demands);
    expect(node.rounds()).toBe(9 + 10);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(node.rounds()).toBe(9 + 10);
    await node.dispatcher.closeAndDrain();
  });

  it('ask a member that refuses for the first time in the last round again with the next pass', async () => {
    const node = joinedNode();
    node.connected.delete(MEMBER);
    node.refusing.add('another member');
    node.connected.add('another member');
    node.recover();
    await vi.advanceTimersByTimeAsync(400_000);
    node.connected.add(MEMBER);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(node.member()).toEqual([1, 0]);
    node.refusing.delete(MEMBER);
    node.recover();
    await vi.advanceTimersByTimeAsync(0);
    expect(node.member()).toEqual([2, 1]);
    await node.dispatcher.closeAndDrain();
  });

  it('end at once when the node stops while they wait', async () => {
    const node = joinedNode();
    node.recover();
    await vi.advanceTimersByTimeAsync(100_000);
    await node.dispatcher.closeAndDrain();
    const before = node.rounds();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(node.rounds()).toBe(before);
  });

  it('end after nine rounds when nobody answers', async () => {
    const node = joinedNode();
    node.refusing.add(CURATOR);
    node.recover();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(node.rounds()).toBe(9);
    // A later pass asks once.
    node.recover();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(node.rounds()).toBe(10);
    await node.dispatcher.closeAndDrain();
  });

  it('wait for a member that refuses also when an earlier schedule ended while nobody was connected', async () => {
    const node = joinedNode();
    node.connected.clear();
    node.recover();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(node.rounds()).toBe(0);
    node.connected.add(CURATOR).add(MEMBER);
    node.recover();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(node.rounds()).toBe(9);
    await node.dispatcher.closeAndDrain();
  });

  it('leave the refusing member to the next schedule when another policy is accepted', async () => {
    const node = joinedNode();
    node.recover();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(node.rounds()).toBe(4);
    node.recover(undefined, `0x${'22'.repeat(32)}`);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    // Nine of the new schedule, and one last round of the earlier one.
    expect(node.rounds()).toBe(4 + 9 + 1);
    await node.dispatcher.closeAndDrain();
  });

  it.each([
    ['while it waits', 0],
    ['during a round', 200],
  ])('use up a try when a round fails and a new demand arrives %s', async (_when, requestMs) => {
    const dispatcher = new Rfc64BackgroundWorkDispatcherV1(vi.fn());
    const agent = {};
    const started = Date.now();
    const quickRetries: boolean[] = [];
    const asked: number[] = [];
    const ask = () => scheduleAcceptedCatalogRecovery(agent, GRAPH, '0x1', {}, {
      schedule: (workKey, work) => { dispatcher.scheduleKeyed(workKey, work); },
      // What comes before the request to the peers fails, and is left out only when no quick retry is left.
      request: async (_signal, { quickRetryLeft }) => {
        quickRetries.push(quickRetryLeft);
        if (requestMs > 0) {
          if (quickRetryLeft) ask();
          await new Promise((resolve) => { setTimeout(resolve, requestMs); });
        }
        if (quickRetryLeft) throw new Error('not carried over yet');
        asked.push(Date.now() - started);
        return { requested: 1 };
      },
      status: () => null,
    });
    ask();
    const demands = setInterval(ask, 3_000);
    await vi.advanceTimersByTimeAsync(5_500);
    clearInterval(demands);
    // The short schedule has three more tries: each failed round used up one, and then the peers were asked.
    expect(quickRetries.slice(0, 4)).toEqual([true, true, true, false]);
    expect(asked.length).toBeGreaterThan(0);
    await dispatcher.closeAndDrain();
  });

  it.each([
    ['while it waits', 0],
    ['during a round', 200],
  ])('reach the peers although the former list is never carried over and new demands arrive %s', async (_when, promoteMs) => {
    const node = joinedNode(async () => {
      if (promoteMs > 0) {
        if (node.rounds() === 0) node.recover({});
        await new Promise((resolve) => { setTimeout(resolve, promoteMs); });
      }
      throw new Error('not carried over yet');
    });
    node.recover({});
    const demands = setInterval(() => node.recover({}), 3_000);
    await vi.advanceTimersByTimeAsync(5_500);
    clearInterval(demands);
    expect(node.rounds()).toBeGreaterThan(0);
    await node.dispatcher.closeAndDrain();
  });

  it('take one round when only a node outside of the graph is refused, or without a join', async () => {
    const joined = joinedNode();
    joined.refusing.clear();
    joined.recover();
    const other = joinedNode();
    other.recover({ awaitsProviderAuthorization: false, retryIncompletePrivate: true });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect([joined.rounds(), other.rounds()]).toEqual([1, 1]);
    await joined.dispatcher.closeAndDrain();
    await other.dispatcher.closeAndDrain();
  });

  it('are made once more when they are asked for just as the last round ends, or during a round', async () => {
    const dispatcher = new Rfc64BackgroundWorkDispatcherV1(vi.fn());
    let rounds = 0;
    const agent = {};
    const ask = () => scheduleAcceptedCatalogRecovery(agent, GRAPH, '0x1', {}, ports);
    const ports = {
      schedule: (workKey: string, work: (signal: AbortSignal) => Promise<void>) => { dispatcher.scheduleKeyed(workKey, work); },
      request: async () => {
        rounds += 1;
        if (rounds === 1) ask();
        if (rounds === 2) queueMicrotask(() => queueMicrotask(ask));
        return { requested: 1 };
      },
      status: () => null,
    };
    ask();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rounds).toBe(3);
    await dispatcher.closeAndDrain();
  });
});

describe('what a node notes about members that refuse', () => {
  const refusal = new Rfc64PeerRefusedReplayErrorV1('catalog-transport-policy-denied', 'refused');
  const awaits = (agent: object) => awaitsMembers(agent, GRAPH, '0x1', true);

  it('is kept for a private graph that it joined, and not for another one', () => {
    const agent = {};
    beginReplaySchedule(agent, GRAPH, '0x1');
    noteReplayAnswer(agent, GRAPH, MEMBER, false, refusal);
    expect(awaits(agent)).toBe(false);
    noteReplayAnswer(agent, GRAPH, MEMBER, true, refusal);
    expect(awaits(agent)).toBe(true);
    // A node that our own policy doesn't let us ask isn't waited for.
    noteReplayAnswer(agent, GRAPH, MEMBER, true, new Rfc64PublicCatalogTransportErrorV1('catalog-transport-policy-denied', 'not in our list'));
    expect(awaits(agent)).toBe(false);
    noteReplayAnswer(agent, GRAPH, MEMBER, true, refusal);
    expect(awaits(agent)).toBe(true);
    // Once the join no longer decides, the next refusal clears it.
    noteReplayAnswer(agent, GRAPH, MEMBER, false, refusal);
    expect(awaits(agent)).toBe(false);
  });

  it('is dropped when the node no longer follows the graph', async () => {
    vi.useRealTimers();
    const harness = createRfc64RolloutAgentHarness();
    try {
      const { agent, follow } = await startPrivateMember(harness);
      await follow();
      beginReplaySchedule(agent, GRAPH, '0x1');
      noteReplayAnswer(agent, GRAPH, MEMBER, true, refusal);
      expect(awaits(agent)).toBe(true);
      await agent.unsubscribeFromContextGraph(GRAPH);
      await vi.waitFor(() => expect(awaits(agent)).toBe(false), 3_000);
    } finally {
      await harness.cleanup();
    }
  });
});

describe('a schedule that ended while nobody was connected', () => {
  it('does not keep a member that is unavailable at first from being asked again', async () => {
    vi.useRealTimers();
    const harness = createRfc64RolloutAgentHarness();
    try {
      const { agent, follow } = await startPrivateMember(harness);
      await follow();
      const service = Reflect.get(agent, 'rfc64PublicCatalogServiceV1');
      const digest = service.acceptedPolicySnapshot(RFC64_ROLLOUT_DEPLOYMENT.networkId, GRAPH).policyDigest;
      endReplaySchedule(agent, GRAPH, digest);
      agent.scheduleRfc64CatalogResponsibilityReconciliationV1(GRAPH);
      // The accepted policy is the same, and nothing waits for a next round any more.
      await agent.whenRfc64CatalogResponsibilitiesIdleV1();

      let answered = 0;
      let failures = 0;
      vi.spyOn(service, 'requestCatalogHeadReplay').mockImplementation(async (input) => {
        if ((input as { remotePeerId: string }).remotePeerId === OUTSIDER) {
          throw new Rfc64PublicCatalogTransportErrorV1('catalog-transport-policy-denied', 'our own policy does not know it');
        }
        // Each round tries a member twice: two whole rounds stay without an answer.
        if (failures < 4) { failures += 1; throw new Error('the member cannot be reached'); }
        answered += 1;
        return { heads: [] };
      });
      vi.spyOn(Reflect.get(agent, 'node').libp2p, 'getPeers').mockReturnValue([MEMBER, OUTSIDER]);
      agent.scheduleRfc64CatalogResponsibilityReconciliationV1(GRAPH);
      await vi.waitFor(() => expect(answered).toBeGreaterThan(0), 10_000);
      expect(failures).toBe(4);
      expect(service.acceptedPolicySnapshot(RFC64_ROLLOUT_DEPLOYMENT.networkId, GRAPH).policyDigest).toBe(digest);
    } finally {
      vi.restoreAllMocks();
      await harness.cleanup();
    }
  });
});
