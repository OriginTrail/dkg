// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ListedMemberJoiner,
  LISTED_MEMBER_JOIN_MAX_CONCURRENT,
  LISTED_MEMBER_JOIN_RETRY_DELAYS_MS,
  LISTED_MEMBER_JOIN_START_DELAY_MS,
  type ListedMemberJoinDeps,
  type ListedMemberResolution,
} from '../src/listed-member-join.js';

const GRAPH = '0x1111111111111111111111111111111111111111/notes';
const AGENT = '0x2222222222222222222222222222222222222222';
const CURATOR_NODE = '12D3KooWCuratorNode';

function setup(overrides: Partial<ListedMemberJoinDeps> = {}) {
  const lifetime = new AbortController();
  const deps = {
    isWaiting: vi.fn<ListedMemberJoinDeps['isWaiting']>(() => true),
    hasConfirmedMetadata: vi.fn<ListedMemberJoinDeps['hasConfirmedMetadata']>(async () => false),
    resolveListing: vi.fn<ListedMemberJoinDeps['resolveListing']>(async () => ({ kind: 'listed', agents: [AGENT] })),
    hasJoinRequest: vi.fn<ListedMemberJoinDeps['hasJoinRequest']>(async () => false),
    curatorPeerCandidates: vi.fn<ListedMemberJoinDeps['curatorPeerCandidates']>(
      async function* () { yield 'stranger'; yield CURATOR_NODE; yield 'never-reached'; },
    ),
    provesCuratorNode: vi.fn<ListedMemberJoinDeps['provesCuratorNode']>(async (peerId) => peerId === CURATOR_NODE),
    join: vi.fn<ListedMemberJoinDeps['join']>(async () => ({ accepted: true })),
    log: { info: vi.fn(), debug: vi.fn() },
    ...overrides,
  };
  const joiner = new ListedMemberJoiner(deps, lifetime.signal);
  return { deps, joiner, lifetime };
}

describe('ListedMemberJoiner', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  /** Let the attempts that are due run to their end. */
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const firstAttempt = () => advance(LISTED_MEMBER_JOIN_START_DELAY_MS);

  it('joins through the first peer that proves it is the curator\'s, once', async () => {
    const { deps, joiner } = setup();
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.provesCuratorNode.mock.calls.map(([peerId]) => peerId)).toEqual(['stranger', CURATOR_NODE]);
    expect(deps.join.mock.calls).toEqual([[GRAPH, AGENT, CURATOR_NODE]]);
    await advance(3_600_000);
    expect(deps.resolveListing).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never sends a request to a peer without a proof', async () => {
    const { deps, joiner } = setup({ provesCuratorNode: vi.fn(async () => false) });
    joiner.request(GRAPH);
    await firstAttempt();
    await advance(1_000_000);
    expect(deps.join).not.toHaveBeenCalled();
  });

  it('asks a peer that is suggested twice once per attempt', async () => {
    const provesCuratorNode = vi.fn(async () => false);
    const { joiner } = setup({
      provesCuratorNode,
      curatorPeerCandidates: async function* () { yield 'a'; yield 'a'; yield 'b'; },
    });
    joiner.request(GRAPH);
    await firstAttempt();
    expect(provesCuratorNode).toHaveBeenCalledTimes(2);
  });

  it.each<[string, Partial<ListedMemberJoinDeps>]>([
    ['the graph is not subscribed or has its metadata', { isWaiting: () => false }],
    ['the store already confirms the graph', { hasConfirmedMetadata: async () => true }],
    ['the rule does not apply to the graph', { resolveListing: async () => ({ kind: 'not-applicable' }) }],
    ['a join request exists already', { hasJoinRequest: async () => true }],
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
    ['the user joined by hand', { hasJoinRequest: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true) }],
  ])('sends nothing when %s during the search', async (_name, overrides) => {
    const { deps, joiner } = setup(overrides);
    joiner.request(GRAPH);
    await firstAttempt();
    expect(deps.provesCuratorNode).toHaveBeenCalled();
    expect(deps.join).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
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
    expect(vi.getTimerCount()).toBe(0);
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
    joiner.request(GRAPH);
    expect(vi.getTimerCount()).toBe(0);
    answer(false);
    await advance(LISTED_MEMBER_JOIN_RETRY_DELAYS_MS[0]!);
    answer(false);
    await advance(0);
    joiner.request(GRAPH);
    await firstAttempt();
    answer(false);
    await advance(0);
    expect(deps.curatorPeerCandidates.mock.calls.map(([, attempt]) => attempt)).toEqual([0, 1, 0]);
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
