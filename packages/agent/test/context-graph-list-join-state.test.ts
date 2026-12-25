import { describe, expect, it, vi } from 'vitest';
import { contextGraphDataUri } from '@origintrail-official/dkg-core';
import { DKGAgentBase } from '../src/dkg-agent-base.js';
import { ContextGraphResolveMethods } from '../src/dkg-agent-cg-resolve.js';
import { withCallerJoinStates } from '../src/internal/context-graph-authority/approved-member-metadata-pending.js';
import { Rfc64AuthorityReadCoordinatorV1 } from '../src/rfc64/authority-rpc-circuit-breaker-v1.js';

const CALLER = '0x1111111111111111111111111111111111111111';
const BUDGET_MS = DKGAgentBase.LIST_CONTEXT_GRAPHS_ROW_BUDGET_MS;
const CONCURRENCY = DKGAgentBase.LIST_CONTEXT_GRAPHS_ROW_CONCURRENCY;
const PENDING = 'approved-metadata-pending';
const APPROVED = { status: 'approved', requestGeneration: '1' };
type Row = { id: string; callerInvolved?: boolean; joinState?: string };
type RequestRead = (id: string, agent: string, options?: { signal?: AbortSignal }) => Promise<unknown>;

/** A node that holds an approval of the caller for every graph in `ids`, none with its member list yet. */
function listingHost(ids: readonly string[], privateIds: readonly string[], readRequest: RequestRead) {
  const policy = (id: string) => (privateIds.includes(id) ? 'private' : 'public');
  return {
    contextGraphMetaProjection: { listDeclaredContextGraphIds: async () => ids },
    subscribedContextGraphs: new Map(),
    wireIdToLocalCgId: new Map(),
    onChainContextGraphFacts: new Map(),
    rfc64AuthorityReadCoordinatorV1: new Rfc64AuthorityReadCoordinatorV1(),
    store: {
      query: async () => ({
        type: 'bindings',
        bindings: ids.map((id) => ({ ctxGraph: contextGraphDataUri(id), name: `"${id}"`, access: `"${policy(id)}"` })),
      }),
      listGraphsByPrefix: async () => [],
    },
    resolveFinalizedContextGraphAuthorityTargetsV1: async () => ({ kind: 'legacy-current' as const }),
    readLocalContextGraphRegistrationStatus: async () => 'registered',
    getContextGraphOnChainId: async () => undefined,
    getContextGraphCurator: async () => undefined,
    isPrivateContextGraph: async (id: string) => privateIds.includes(id),
    getCgMeta: async (id: string) => ({
      id, uri: contextGraphDataUri(id), declared: true, isSystem: false, name: id, accessPolicy: policy(id),
    }),
    curatorDidMatchesChecksumAgent: () => false,
    callerIsAllowlistedAgentParticipant: async () => false,
    localApprovedAgentByCG: new Map(ids.map((id) => [id, CALLER])),
    readRequesterJoinRequestState: vi.fn(readRequest),
    getOwnCgMetaFacts: async () => ({ allowedAgents: [], participantAgents: [], revokedAgents: [] }),
  };
}

type Host = ReturnType<typeof listingHost>;
type Listing = { rows: Row[]; cacheable?: boolean };
const LISTINGS: Array<[string, (host: Host) => Promise<Listing>]> = [
  ['default', (host) => (ContextGraphResolveMethods.prototype as any)
    .listContextGraphsUncached.call(host, CALLER, true)],
  ['projection', async (host) => ({
    rows: await (ContextGraphResolveMethods.prototype as any)
      .listContextGraphsFromProjection.call(host, { callerAgentAddress: CALLER }),
  })],
];

/** The listing's answer, or `undefined` while it still waits after `ms`. */
async function answerWithin(listing: Promise<Listing>, ms: number): Promise<Listing | undefined> {
  let answer: Listing | undefined;
  void listing.then((value) => { answer = value; }, () => undefined);
  await vi.advanceTimersByTimeAsync(ms);
  return answer;
}

describe.each(LISTINGS)('join states in the %s context graph listing', (name, list) => {
  it('does not wait for a store that does not answer', async () => {
    vi.useFakeTimers();
    try {
      const ids = Array.from({ length: CONCURRENCY * 3 }, (_, index) => `graph-${index}`);
      const signals: Array<AbortSignal | undefined> = [];
      const host = listingHost(ids, [], (_id, _agent, options) => {
        signals.push(options?.signal);
        return new Promise(() => {});
      });

      const answer = await answerWithin(list(host), BUDGET_MS + 50);

      expect(answer?.rows.map((row) => row.id).sort()).toEqual([...ids].sort());
      expect(answer!.rows.every((row) => row.callerInvolved === false && !('joinState' in row))).toBe(true);
      if (name === 'default') expect(answer!.cacheable).toBe(false);
      // One limit for the listing: the graphs that had no turn are not read after it.
      await vi.advanceTimersByTimeAsync(BUDGET_MS * 3);
      expect(signals).toHaveLength(CONCURRENCY);
      expect(signals.every((signal) => signal?.aborted)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('keeps the join states that were read in time', async () => {
    vi.useFakeTimers();
    try {
      const host = listingHost(['fast', 'slow'], [], (id) => (
        id === 'fast' ? Promise.resolve(APPROVED) : new Promise(() => {})
      ));

      const answer = await answerWithin(list(host), BUDGET_MS + 50);

      expect(answer?.rows.find((row) => row.id === 'fast')?.joinState).toBe(PENDING);
      expect(answer?.rows.find((row) => row.id === 'slow')).not.toHaveProperty('joinState');
      if (name === 'default') expect(answer!.cacheable).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('neither reads nor shows a private graph of which the caller is not a member', async () => {
    const host = listingHost(['open', 'secret'], ['secret'], async () => APPROVED);

    const { rows } = await list(host);

    expect(rows.map((row) => [row.id, row.joinState])).toEqual([['open', PENDING]]);
    expect(host.readRequesterJoinRequestState.mock.calls.map(([id]) => id)).toEqual(['open']);
  });

  it('gives every listing that arrives at the same moment its join states', async () => {
    const ids = Array.from({ length: CONCURRENCY + 1 }, (_, index) => `graph-${index}`);
    const host = listingHost(ids, [], async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return APPROVED;
    });

    const answers = await Promise.all([list(host), list(host), list(host)]);

    for (const { rows, cacheable } of answers) {
      expect(rows.map((row) => row.joinState)).toEqual(ids.map(() => PENDING));
      if (name === 'default') expect(cacheable).toBe(true);
    }
  });
});

describe('the time limit of the join states', () => {
  it('also holds for a store that works in this thread, where no timer can fire', async () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
      const host = listingHost(ids, [], async () => { now += 40; return APPROVED; });
      const memberLists = vi.spyOn(host, 'getOwnCgMetaFacts');
      const rows = ids.map((id) => ({ id, callerInvolved: false }));

      const result = await withCallerJoinStates(host, rows, CALLER, { timeoutMs: 100, concurrency: 1 });

      // The time ends during the first read of `c`: its second read and the graphs after it are left out.
      expect(host.readRequesterJoinRequestState).toHaveBeenCalledTimes(3);
      expect(memberLists).toHaveBeenCalledTimes(2);
      expect(result.rows.filter((row) => row.joinState).map((row) => row.id)).toEqual(['a', 'b']);
      expect(result.complete).toBe(false);
    } finally { clock.mockRestore(); }
  });

  it('is checked between the two reads of a single graph', async () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const host = listingHost(['a'], [], async () => { now += 120; return APPROVED; });
      const memberList = vi.spyOn(host, 'getOwnCgMetaFacts');
      const row = { id: 'a', callerInvolved: false };

      await expect(withCallerJoinStates(host, [row], CALLER, { timeoutMs: 100, concurrency: 1 }))
        .resolves.toEqual({ rows: [row], complete: false });
      expect(memberList).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });
});
