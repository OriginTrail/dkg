// SPDX-License-Identifier: Apache-2.0
/** The one rule for a join request that goes on record, made by the user or by the node itself (#2862). */
import { describe, expect, it, vi } from 'vitest';
import { pendingJoinRequest, type JoinRequestBy } from '../src/requester-join-policy.js';
import type { RequesterJoinRequestState, RequesterJoinRequestSummary } from '../src/requester-join-state-record.js';

const generation = (digit: number) => `0x${String(digit).repeat(64)}`;
const REQUEST = { requestGeneration: generation(1), curatorPeerId: 'b', issuedAtMs: 1_000, sentAt: 2_000 };
const open = (over: Partial<RequesterJoinRequestState> = {}): RequesterJoinRequestState => ({
  requestGeneration: generation(1), status: 'pending', origin: 'automatic', curatorPeerId: 'a', issuedAtMs: 1_000, sentAt: 1_000, ...over,
});
/** Another agent, which the user picked third. */
const REQUESTS = [{ agentAddress: '0xother', ...open({ origin: 'manual', choice: 3 }) }] as unknown as RequesterJoinRequestSummary[];
const manual: JoinRequestBy = { kind: 'manual' };
const automatic = (isNext = true) => ({ kind: 'automatic' as const, isNext: vi.fn(() => isNext), isWanted: () => true });

describe('what goes on record for a join request', () => {
  it.each<[string, RequesterJoinRequestState | null]>([
    ['nothing', null],
    ['an open request, also of the same generation and with other nodes', open({ sentToPeerIds: ['a', 'c'] })],
    ['an approval', open({ status: 'approved', curatorAgentAddress: '0xcurator' })],
    ['a rejection of another one', open({ status: 'rejected', requestGeneration: generation(2) })],
  ])('the user\'s own replaces %s, and is their last choice', (_what, previous) => {
    expect(pendingJoinRequest(REQUEST, manual, previous, REQUESTS))
      .toEqual({ kind: 'pending', state: { ...REQUEST, status: 'pending', origin: 'manual', choice: 4 } });
  });

  it.each<[string, RequesterJoinRequestState | null, Partial<RequesterJoinRequestState>]>([
    ['a first one', null, { origin: 'automatic' }],
    ['its own again, at the same node', open({ curatorPeerId: 'b' }), { origin: 'automatic' }],
    ['its own at one more node', open(), { origin: 'automatic', sentToPeerIds: ['a', 'b'] }],
    ['its own at a node that had it', open({ sentToPeerIds: ['b', 'a'] }), { origin: 'automatic', sentToPeerIds: ['b', 'a'] }],
    ['the user\'s', open({ origin: 'manual', choice: 2 }), { origin: 'manual-retry', choice: 2, sentToPeerIds: ['a', 'b'] }],
    ['the user\'s once more', open({ origin: 'manual-retry', choice: 2, curatorPeerId: 'b' }), { origin: 'manual-retry', choice: 2 }],
    ['one of an earlier version, whose node is not known', open({ origin: 'manual', curatorPeerId: undefined }), { origin: 'manual-retry' }],
  ])('the node sends %s', (_what, previous, state) => {
    const by = automatic();
    const pending = pendingJoinRequest(REQUEST, by, previous, REQUESTS);
    expect(pending).toStrictEqual({ kind: 'pending', state: { ...REQUEST, status: 'pending', ...state } });
    expect(by.isNext.mock.calls).toEqual([[REQUESTS]]);
  });

  it('the node drops one that was decided, then one that no longer comes next, then one in place of an open request', () => {
    const other = generation(2);
    for (const status of ['approved', 'rejected'] as const) {
      for (const requestGeneration of [REQUEST.requestGeneration, other]) {
        expect(pendingJoinRequest(REQUEST, automatic(false), open({ status, requestGeneration }), REQUESTS)).toEqual({ kind: 'decided', status });
      }
    }
    expect(pendingJoinRequest(REQUEST, automatic(false), open({ requestGeneration: other }), REQUESTS)).toEqual({ kind: 'superseded' });
    expect(pendingJoinRequest(REQUEST, automatic(false), null, REQUESTS)).toEqual({ kind: 'superseded' });
    expect(pendingJoinRequest(REQUEST, automatic(), open({ requestGeneration: other }), REQUESTS)).toEqual({ kind: 'unrepeatable' });
  });
});
