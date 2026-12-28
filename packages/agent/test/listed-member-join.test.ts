// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ListedMemberJoiner,
  LISTED_MEMBER_JOIN_MAX_CONCURRENT,
  LISTED_MEMBER_JOIN_RETRY_DELAYS_MS,
  LISTED_MEMBER_JOIN_SLOW_DELAY_MS,
  LISTED_MEMBER_JOIN_START_DELAY_MS,
  type ListedMemberJoinDeps,
  type ListedMemberResolution,
} from '../src/listed-member-join.js';
import { curatorPeerCandidates, type CuratorPeerDiscovery } from '../src/curator-peer-candidates.js';
import { LISTED_MEMBER_JOIN_DECISION_WAIT_MS, type AutomaticJoinRequestResult } from '../src/requester-join-policy.js';
import type { RequesterJoinRequestSummary } from '../src/requester-join-state-record.js';

const GRAPH = '0x1111111111111111111111111111111111111111/notes';
const AGENT = '0x2222222222222222222222222222222222222222';
const OTHER_AGENT = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
const SECOND_AGENT = '0x3333333333333333333333333333333333333333';
const CURATOR_NODE = '12D3KooWCuratorNode';

function setup(overrides: Partial<ListedMemberJoinDeps> = {}) {
  const lifetime = new AbortController();
  /** The node's own requests, as `join` records them; the curator decides through `decide`, the user asks through `ask`. */
  let requests: RequesterJoinRequestSummary[] = [];
  const deps = {
    isWaiting: vi.fn<ListedMemberJoinDeps['isWaiting']>(() => true),
    hasConfirmedMetadata: vi.fn<ListedMemberJoinDeps['hasConfirmedMetadata']>(async () => false),
    resolveListing: vi.fn<ListedMemberJoinDeps['resolveListing']>(async () => ({ kind: 'listed', agents: [AGENT] })),
    joinRequests: vi.fn<ListedMemberJoinDeps['joinRequests']>(async () => requests),
    holdsKeyOf: vi.fn<ListedMemberJoinDeps['holdsKeyOf']>(() => true),
    resumeApproval: vi.fn<ListedMemberJoinDeps['resumeApproval']>(
      async (graph, _agent, isNext): Promise<boolean> => isNext(await deps.joinRequests(graph)),
    ),
    curatorPeerCandidates: vi.fn<ListedMemberJoinDeps['curatorPeerCandidates']>(
      async function* () { yield 'stranger'; yield CURATOR_NODE; yield 'never-reached'; },
    ),
    provesCuratorNode: vi.fn<ListedMemberJoinDeps['provesCuratorNode']>(async (peerId) => peerId === CURATOR_NODE),
    join: vi.fn<ListedMemberJoinDeps['join']>(
      async (graph, agentAddress, _peerId, { isNext }): Promise<AutomaticJoinRequestResult> => {
        if (!isNext(await deps.joinRequests(graph))) return { kind: 'superseded' };
        requests = [{ agentAddress, status: 'pending', agentChosenByUser: false, sentAt: Date.now() }];
        return { kind: 'sent' };
      },
    ),
    log: { info: vi.fn(), debug: vi.fn() },
    ...overrides,
  };
  const joiner = new ListedMemberJoiner(deps, lifetime.signal);
  const decide = (status: RequesterJoinRequestSummary['status']) => { requests = requests.map((request) => ({ ...request, status })); };
  const ask = (agentAddress: string) => { requests = [...requests, { agentAddress, status: 'pending', agentChosenByUser: true, sentAt: Date.now() }]; };
  /** What went out, to whom. */
  const sent = () => deps.join.mock.calls.map(([graph, agentAddress, peerId]) => [graph, agentAddress, peerId]);
  /** The approvals it went on with. */
  const resumed = () => deps.resumeApproval.mock.calls.map(([graph, agentAddress]) => [graph, agentAddress]);
  return { deps, joiner, lifetime, decide, ask, sent, resumed };
}

describe('ListedMemberJoiner', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  /** Let the attempts that are due run to their end. */
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const firstAttempt = () => advance(LISTED_MEMBER_JOIN_START_DELAY_MS);
  /** `choice`: its place among the user's choices. Its time is the opposite, and must not count. */
  const byHand = (agentAddress: string, status: RequesterJoinRequestSummary['status'], choice?: number) => (
    { agentAddress, status, agentChosenByUser: true, ...(choice === undefined ? {} : { choice, sentAt: -choice }) }
  );
  const bySelf = (agentAddress: string, status: RequesterJoinRequestSummary['status'], sentAt = 0) => (
    { agentAddress, status, agentChosenByUser: false, sentAt }
  );

  it('joins through the first peer that proves it is the curator\'s, once', async () => {
    let waiting = true;
    const { deps, joiner, sent } = setup({ isWaiting: () => waiting });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.provesCuratorNode.mock.calls.map(([peerId]) => peerId)).toEqual(['stranger', CURATOR_NODE]);
    expect(sent()).toEqual([[GRAPH, AGENT, CURATOR_NODE]]);
    expect(deps.log.info.mock.calls.map(String)).toEqual([expect.stringContaining('sent its join request')]);
    waiting = false; // Approved, and the metadata arrived.
    await advance(3_600_000);
    expect(deps.resolveListing).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends its request again while the curator does not decide, but leaves each one its time', async () => {
    const { deps, joiner, decide, sent, resumed } = setup();
    joiner.request(GRAPH);
    await firstAttempt();
    await advance(LISTED_MEMBER_JOIN_DECISION_WAIT_MS - 1);
    expect(deps.join).toHaveBeenCalledTimes(1);
    expect(deps.resolveListing, 'nor is the chain read meanwhile').toHaveBeenCalledTimes(1);
    await advance(1);
    expect(sent()).toEqual([[GRAPH, AGENT, CURATOR_NODE], [GRAPH, AGENT, CURATOR_NODE]]);
    // Told once that the curator's node does not approve it, and rarely sent in the long run.
    await advance(86_400_000);
    expect(deps.log.info.mock.calls.map(String)).toEqual([
      expect.stringContaining('sent its join request'), expect.stringContaining('has not approved it'),
    ]);
    const count = deps.join.mock.calls.length;
    await advance(10 * LISTED_MEMBER_JOIN_SLOW_DELAY_MS);
    expect(deps.join).toHaveBeenCalledTimes(count + 10);
    decide('approved');
    await advance(LISTED_MEMBER_JOIN_SLOW_DELAY_MS);
    expect(deps.join).toHaveBeenCalledTimes(count + 10);
    expect(resumed()).toEqual([[GRAPH, AGENT]]);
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

  it('leaves it its time also when the user left the graph in between', async () => {
    let waiting = true;
    const { deps, joiner } = setup({ isWaiting: () => waiting });
    joiner.request(GRAPH);
    await firstAttempt();
    waiting = false;
    joiner.request(GRAPH);
    await firstAttempt();
    expect(vi.getTimerCount(), 'nothing is remembered of it here').toBe(0);
    waiting = true;
    joiner.request(GRAPH);
    await advance(LISTED_MEMBER_JOIN_DECISION_WAIT_MS - LISTED_MEMBER_JOIN_START_DELAY_MS - 1);
    expect(deps.join).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(deps.join).toHaveBeenCalledTimes(2);
  });

  it.each([['the node', false], ['the user', true]])(
    'leaves a request that %s sent before a restart the rest of its time', async (_name, agentChosenByUser) => {
      const { deps, joiner, sent } = setup({
        joinRequests: vi.fn(async () => [{ agentAddress: AGENT, status: 'pending' as const, agentChosenByUser, sentAt }]),
        join: vi.fn(async () => ({ kind: 'sent' as const })),
      });
      const sentAt = Date.now() - 20_000;
      joiner.request(GRAPH);
      await firstAttempt();
      expect(deps.joinRequests).toHaveBeenCalledTimes(1);
      expect(deps.curatorPeerCandidates).not.toHaveBeenCalled();
      expect(deps.log.info).not.toHaveBeenCalled();
      expect(String(deps.log.debug.mock.calls[0])).toContain('has just been sent. Next attempt in 37 s');
      await advance(LISTED_MEMBER_JOIN_DECISION_WAIT_MS - 20_000 - LISTED_MEMBER_JOIN_START_DELAY_MS - 1);
      expect(deps.joinRequests).toHaveBeenCalledTimes(1);
      await advance(1);
      expect(sent()).toEqual([[GRAPH, AGENT, CURATOR_NODE]]);
      expect(deps.curatorPeerCandidates.mock.calls.map(([, attempt]) => attempt), 'the wait is no attempt').toEqual([0]);
    },
  );

  it.each([
    ['still to come, as after the clock was set back', () => Date.now() + 3_600_000], ['not known', () => undefined],
  ])('does not wait for a request whose time is %s', async (_name, sentAt) => {
    const { deps, joiner } = setup({
      joinRequests: async () => [{ agentAddress: AGENT, status: 'pending', agentChosenByUser: false, sentAt: sentAt() }],
    });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.curatorPeerCandidates).toHaveBeenCalledTimes(1);
  });

  it('repeats the request of the user before one of its own, whichever agent is first on the list', async () => {
    const { joiner, sent } = setup({
      resolveListing: async () => ({ kind: 'listed', agents: [AGENT, OTHER_AGENT] }),
      joinRequests: async () => [
        { agentAddress: AGENT, status: 'pending', agentChosenByUser: false }, { agentAddress: OTHER_AGENT, status: 'pending', agentChosenByUser: true },
      ],
    });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(sent()).toEqual([[GRAPH, OTHER_AGENT, CURATOR_NODE]]);
  });

  it.each<[string, boolean, RequesterJoinRequestSummary[]]>([
    ['nothing changed', true, []],
    ['a request of its own for this agent is on record', true, [{ agentAddress: AGENT, status: 'pending', agentChosenByUser: false }]],
    ['the user asked for an agent that is not listed', false, [{ agentAddress: OTHER_AGENT, status: 'pending', agentChosenByUser: true }]],
    ['the user asked for another listed agent', false, [{ agentAddress: SECOND_AGENT, status: 'pending', agentChosenByUser: true }]],
    ['the user has just asked for this agent', false, [{ agentAddress: AGENT, status: 'pending', agentChosenByUser: true, sentAt: 0 }]],
    ['the curator rejected this agent', false, [{ agentAddress: AGENT, status: 'rejected', agentChosenByUser: false }]],
    ['the curator approved another listed agent', false, [{ agentAddress: SECOND_AGENT, status: 'approved', agentChosenByUser: true }]],
  ])('is asked for its choice again when the request is recorded: %s → %s', async (_name, stands, requests) => {
    vi.setSystemTime(0);
    const { deps, joiner } = setup({ resolveListing: async () => ({ kind: 'listed', agents: [AGENT, SECOND_AGENT] }) });
    joiner.request(GRAPH);
    await firstAttempt();
    const [, agentAddress, , { isNext }] = deps.join.mock.calls[0]!;
    expect(agentAddress).toBe(AGENT);
    expect(isNext(requests)).toBe(stands);
  });

  it('goes on with the listed agent the user asked for, and says so when no curator answers', async () => {
    const { deps, joiner } = setup({
      resolveListing: async () => ({ kind: 'listed', agents: [AGENT, OTHER_AGENT] }),
      joinRequests: async () => [{ agentAddress: OTHER_AGENT.toUpperCase().replace('0X', '0x'), status: 'pending', agentChosenByUser: true }],
      provesCuratorNode: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(false)
        .mockResolvedValue(true),
    });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(String(deps.log.info.mock.calls[0])).toContain('its join request waits for the curator');
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS[0]!);
    expect(deps.join.mock.calls.map(([, agent]) => agent.toLowerCase())).toEqual([OTHER_AGENT]);
  });

  it.each([['an agent on the list', AGENT], ['one that is not', OTHER_AGENT]])(
    'stops, and says how to ask again, when the curator rejected the user\'s request for %s', async (_name, agent) => {
      const { deps, joiner } = setup({ joinRequests: async () => [byHand(agent, 'rejected')] });
      joiner.request(GRAPH);
      await firstAttempt();
      expect(deps.log.info.mock.calls.map(String)).toEqual([expect.stringMatching(new RegExp(`rejected.*${AGENT}.*request-join`))]);
      expect(vi.getTimerCount()).toBe(0);
      expect(deps.curatorPeerCandidates).not.toHaveBeenCalled();
      expect(deps.resumeApproval).not.toHaveBeenCalled();
    },
  );

  it.each<[string, RequesterJoinRequestSummary[], string]>([
    ['asks for the agent the user asked for', [byHand(OTHER_AGENT, 'pending', 1)], 'asked to join'],
    ['does so after a request of its own for the listed one',
      [bySelf(AGENT, 'pending', 1), byHand(OTHER_AGENT, 'pending', 2)], 'asked to join'],
    ['does so after an approval of its own', [bySelf(AGENT, 'approved', 1), byHand(OTHER_AGENT, 'pending', 2)], 'asked to join'],
    ['goes on with the agent the user joined with', [byHand(OTHER_AGENT, 'approved', 1)], 'was approved for'],
  ])('%s once the curator adds it, and with no other until then', async (_name, requests, had) => {
    vi.setSystemTime(LISTED_MEMBER_JOIN_DECISION_WAIT_MS);
    for (const known of [requests, [...requests].reverse()]) {
      let agents: [string, ...string[]] = [AGENT];
      const { deps, joiner, sent, resumed } = setup({
        resolveListing: vi.fn(async () => ({ kind: 'listed' as const, agents })), joinRequests: async () => known,
      });
      joiner.request(GRAPH);
      await firstAttempt();
      await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0));
      expect(deps.resolveListing).toHaveBeenCalledTimes(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS.length + 1);
      await advance(24 * LISTED_MEMBER_JOIN_SLOW_DELAY_MS);
      expect(deps.resolveListing, 'rarely in the long run').toHaveBeenCalledTimes(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS.length + 1 + 24);
      expect(deps.curatorPeerCandidates).not.toHaveBeenCalled();
      expect(deps.resumeApproval).not.toHaveBeenCalled();
      const notice = `^Agent ${OTHER_AGENT} ${had} .* names agent ${AGENT}\\..*request-join.* goes on with agent ${OTHER_AGENT} once`;
      expect(deps.log.info.mock.calls.map(String), 'told once').toEqual([expect.stringMatching(new RegExp(notice))]);
      agents = [AGENT, OTHER_AGENT];
      await advance(LISTED_MEMBER_JOIN_SLOW_DELAY_MS);
      const approved = had === 'was approved for';
      expect(sent()).toEqual(approved ? [] : [[GRAPH, OTHER_AGENT, CURATOR_NODE]]);
      expect(resumed()).toEqual(approved ? [[GRAPH, OTHER_AGENT]] : []);
    }
  });

  // Such an agent is never among the listed ones, also when the curator has added it.
  it.each(['pending', 'approved', 'rejected'] as const)(
    'leaves it to the user when their request, which is %s, is for an agent that signs elsewhere', async (status) => {
      const { deps, joiner } = setup({
        joinRequests: async () => [byHand(OTHER_AGENT, status), bySelf(AGENT, 'pending')],
        holdsKeyOf: (agent) => agent !== OTHER_AGENT,
      });
      joiner.request(GRAPH);
      await firstAttempt();
      expect(deps.log.info.mock.calls.map(String)).toEqual([
        expect.stringMatching(new RegExp(`^Agent ${OTHER_AGENT} .*does not hold its key.*agent ${AGENT}.*request-join`)),
      ]);
      expect(vi.getTimerCount()).toBe(0);
      expect(deps.curatorPeerCandidates).not.toHaveBeenCalled();
      expect(deps.resumeApproval).not.toHaveBeenCalled();
    },
  );

  it('tells the user of each agent that they ask for and that is not listed', async () => {
    let requests = [byHand(OTHER_AGENT, 'pending', 1)];
    const { deps, joiner } = setup({ joinRequests: async () => requests });
    joiner.request(GRAPH);
    await firstAttempt();
    requests = [...requests, byHand(SECOND_AGENT, 'pending', 2)];
    await advance(LISTED_MEMBER_JOIN_SLOW_DELAY_MS);
    expect(deps.log.info.mock.calls.map(String))
      .toEqual([OTHER_AGENT, SECOND_AGENT].map((agent) => expect.stringContaining(`Agent ${agent} asked to join`)));
  });

  it('goes on with an approval whose metadata has not arrived, without asking for a new one', async () => {
    const { deps, joiner, resumed } = setup({ joinRequests: async () => [{ agentAddress: AGENT, status: 'approved', agentChosenByUser: true }] });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(resumed()).toEqual([[GRAPH, AGENT]]);
    expect(deps.curatorPeerCandidates).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['pending', 'approved', 'rejected'] as const)(
    'asks for the agent on the list although the node\'s own request for one that left it is %s', async (status) => {
      const { deps, joiner, sent } = setup({
        joinRequests: async () => [{ agentAddress: OTHER_AGENT, status, agentChosenByUser: false }],
      });
      joiner.request(GRAPH);
      await firstAttempt();
      expect(deps.resumeApproval).not.toHaveBeenCalled();
      expect(sent()).toEqual([[GRAPH, AGENT, CURATOR_NODE]]);
    },
  );

  it.each<[string, RequesterJoinRequestSummary[], 'goes on with' | 'asks for' | 'leaves it to the user', string?]>([
    ['the approval of the agent that comes first on the list',
      [bySelf(SECOND_AGENT, 'approved'), bySelf(AGENT, 'approved')], 'goes on with', AGENT],
    ['the user\'s later request for an agent that is not listed, over an approval of the node\'s',
      [bySelf(AGENT, 'approved', 1), byHand(OTHER_AGENT, 'pending', 2)], 'leaves it to the user'],
    ['such a request also when it is the older one',
      [bySelf(AGENT, 'approved', 2), byHand(OTHER_AGENT, 'pending', 1)], 'leaves it to the user'],
    ['an approved one as well',
      [bySelf(AGENT, 'approved', 2), byHand(OTHER_AGENT, 'approved', 1)], 'leaves it to the user'],
    ['the user\'s request for another listed agent, over an approval of the node\'s',
      [bySelf(AGENT, 'approved', 2), byHand(SECOND_AGENT, 'pending', 1)], 'asks for', SECOND_AGENT],
    ['the approval of the agent the user asked for last',
      [byHand(AGENT, 'approved', 2), byHand(OTHER_AGENT, 'pending', 1)], 'goes on with', AGENT],
    ['also of the one that is further down the list',
      [byHand(AGENT, 'approved', 1), byHand(SECOND_AGENT, 'approved', 2)], 'goes on with', SECOND_AGENT],
    ['the last request of the user over an approval they asked for before',
      [byHand(AGENT, 'approved', 1), byHand(OTHER_AGENT, 'pending', 2)], 'leaves it to the user'],
    ['their last request for a listed agent over one for another agent',
      [byHand(OTHER_AGENT, 'pending', 1), byHand(AGENT, 'pending', 2)], 'asks for', AGENT],
    ['a request without a time as the oldest',
      [byHand(OTHER_AGENT, 'pending'), byHand(AGENT, 'approved', 1)], 'goes on with', AGENT],
    ['of two requests without a time the one for the agent that is not listed',
      [byHand(AGENT, 'approved'), byHand(OTHER_AGENT, 'pending')], 'leaves it to the user'],
    ['an approval of the node\'s once the curator rejected the user\'s request',
      [bySelf(AGENT, 'approved', 1), byHand(OTHER_AGENT, 'rejected', 2)], 'goes on with', AGENT],
    ['the same when that was for a listed agent',
      [bySelf(SECOND_AGENT, 'approved', 1), byHand(AGENT, 'rejected', 2)], 'goes on with', SECOND_AGENT],
    ['but asks for nobody after such a rejection',
      [bySelf(AGENT, 'pending', 1), byHand(OTHER_AGENT, 'rejected', 2)], 'leaves it to the user'],
  ])('takes %s', async (_name, requests, does, agent) => {
    for (const known of [requests, [...requests].reverse()]) {
      const { deps, joiner, sent, resumed } = setup({
        resolveListing: async () => ({ kind: 'listed', agents: [AGENT, SECOND_AGENT] }), joinRequests: async () => known,
      });
      joiner.request(GRAPH);
      await firstAttempt();
      expect(resumed()).toEqual(does === 'goes on with' ? [[GRAPH, agent]] : []);
      expect(sent()).toEqual(does === 'asks for' ? [[GRAPH, agent, CURATOR_NODE]] : []);
      expect(await deps.join.mock.results[0]?.value).toEqual(does === 'asks for' ? { kind: 'sent' } : undefined);
      const notices = deps.log.info.mock.calls.map(String).filter((message) => message.includes('To join with that agent'));
      expect(notices).toEqual(does === 'leaves it to the user' ? [expect.stringContaining(`Agent ${OTHER_AGENT} `)] : []);
    }
  });

  it.each([['first', [AGENT, SECOND_AGENT]], ['second', [SECOND_AGENT, AGENT]]] as const)(
    'asks for nobody else once the curator rejected the user\'s request for the agent that is %s on the list',
    async (_place, agents) => {
      const requests = [byHand(AGENT, 'rejected', 2), bySelf(SECOND_AGENT, 'pending', 1)];
      for (const known of [requests, [...requests].reverse()]) {
        const { deps, joiner } = setup({
          resolveListing: async () => ({ kind: 'listed', agents: [...agents] }), joinRequests: async () => known,
        });
        joiner.request(GRAPH);
        await firstAttempt();
        expect(deps.curatorPeerCandidates).not.toHaveBeenCalled();
        expect(deps.log.info.mock.calls.map(String))
          .toEqual([expect.stringContaining(`rejected the join request of agent ${AGENT},`)]);
        expect(vi.getTimerCount()).toBe(0);
      }
    },
  );

  it('gives the graph to no agent whose approval no longer comes next, and goes by what the user asked for', async () => {
    let requests: RequesterJoinRequestSummary[] = [bySelf(AGENT, 'approved')];
    const { deps, joiner, resumed } = setup({ joinRequests: async () => requests });
    deps.resumeApproval.mockImplementationOnce(async (_graph, _agent, isNext) => {
      requests = [...requests, byHand(OTHER_AGENT, 'pending', Date.now())];
      return isNext(requests);
    });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.log.info).not.toHaveBeenCalled();
    expect(String(deps.log.debug.mock.calls[0])).toContain('join requests for it changed meanwhile');
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS[0]!);
    expect(resumed()).toEqual([[GRAPH, AGENT]]);
    expect(deps.log.info.mock.calls.map(String)).toEqual([expect.stringContaining(`Agent ${OTHER_AGENT} asked to join`)]);
  });

  it.each<{ planned: string; known: RequesterJoinRequestSummary[]; now: RequesterJoinRequestSummary[] }>([
    { planned: 'ask for the agent', known: [], now: [bySelf(AGENT, 'approved')] },
    { planned: 'go on with its approval', known: [bySelf(AGENT, 'approved')], now: [byHand(AGENT, 'pending')] },
  ])('does not $planned once something else comes next for the same agent', async ({ known, now }) => {
    const { deps, joiner } = setup({ joinRequests: async () => known });
    const judged: boolean[] = [];
    deps.join.mockImplementationOnce(async (_graph, _agent, _peer, { isNext }) => {
      judged.push(isNext(known), isNext(now));
      return { kind: 'superseded' };
    });
    deps.resumeApproval.mockImplementationOnce(async (_graph, _agent, isNext) => {
      judged.push(isNext(known), isNext(now));
      return false;
    });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(judged).toEqual([true, false]);
  });

  it.each([
    ['the user leaves the graph', 'asks'], ['the node stops', 'asks'],
    ['the user leaves the graph', 'goes on'], ['the node stops', 'goes on'],
  ])('takes back what it was about to do when %s while it %s', async (what, does) => {
    const requests = does === 'asks' ? [] : [bySelf(AGENT, 'approved')];
    let waiting = true;
    const { deps, joiner, lifetime } = setup({ isWaiting: () => waiting, joinRequests: async () => requests });
    const end = () => {
      if (what === 'the node stops') lifetime.abort();
      else waiting = false;
    };
    deps.resumeApproval.mockImplementation(async (_graph, _agent, isNext) => {
      expect.soft(isNext(requests)).toBe(true);
      end();
      return isNext(requests);
    });
    deps.join.mockImplementation(async (_graph, _agent, _peer, { isNext, isWanted }) => {
      expect.soft([isNext(requests), isWanted()]).toEqual([true, true]);
      end();
      return isNext(requests) || isWanted() ? { kind: 'sent' } : { kind: 'superseded' };
    });
    joiner.request(GRAPH);
    await firstAttempt();
    const [call] = does === 'asks' ? deps.join.mock.settledResults : deps.resumeApproval.mock.settledResults;
    expect(call).toEqual({ type: 'fulfilled', value: does === 'asks' ? { kind: 'superseded' } : false });
    expect(deps.log.info).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['rarely while it names no agent of this node', { reason: 'not on the list', unlisted: true as const }, 1],
    ['every ten minutes while it cannot be read', { reason: 'not readable' }, 6],
  ])('reads the chain %s', async (_when, listing, timesAnHour) => {
    const { deps, joiner } = setup({ resolveListing: vi.fn(async () => ({ kind: 'not-yet' as const, ...listing })) });
    joiner.request(GRAPH);
    await firstAttempt();
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0));
    expect(deps.resolveListing).toHaveBeenCalledTimes(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS.length + 1);
    await advance(24 * LISTED_MEMBER_JOIN_SLOW_DELAY_MS);
    expect(deps.resolveListing).toHaveBeenCalledTimes(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS.length + 1 + 24 * timesAnHour);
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

  it('reaches a curator beyond the peers that one attempt asks, in the next one', async () => {
    // Connected, and named by the directory: one attempt takes eight of them.
    const peers = Array.from({ length: 9 }, (_, index) => `peer-${index}`);
    const network: CuratorPeerDiscovery = {
      connectedPeers: () => peers,
      directoryPeers: async () => peers,
      refreshDirectory: async () => undefined,
      speaksProofProtocol: async () => true,
      dial: async () => false,
    };
    const { deps, joiner, sent } = setup({
      curatorPeerCandidates: vi.fn((_graph, attempt, signal) => curatorPeerCandidates(network, attempt, signal)),
      provesCuratorNode: vi.fn(async (peerId) => peerId === 'peer-8'),
    });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.provesCuratorNode.mock.calls.map(([peerId]) => peerId)).toEqual(peers.slice(0, 8));
    expect(sent()).toEqual([]);
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS[0]!);
    expect(sent()).toEqual([[GRAPH, AGENT, 'peer-8']]);
  });

  it('tells the user to ask anew, and stops, when their open request cannot be sent again', async () => {
    const { deps, joiner } = setup({ joinRequests: async () => [byHand(AGENT, 'pending', 1)] });
    deps.join.mockResolvedValue({ kind: 'unrepeatable' });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.join).toHaveBeenCalledTimes(1);
    expect(deps.log.info.mock.calls.map(String)).toEqual([
      expect.stringMatching(new RegExp(`^Agent ${AGENT} asked to join .*cannot send that request again.*ask anew.*request-join`)),
    ]);
    expect(deps.log.debug).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops, and tells the user nothing, when they have left the graph and only the node has subscribed it', async () => {
    const { deps, joiner } = setup({ joinRequests: async () => [byHand(AGENT, 'pending', 1)] });
    deps.join.mockResolvedValue({ kind: 'left' });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.join).toHaveBeenCalledTimes(1);
    expect(deps.log.info).not.toHaveBeenCalled();
    expect(deps.log.debug.mock.calls.map(String)).toEqual([expect.stringMatching(/its user has left it since they asked to join/u)]);
    expect(vi.getTimerCount()).toBe(0);
    // Until it is subscribed again.
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.join).toHaveBeenCalledTimes(2);
  });

  it.each([['the request is still held up', false], ['the attempt is just over', true]])(
    'looks again when the user subscribes the graph again while the attempt that found it left still runs: %s', async (_when, late) => {
      const { deps, joiner } = setup({ joinRequests: async () => [byHand(AGENT, 'pending', 1)] });
      let answer!: (result: AutomaticJoinRequestResult) => void;
      deps.join.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      deps.join.mockResolvedValue({ kind: 'sent' });
      if (late) deps.log.debug.mockImplementationOnce(() => { queueMicrotask(() => joiner.request(GRAPH)); });
      joiner.request(GRAPH);
      await firstAttempt();
      if (!late) joiner.request(GRAPH);
      answer({ kind: 'left' });
      await advance(LISTED_MEMBER_JOIN_START_DELAY_MS - 1);
      expect(deps.join).toHaveBeenCalledTimes(1);
      await advance(1);
      expect(deps.join, 'without another subscription').toHaveBeenCalledTimes(2);
    },
  );

  it('does not look again for a subscription from before the attempt that found the graph left', async () => {
    const { deps, joiner } = setup({ joinRequests: async () => [byHand(AGENT, 'pending', 1)] });
    deps.join.mockResolvedValue({ kind: 'left' });
    joiner.request(GRAPH);
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.join).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('goes on with an approval once, although that subscribes the graph again', async () => {
    const { deps, joiner } = setup({ joinRequests: async () => [byHand(AGENT, 'approved', 1)] });
    deps.resumeApproval.mockImplementation(async () => { joiner.request(GRAPH); return true; });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.resumeApproval).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says nothing of a request that was not sent because the curator decided meanwhile, and goes by the decision', async () => {
    let requests: RequesterJoinRequestSummary[] = [{ agentAddress: AGENT, status: 'pending', agentChosenByUser: false }];
    const { deps, joiner } = setup({
      joinRequests: async () => requests,
      join: vi.fn(async () => {
        requests = [{ agentAddress: AGENT, status: 'rejected', agentChosenByUser: false }];
        return { kind: 'decided' as const, status: 'rejected' as const };
      }),
    });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.log.info).not.toHaveBeenCalled();
    expect(String(deps.log.debug.mock.calls[0])).toContain('the curator rejected the request before this one');
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS[0]!);
    expect(deps.log.info.mock.calls.map(String)).toEqual([expect.stringContaining('rejected the join request')]);
    expect(deps.join).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends a request again whose rejection it could not store, and tells the user only once that is on record', async () => {
    let requests: RequesterJoinRequestSummary[] = [{ agentAddress: AGENT, status: 'pending', agentChosenByUser: false }];
    const { deps, joiner } = setup({
      joinRequests: async () => requests,
      join: vi.fn<ListedMemberJoinDeps['join']>()
        .mockResolvedValueOnce({ kind: 'rejection-not-stored' })
        .mockImplementationOnce(async () => {
          requests = [{ agentAddress: AGENT, status: 'rejected', agentChosenByUser: false }];
          return { kind: 'decided', status: 'rejected' };
        }),
    });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.log.info).not.toHaveBeenCalled();
    expect(String(deps.log.debug.mock.calls[0])).toContain('rejected its request, which this node could not store');
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS[0]!);
    expect(deps.join).toHaveBeenCalledTimes(2);
    expect(deps.log.info).not.toHaveBeenCalled();
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS[1]!);
    expect(deps.log.info.mock.calls.map(String)).toEqual([expect.stringContaining('rejected the join request')]);
    expect(deps.join).toHaveBeenCalledTimes(2);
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

  it('sends nothing when the user unsubscribed during the search', async () => {
    const { deps, joiner } = setup({ isWaiting: vi.fn().mockReturnValueOnce(true).mockReturnValue(false) });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.provesCuratorNode).toHaveBeenCalled();
    expect(deps.join).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['this agent, whose request gets its time', AGENT, []], ['an agent that is not listed', OTHER_AGENT, ['request-join']],
  ])('gives way without a warning when the user asked meanwhile for %s', async (_name, asked, said) => {
    let proves = (_answer: boolean) => {};
    const { deps, joiner, ask } = setup({
      curatorPeerCandidates: vi.fn(async function* () { yield CURATOR_NODE; }),
      provesCuratorNode: vi.fn(() => new Promise<boolean>((resolve) => { proves = resolve; })),
    });
    joiner.request(GRAPH);
    await firstAttempt();
    ask(asked);
    proves(true);
    await advance(0);
    await expect(deps.join.mock.results[0]!.value).resolves.toEqual({ kind: 'superseded' });
    expect(deps.log.info).not.toHaveBeenCalled();
    await advance(LISTED_MEMBER_JOIN_DECISION_WAIT_MS - 1);
    expect(deps.provesCuratorNode).toHaveBeenCalledTimes(1);
    expect(deps.log.info.mock.calls.map(String)).toEqual(said.map((text) => expect.stringContaining(text)));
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
      .mockResolvedValueOnce({ kind: 'failed', reason: 'busy' })
      .mockRejectedValueOnce(new Error('dial failed'))
      .mockResolvedValue({ kind: 'sent' });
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
      join: async () => { waiting = false; return { kind: 'failed', reason: 'gone' }; },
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
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS[1]! - 1);
    const attempts = () => deps.curatorPeerCandidates.mock.calls.map(([, attempt]) => attempt);
    expect(attempts()).toEqual([0, 1]);
    await advance(1);
    answer(false);
    await advance(0);
    joiner.request(GRAPH);
    await firstAttempt();
    answer(false);
    await advance(0);
    expect(attempts()).toEqual([0, 1, 2, 0]);
    expect(deps.log.info, 'told once, although it started over').toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('starts over only the graph that is subscribed again', async () => {
    const { deps, joiner } = setup({ provesCuratorNode: vi.fn(async () => false) });
    const other = `${GRAPH}-other`;
    for (const graph of [GRAPH, other]) joiner.request(graph);
    await firstAttempt();
    joiner.request(other);
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS[0]!);
    const attempts = (id: string) => deps.curatorPeerCandidates.mock.calls.filter(([graph]) => graph === id).map(([, attempt]) => attempt);
    expect(attempts(GRAPH)).toEqual([0, 1]);
    expect(attempts(other).slice(0, 2)).toEqual([0, 0]);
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
        return { kind: 'sent' as const };
      }),
    });
    for (let index = 0; index < 7; index += 1) joiner.request(`${GRAPH}-${index}`);
    await firstAttempt();
    await advance(1_000);
    expect(deps.join).toHaveBeenCalledTimes(7);
    expect(most).toBe(LISTED_MEMBER_JOIN_MAX_CONCURRENT);
  });

  it('goes on after its delays when the clock of the computer is set back', async () => {
    const { deps, joiner } = setup({ provesCuratorNode: vi.fn(async () => false) });
    joiner.request(GRAPH);
    await firstAttempt();
    vi.setSystemTime(Date.now() - 3_600_000);
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS[0]!);
    expect(deps.resolveListing).toHaveBeenCalledTimes(2);
  });

  it.each([['begins with the graph that waited for a slot', false], ['leaves it alone when the node has stopped', true]])(
    'when an attempt ends, %s', async (_what, stops) => {
      const answers: Array<() => void> = [];
      const { deps, joiner, lifetime } = setup({
        resolveListing: vi.fn(() => new Promise<ListedMemberResolution>((resolve) => {
          answers.push(() => resolve({ kind: 'listed', agents: [AGENT] }));
        })),
      });
      const graphs = Array.from({ length: LISTED_MEMBER_JOIN_MAX_CONCURRENT + 1 }, (_, index) => `${GRAPH}-${index}`);
      for (const graph of graphs) joiner.request(graph);
      await firstAttempt();
      const begun = () => deps.resolveListing.mock.calls.map(([graph]) => graph);
      const first = graphs.slice(0, LISTED_MEMBER_JOIN_MAX_CONCURRENT);
      expect(begun(), 'every slot is taken').toEqual(first);
      if (stops) lifetime.abort();
      for (const answer of answers.splice(0)) answer();
      await advance(stops ? LISTED_MEMBER_JOIN_SLOW_DELAY_MS : 0);
      expect(begun()).toEqual(stops ? first : graphs);
      expect(deps.join).toHaveBeenCalledTimes(stops ? 0 : LISTED_MEMBER_JOIN_MAX_CONCURRENT);
      if (stops) {
        expect(vi.getTimerCount()).toBe(0);
        expect([deps.log.info, deps.log.debug].flatMap(({ mock }) => mock.calls)).toEqual([]);
      }
    },
  );

  it('ends with the node: no retry and no request afterwards', async () => {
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
    const join = vi.fn<ListedMemberJoinDeps['join']>(async () => ({ kind: 'sent' }));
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
