// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ListedMemberJoiner,
  LISTED_MEMBER_JOIN_DECISION_WAIT_MS,
  LISTED_MEMBER_JOIN_MAX_CONCURRENT,
  LISTED_MEMBER_JOIN_RETRY_DELAYS_MS,
  LISTED_MEMBER_JOIN_SLOW_DELAY_MS,
  LISTED_MEMBER_JOIN_START_DELAY_MS,
  type ListedMemberJoinDeps,
  type ListedMemberResolution,
} from '../src/listed-member-join.js';
import type { RequesterJoinRequestSummary } from '../src/requester-join-state-record.js';

const GRAPH = '0x1111111111111111111111111111111111111111/notes';
const AGENT = '0x2222222222222222222222222222222222222222';
const OTHER_AGENT = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
const CURATOR_NODE = '12D3KooWCuratorNode';

function setup(overrides: Partial<ListedMemberJoinDeps> = {}) {
  const lifetime = new AbortController();
  /** The node's own requests, as `join` records them; the curator decides through `decide`. */
  let requests: RequesterJoinRequestSummary[] = [];
  const deps = {
    isWaiting: vi.fn<ListedMemberJoinDeps['isWaiting']>(() => true),
    hasConfirmedMetadata: vi.fn<ListedMemberJoinDeps['hasConfirmedMetadata']>(async () => false),
    resolveListing: vi.fn<ListedMemberJoinDeps['resolveListing']>(async () => ({ kind: 'listed', agents: [AGENT] })),
    joinRequests: vi.fn<ListedMemberJoinDeps['joinRequests']>(async () => requests),
    resumeApproval: vi.fn<ListedMemberJoinDeps['resumeApproval']>(async () => {}),
    curatorPeerCandidates: vi.fn<ListedMemberJoinDeps['curatorPeerCandidates']>(
      async function* () { yield 'stranger'; yield CURATOR_NODE; yield 'never-reached'; },
    ),
    provesCuratorNode: vi.fn<ListedMemberJoinDeps['provesCuratorNode']>(async (peerId) => peerId === CURATOR_NODE),
    join: vi.fn<ListedMemberJoinDeps['join']>(async (_graph, agentAddress) => {
      requests = [{ agentAddress, status: 'pending' }];
      return { accepted: true };
    }),
    log: { info: vi.fn(), debug: vi.fn() },
    ...overrides,
  };
  const joiner = new ListedMemberJoiner(deps, lifetime.signal);
  const decide = (status: RequesterJoinRequestSummary['status']) => { requests = requests.map((request) => ({ ...request, status })); };
  return { deps, joiner, lifetime, decide };
}

describe('ListedMemberJoiner', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  /** Let the attempts that are due run to their end. */
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const firstAttempt = () => advance(LISTED_MEMBER_JOIN_START_DELAY_MS);

  it('joins through the first peer that proves it is the curator\'s, once', async () => {
    let waiting = true;
    const { deps, joiner } = setup({ isWaiting: () => waiting });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.provesCuratorNode.mock.calls.map(([peerId]) => peerId)).toEqual(['stranger', CURATOR_NODE]);
    expect(deps.join.mock.calls).toEqual([[GRAPH, AGENT, CURATOR_NODE]]);
    expect(deps.log.info.mock.calls.map(String)).toEqual([expect.stringContaining('sent its join request')]);
    waiting = false; // Approved, and the metadata arrived.
    await advance(3_600_000);
    expect(deps.resolveListing).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends its request again while the curator does not decide, but leaves each one its time', async () => {
    const { deps, joiner, decide } = setup();
    joiner.request(GRAPH);
    await firstAttempt();
    await advance(LISTED_MEMBER_JOIN_DECISION_WAIT_MS - 1);
    expect(deps.join).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(deps.join.mock.calls).toEqual([[GRAPH, AGENT, CURATOR_NODE], [GRAPH, AGENT, CURATOR_NODE]]);
    // Told once that the curator's node does not approve it, and rarely sent in the long run.
    await advance(86_400_000);
    expect(deps.log.info.mock.calls.map(String)).toEqual([
      expect.stringContaining('sent its join request'), expect.stringContaining('has not approved it'),
    ]);
    const sent = deps.join.mock.calls.length;
    await advance(10 * LISTED_MEMBER_JOIN_SLOW_DELAY_MS);
    expect(deps.join).toHaveBeenCalledTimes(sent + 10);
    decide('approved');
    await advance(LISTED_MEMBER_JOIN_SLOW_DELAY_MS);
    expect(deps.join).toHaveBeenCalledTimes(sent + 10);
    expect(deps.resumeApproval.mock.calls).toEqual([[GRAPH, AGENT]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves a request its time also when the graph is subscribed again', async () => {
    const { deps, joiner } = setup();
    joiner.request(GRAPH);
    await firstAttempt();
    for (let index = 0; index < 5; index += 1) {
      await advance(LISTED_MEMBER_JOIN_DECISION_WAIT_MS / 6);
      joiner.request(GRAPH);
    }
    await advance(LISTED_MEMBER_JOIN_DECISION_WAIT_MS / 6 - 1);
    expect(deps.join).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(deps.join).toHaveBeenCalledTimes(2);
  });

  it('goes on with the listed agent the user asked for, and says so when no curator answers', async () => {
    const { deps, joiner } = setup({
      resolveListing: async () => ({ kind: 'listed', agents: [AGENT, OTHER_AGENT] }),
      joinRequests: async () => [{ agentAddress: OTHER_AGENT.toUpperCase().replace('0X', '0x'), status: 'pending' }],
      provesCuratorNode: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(false)
        .mockResolvedValue(true),
    });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(String(deps.log.info.mock.calls[0])).toContain('its join request waits for the curator');
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS[0]!);
    expect(deps.join.mock.calls.map(([, agent]) => agent.toLowerCase())).toEqual([OTHER_AGENT]);
  });

  it.each<[string, RequesterJoinRequestSummary[], string]>([
    ['the curator rejected the listed agent', [{ agentAddress: AGENT, status: 'rejected' }], 'rejected'],
    ['the user asked for an agent that is not listed', [{ agentAddress: OTHER_AGENT, status: 'pending' }], AGENT],
    ['that request came after the node\'s own', [
      { agentAddress: AGENT, status: 'pending' }, { agentAddress: OTHER_AGENT, status: 'pending' },
    ], AGENT],
    ['the agent the user joined with has left the list', [{ agentAddress: OTHER_AGENT, status: 'approved' }], AGENT],
  ])('leaves it to the user, and says so, when %s', async (_name, requests, notice) => {
    const { deps, joiner } = setup({ joinRequests: async () => requests });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.curatorPeerCandidates).not.toHaveBeenCalled();
    expect(deps.resumeApproval).not.toHaveBeenCalled();
    expect(deps.log.info.mock.calls.map(String)).toEqual([expect.stringContaining(notice)]);
    expect(String(deps.log.info.mock.calls[0])).toContain('request-join');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('goes on with an approval whose metadata has not arrived, without asking for a new one', async () => {
    const { deps, joiner } = setup({ joinRequests: async () => [{ agentAddress: AGENT, status: 'approved' }] });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.resumeApproval.mock.calls).toEqual([[GRAPH, AGENT]]);
    expect(deps.curatorPeerCandidates).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['pending', 'approved', 'rejected'] as const)(
    'asks for the agent on the list although the node\'s own request for one that left it is %s', async (status) => {
      const { deps, joiner } = setup({
        joinRequests: async () => [{ agentAddress: OTHER_AGENT, status, automatic: true }],
      });
      joiner.request(GRAPH);
      await firstAttempt();
      expect(deps.resumeApproval).not.toHaveBeenCalled();
      expect(deps.join.mock.calls).toEqual([[GRAPH, AGENT, CURATOR_NODE]]);
    },
  );

  it('goes on with the approval of the agent that comes first on the list', async () => {
    const { deps, joiner } = setup({
      resolveListing: async () => ({ kind: 'listed', agents: [OTHER_AGENT, AGENT] }),
      joinRequests: async () => [
        { agentAddress: AGENT, status: 'approved' }, { agentAddress: OTHER_AGENT, status: 'approved' },
      ],
    });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.resumeApproval.mock.calls).toEqual([[GRAPH, OTHER_AGENT]]);
  });

  it('reads the chain rarely while it names no agent of this node', async () => {
    const { deps, joiner } = setup({
      resolveListing: vi.fn(async () => ({ kind: 'not-yet' as const, reason: 'not on the list', unlisted: true as const })),
    });
    joiner.request(GRAPH);
    await firstAttempt();
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0));
    expect(deps.resolveListing).toHaveBeenCalledTimes(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS.length + 1);
    await advance(24 * LISTED_MEMBER_JOIN_SLOW_DELAY_MS);
    expect(deps.resolveListing).toHaveBeenCalledTimes(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS.length + 25);
    expect(deps.log.info).not.toHaveBeenCalled();
  });

  it('never sends a request to a peer without a proof', async () => {
    const { deps, joiner } = setup({ provesCuratorNode: vi.fn(async () => false) });
    joiner.request(GRAPH);
    await firstAttempt();
    await advance(1_000_000);
    expect(deps.join).not.toHaveBeenCalled();
  });

  it('asks every suggested peer, and says how many did not prove it', async () => {
    const { deps, joiner } = setup({ provesCuratorNode: vi.fn(async () => false) });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.provesCuratorNode).toHaveBeenCalledTimes(3);
    expect(deps.log.info.mock.calls.map(String)).toEqual([expect.stringContaining('(3 asked)')]);
  });

  it('says nothing of a request that was not sent because the curator decided meanwhile, and goes by the decision', async () => {
    let requests: RequesterJoinRequestSummary[] = [{ agentAddress: AGENT, status: 'pending', automatic: true }];
    const { deps, joiner } = setup({
      joinRequests: async () => requests,
      join: vi.fn(async () => {
        requests = [{ agentAddress: AGENT, status: 'rejected', automatic: true }];
        return { accepted: false as const, decided: true as const, reason: 'the curator rejected the request before this one' };
      }),
    });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.log.info).not.toHaveBeenCalled();
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS[0]!);
    expect(deps.log.info.mock.calls.map(String)).toEqual([expect.stringContaining('rejected the join request')]);
    expect(deps.join).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each<[string, Partial<ListedMemberJoinDeps>]>([
    ['the graph is not subscribed or has its metadata', { isWaiting: () => false }],
    ['the store already confirms the graph', { hasConfirmedMetadata: async () => true }],
    ['the rule does not apply to the graph', { resolveListing: async () => ({ kind: 'not-applicable' }) }],
  ])('asks nobody and stops when %s', async (_name, overrides) => {
    const { deps, joiner } = setup(overrides);
    joiner.request(GRAPH);
    await firstAttempt();
    await advance(3_600_000);
    expect(deps.curatorPeerCandidates).not.toHaveBeenCalled();
    expect(deps.join).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads nothing for a graph that is not waiting', async () => {
    const { deps, joiner } = setup({ isWaiting: () => false });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.resolveListing).not.toHaveBeenCalled();
    expect(deps.hasConfirmedMetadata).not.toHaveBeenCalled();
  });

  it('says why when only the user can go on', async () => {
    const { deps, joiner } = setup({ resolveListing: async () => ({ kind: 'not-applicable', notice: 'changed owner' }) });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.log.info).toHaveBeenCalledWith('changed owner');
  });

  it('asks nobody while the chain lists no agent of this node, and joins once it does', async () => {
    let listing: ListedMemberResolution = { kind: 'not-yet', reason: 'not on the list' };
    const { deps, joiner } = setup({ resolveListing: async () => listing });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.curatorPeerCandidates).not.toHaveBeenCalled();
    expect(deps.hasConfirmedMetadata).not.toHaveBeenCalled();
    // The graph may be public or not registered: nothing to tell the user.
    expect(deps.log.info).not.toHaveBeenCalled();
    listing = { kind: 'listed', agents: [AGENT] };
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS[0]!);
    expect(deps.join).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Partial<ListedMemberJoinDeps>]>([
    ['the user unsubscribed', { isWaiting: vi.fn().mockReturnValueOnce(true).mockReturnValue(false) }],
    ['the user joined by hand', {
      joinRequests: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([{ agentAddress: AGENT, status: 'pending' }]),
    }],
  ])('sends nothing when %s during the search', async (_name, overrides) => {
    const { deps, joiner } = setup(overrides);
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.provesCuratorNode).toHaveBeenCalled();
    await advance(LISTED_MEMBER_JOIN_DECISION_WAIT_MS - 1);
    expect(deps.join).not.toHaveBeenCalled();
  });

  it('tries again after growing delays, the last one for good, and tells the user once', async () => {
    const { deps, joiner } = setup({ provesCuratorNode: async () => false });
    joiner.request(GRAPH);
    await firstAttempt();
    for (const [index, delay] of [...LISTED_MEMBER_JOIN_RETRY_DELAYS_MS, 600_000, 600_000].entries()) {
      expect(deps.curatorPeerCandidates).toHaveBeenCalledTimes(index + 1);
      await advance(delay - 1);
      expect(deps.curatorPeerCandidates).toHaveBeenCalledTimes(index + 1);
      await advance(1);
      expect(deps.curatorPeerCandidates).toHaveBeenLastCalledWith(GRAPH, index + 1, expect.anything());
    }
    expect(deps.log.info).toHaveBeenCalledTimes(1);
    expect(String(deps.log.info.mock.calls[0])).toContain('request-join');
  });

  it('tries again after a request the curator did not take, and after an error', async () => {
    const join = vi.fn<ListedMemberJoinDeps['join']>()
      .mockResolvedValueOnce({ accepted: false, reason: 'busy' })
      .mockRejectedValueOnce(new Error('dial failed'))
      .mockResolvedValue({ accepted: true });
    const { deps, joiner } = setup({ join });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(String(deps.log.info.mock.calls[0])).toContain('busy');
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS[0]!);
    expect(String(deps.log.debug.mock.calls[0])).toContain('dial failed');
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS[1]!);
    expect(join).toHaveBeenCalledTimes(3);
  });

  it('stops without a word when the user unsubscribed while the request was prepared', async () => {
    let waiting = true;
    const { deps, joiner } = setup({
      isWaiting: () => waiting,
      join: async () => { waiting = false; return { accepted: false, reason: 'gone' }; },
    });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.log.info).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tells the user of an error only once the chain lists its agent', async () => {
    const chain = setup({ resolveListing: async () => { throw new Error('chain busy'); } });
    const store = setup({ joinRequests: async () => { throw new Error('store busy'); } });
    for (const { joiner } of [chain, store]) joiner.request(GRAPH);
    await firstAttempt();
    expect(chain.deps.log.info).not.toHaveBeenCalled();
    expect(String(chain.deps.log.debug.mock.calls[0])).toContain('chain busy');
    expect(String(store.deps.log.info.mock.calls[0])).toContain('store busy');
  });

  it('lets a subscription settle first, and is not put off by the same one coming again', async () => {
    const { deps, joiner } = setup();
    joiner.request(GRAPH);
    await advance(LISTED_MEMBER_JOIN_START_DELAY_MS - 1);
    joiner.request(GRAPH);
    expect(deps.isWaiting).not.toHaveBeenCalled();
    await advance(1);
    expect(deps.join).toHaveBeenCalledTimes(1);
  });

  it('starts over when the graph is subscribed again, but not during an attempt', async () => {
    let answer = (_proves: boolean) => {};
    const { deps, joiner } = setup({
      curatorPeerCandidates: vi.fn(async function* () { yield 'a'; }),
      provesCuratorNode: vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; })),
    });
    joiner.request(GRAPH);
    await firstAttempt();
    answer(false);
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS[0]!);
    joiner.request(GRAPH);
    expect(vi.getTimerCount()).toBe(0);
    answer(false);
    await advance(0);
    joiner.request(GRAPH);
    await firstAttempt();
    answer(false);
    await advance(0);
    expect(deps.curatorPeerCandidates.mock.calls.map(([, attempt]) => attempt)).toEqual([0, 1, 0]);
    expect(deps.log.info, 'told once, although it started over').toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('works on a few graphs at a time and leaves none out', async () => {
    let running = 0;
    let most = 0;
    const { deps, joiner } = setup({
      join: vi.fn(async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 100));
        running -= 1;
        return { accepted: true as const };
      }),
    });
    for (let index = 0; index < 7; index += 1) joiner.request(`${GRAPH}-${index}`);
    await firstAttempt();
    await advance(1_000);
    expect(deps.join).toHaveBeenCalledTimes(7);
    expect(most).toBe(LISTED_MEMBER_JOIN_MAX_CONCURRENT);
  });

  it('ends with the node: no retry, no queued graph, no request afterwards', async () => {
    const { deps, joiner, lifetime } = setup({ provesCuratorNode: async () => false });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(vi.getTimerCount()).toBe(1);
    lifetime.abort();
    expect(vi.getTimerCount()).toBe(0);
    joiner.request(GRAPH);
    await advance(3_600_000);
    expect(deps.resolveListing).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when the node stops during the search', async () => {
    const stopping = new AbortController();
    const join = vi.fn<ListedMemberJoinDeps['join']>(async () => ({ accepted: true }));
    const joiner = new ListedMemberJoiner({
      ...setup().deps,
      join,
      provesCuratorNode: async () => { stopping.abort(); return true; },
    }, stopping.signal);
    joiner.request(GRAPH);
    await firstAttempt();
    expect(join).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
