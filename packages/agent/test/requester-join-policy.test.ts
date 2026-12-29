// SPDX-License-Identifier: Apache-2.0
/** The one rule for a join request that goes on record, made by the user or by the node itself (#2862). */
import { describe, expect, it, vi } from 'vitest';
import { joinRequestRefusal, type JoinRequestRefusal, type JoinRequestReply } from '../src/join-request-reply.js';
import {
  automaticJoinRequest, automaticJoinRequestResult, manualJoinRequest, manualJoinRequestResult, requestAfterFailedSend, requestRejectedBy,
  type AutomaticJoinRequestResult, type JoinRequestDelivery, type PendingJoinRequest,
} from '../src/requester-join-policy.js';
import { requesterJoinRequestSummary, type RequesterJoinRequestState } from '../src/requester-join-state-record.js';

const generation = (digit: number) => `0x${String(digit).repeat(64)}`;
const REQUEST = { requestGeneration: generation(1), curatorPeerId: 'b', issuedAtMs: 1_000, sentAt: 2_000, wantedSince: 'the last clear' };
const open = (over: Partial<RequesterJoinRequestState> = {}): RequesterJoinRequestState => ({
  requestGeneration: generation(1), status: 'pending', origin: 'automatic', curatorPeerId: 'a', issuedAtMs: 1_000, sentAt: 1_000, ...over,
});
/** Another agent, which the user picked third. */
const REQUESTS = [requesterJoinRequestSummary('0xother', open({ origin: 'manual', choice: 3 }))];
/** The user's again, of an earlier version: nobody knows whether they left the graph before, so it counts as wanted now. */
const RETRY = { origin: 'manual-retry', wantedSince: REQUEST.wantedSince } as const;
const automatic = (isNext = true) => automaticJoinRequest(() => isNext);

describe('what goes on record for a join request', () => {
  it.each<[string, RequesterJoinRequestState | null]>([
    ['nothing', null],
    ['an open request, also of the same generation and with other nodes', open({ sentToPeerIds: ['a', 'c'] })],
    ['an approval', open({ status: 'approved', curatorAgentAddress: '0xcurator' })],
    ['a rejection of another one', open({ status: 'rejected', requestGeneration: generation(2) })],
  ])('the user\'s own replaces %s, and is their last choice', (_what, previous) => {
    // Its type says that it always goes on record.
    const pending: PendingJoinRequest = manualJoinRequest(REQUEST, previous, REQUESTS, true);
    expect(pending)
      .toEqual({ kind: 'pending', state: { ...REQUEST, status: 'pending', origin: 'manual', choice: 4 } });
  });

  it.each<[string, RequesterJoinRequestState | null, Partial<RequesterJoinRequestState>]>([
    ['a first one', null, { origin: 'automatic' }],
    ['its own again, at the same node', open({ curatorPeerId: 'b' }), { origin: 'automatic' }],
    ['its own at one more node', open(), { origin: 'automatic', sentToPeerIds: ['a', 'b'] }],
    ['its own at a node that had it', open({ sentToPeerIds: ['b', 'a'] }), { origin: 'automatic', sentToPeerIds: ['b', 'a'] }],
    ['the user\'s', open({ origin: 'manual', choice: 2 }), { ...RETRY, choice: 2, sentToPeerIds: ['a', 'b'] }],
    ['the user\'s once more', open({ ...RETRY, choice: 2, curatorPeerId: 'b' }), { ...RETRY, choice: 2 }],
    ['the user\'s, from before their last clear', open({ origin: 'manual', wantedSince: 'an earlier clear', curatorPeerId: 'b' }),
      { origin: 'manual-retry', wantedSince: 'an earlier clear' }],
    ['one that an earlier version sent again', open({ origin: 'manual-retry', curatorPeerId: 'b' }), RETRY],
    ['one of an earlier version, whose node is not known', open({ origin: 'manual', curatorPeerId: undefined }), RETRY],
  ])('the node sends %s', (_what, previous, state) => {
    const isNext = vi.fn(() => true);
    const { wantedSince: _ofTheUsers, ...sent } = REQUEST;
    for (const hasLeft of [undefined, false]) {
      expect(automaticJoinRequest(isNext)(REQUEST, previous, REQUESTS, hasLeft))
        .toStrictEqual({ kind: 'pending', state: { ...sent, status: 'pending', ...state } });
    }
    expect(isNext.mock.calls).toEqual([[REQUESTS], [REQUESTS]]);
  });

  it('the node does not send one of the user\'s again once they have left the graph, whatever it is subscribed for', () => {
    for (const origin of ['manual', 'manual-retry'] as const) {
      expect(automatic()(REQUEST, open({ origin }), REQUESTS, true)).toEqual({ kind: 'left' });
      expect(automatic(false)(REQUEST, open({ origin }), REQUESTS, true)).toEqual({ kind: 'superseded' });
    }
    expect(automatic()(REQUEST, open(), REQUESTS, true)).toMatchObject({ kind: 'pending', state: { origin: 'automatic' } });
  });

  it.each<[string, RequesterJoinRequestState, Partial<RequesterJoinRequestState>]>([
    ['its own', open(), {}],
    ['the user\'s', open({ origin: 'manual', choice: 2 }), RETRY],
    ['the user\'s, from before their last clear', open({ origin: 'manual', wantedSince: 'an earlier clear' }), { origin: 'manual-retry' }],
    ['the user\'s once more', open({ ...RETRY, wantedSince: 'an earlier clear', sentToPeerIds: ['a', 'c'] }), {}],
    ['one that an earlier version sent again', open({ origin: 'manual-retry' }), RETRY],
  ])('leaves it as it was when the node could not send %s, but keeps that a leave counts', (_what, previous, kept) => {
    const sent = automatic()(REQUEST, previous, REQUESTS, false);
    if (sent.kind !== 'pending') throw new Error(sent.kind);
    expect(sent.state).toMatchObject({ sentToPeerIds: expect.arrayContaining(['b']), sentAt: 2_000 });
    expect(requestAfterFailedSend(previous, sent.state)).toStrictEqual({ ...previous, ...kept });
    // One that the user made in its place brings it back just as it was.
    expect(requestAfterFailedSend(previous, manualJoinRequest(REQUEST, previous, REQUESTS, false).state)).toBe(previous);
  });

  it.each<[string, RequesterJoinRequestState, readonly string[] | undefined]>([
    ['the only peer that it went to', open({ curatorPeerId: 'b' }), undefined],
    ['one of several', open({ curatorPeerId: 'a', sentToPeerIds: ['a', 'b'] }), ['a', 'b']],
    ['another peer', open({ curatorPeerId: 'a' }), ['a', 'b']],
    ['one more', open({ curatorPeerId: 'c', sentToPeerIds: ['a', 'c'] }), ['a', 'c', 'b']],
    ['another peer once it is decided', { ...open({ curatorPeerId: 'a' }), status: 'rejected' }, undefined],
  ])('an open request stays with all its peers, also the one whose rejection could not be stored: %s', (_which, request, sentToPeerIds) => {
    expect(requestRejectedBy(request, 'b')).toEqual({ ...request, ...(sentToPeerIds && { sentToPeerIds }) });
  });

  it('the node drops one that was decided, then one that no longer comes next, then one in place of an open request', () => {
    const other = generation(2);
    for (const status of ['approved', 'rejected'] as const) {
      for (const requestGeneration of [REQUEST.requestGeneration, other]) {
        expect(automatic(false)(REQUEST, open({ status, requestGeneration }), REQUESTS, undefined)).toEqual({ kind: 'decided', status });
      }
    }
    expect(automatic(false)(REQUEST, open({ requestGeneration: other }), REQUESTS, undefined)).toEqual({ kind: 'superseded' });
    expect(automatic(false)(REQUEST, null, REQUESTS, undefined)).toEqual({ kind: 'superseded' });
    expect(automatic()(REQUEST, open({ requestGeneration: other }), REQUESTS, undefined)).toEqual({ kind: 'unrepeatable' });
  });
});

describe('what a delivery means for a request that the node sends by itself', () => {
  const refused = { delivered: 0, errors: ['b: refused'], refusal: 'refused' };
  it.each<[string, JoinRequestDelivery, AutomaticJoinRequestResult]>([
    ['the curator\'s node took it', { delivered: 1, errors: [] }, { kind: 'sent' }],
    ['it waits for the curator\'s node', { delivered: 0, queued: true, errors: [] }, { kind: 'sent' }],
    ['the node holds the approval', { delivered: 0, errors: [], alreadyMember: true, approvedMetadataPending: true }, { kind: 'sent' }],
    ['the curator rejected this very request', { ...refused, outcome: { kind: 'decided', status: 'rejected' } }, { kind: 'decided', status: 'rejected' }],
    ['it rejected it, which could not be stored', { ...refused, outcome: { kind: 'rejection-not-stored' } }, { kind: 'rejection-not-stored' }],
    ['another node of the curator had approved it', { ...refused, outcome: { kind: 'decided', status: 'approved' } }, { kind: 'decided', status: 'approved' }],
    ['the curator\'s node refused it', refused, { kind: 'failed', reason: 'refused' }],
    ['the curator\'s node was out of reach', { delivered: 0, errors: ['b: dial failed', 'later'] }, { kind: 'failed', reason: 'b: dial failed' }],
    ['nobody said why', { delivered: 0, errors: [] }, { kind: 'failed', reason: 'no reason given' }],
  ])('%s', (_what, delivery, result) => {
    expect(automaticJoinRequestResult(delivery)).toEqual(result);
  });
});

describe('what a delivery says of a request that the user makes', () => {
  const refused = { delivered: 0, errors: ['b: already rejected'], refusal: 'already rejected' };

  it.each([[true, { approvedMetadataPending: true }], [false, {}]])('is the approval when that came before the refusal, with metadata pending: %s', async (isPending, more) => {
    expect(await manualJoinRequestResult({ ...refused, outcome: { kind: 'decided', status: 'approved' } }, async () => isPending))
      .toEqual({ delivered: 0, errors: [], alreadyMember: true, ...more });
  });

  it.each<[string, JoinRequestDelivery]>([
    ['the curator\'s node has it', { delivered: 1, errors: [] }],
    ['a refusal like any other', refused],
    ['a rejection', { ...refused, outcome: { kind: 'decided', status: 'rejected' } }],
    ['a rejection that could not be stored', { ...refused, outcome: { kind: 'rejection-not-stored' } }],
  ])('is itself otherwise: %s', async (_what, delivery) => {
    const isMetadataPending = vi.fn(async () => true);
    expect(await manualJoinRequestResult(delivery, isMetadataPending)).toBe(delivery);
    expect(isMetadataPending).not.toHaveBeenCalled();
  });
});

describe('what a refusal says of a join request', () => {
  it.each<[string, JoinRequestReply, JoinRequestRefusal]>([
    ['that names it', { error: 'already rejected', rejectedGeneration: 'a' }, { verdict: 'rejected', reason: 'already rejected' }],
    ['that names another one', { error: 'already rejected', rejectedGeneration: 'b' }, { verdict: 'refused', reason: 'already rejected' }],
    ['that names none, as earlier versions send it', { error: 'already rejected' }, { verdict: 'refused', reason: 'already rejected' }],
    ['with text to clean', { error: ' limit\n\treached ' }, { verdict: 'refused', reason: 'limit reached' }],
    ['without a reason', { rejectedGeneration: 'a' }, { verdict: 'rejected', reason: '' }],
    ['with something else for a reason', { error: { code: 7 }, rejectedGeneration: ['a'] }, { verdict: 'refused', reason: '' }],
  ])('%s', (_what, reply, refusal) => {
    expect(joinRequestRefusal({ ok: false, ...reply }, 'a')).toEqual(refusal);
  });
});
