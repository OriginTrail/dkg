// SPDX-License-Identifier: Apache-2.0

/**
 * What decides about a node's own join requests (`requester-join-state-record.ts`
 * says how they are stored): which one the user stands by, who may decide one,
 * what the node does next by itself, and whether that still goes on.
 */

import type { ApprovedJoinSubscription } from './context-graph-subscription-policy.js';
import type { RequesterJoinRequestState, RequesterJoinRequestStatus, RequesterJoinRequestSummary } from './requester-join-state-record.js';

/**
 * The request the user stands by: the last one they made by hand that no
 * curator rejected. Its agent is the graph's, also after an approval of a
 * request that the node sent by itself. A request of an earlier version has no
 * `choice` and counts as the oldest; of two such the first in `requests` counts.
 */
export function joinRequestOfUser(
  requests: readonly RequesterJoinRequestSummary[],
): RequesterJoinRequestSummary | undefined {
  let last: RequesterJoinRequestSummary | undefined;
  for (const request of requests) {
    if (!request.agentChosenByUser || request.status === 'rejected') continue;
    if (last === undefined || (request.choice ?? 0) > (last.choice ?? 0)) last = request;
  }
  return last;
}

/** The `choice` of a request that the user makes now, given all of the node's requests for the graph. */
export function nextUserChoice(requests: readonly RequesterJoinRequestSummary[]): number {
  return 1 + Math.max(0, ...requests.map(({ choice }) => choice ?? 0));
}

/**
 * The least time a request gets before it is sent again, also when the graph is
 * subscribed again or the node restarts, and also when the user sent it. The
 * curator is told of it each time. It stays the same request, so a decision on
 * its way counts whichever time it was sent.
 */
export const LISTED_MEMBER_JOIN_DECISION_WAIT_MS = 60_000;

/** Why the node does not go on with the request that counts, for whoever tells its user. */
export interface JoinObstacle {
  /**
   * - `rejected`: the curator rejected it, and the member list names its agent.
   * - `unlisted`: the list does not name its agent.
   * - `key-elsewhere`: nor does this node hold that agent's key.
   * - `unrepeatable`: see {@link AutomaticJoinRequestDropped}.
   */
  readonly reason: 'rejected' | 'unlisted' | 'key-elsewhere' | 'unrepeatable';
  readonly agentAddress: string;
  readonly status: RequesterJoinRequestStatus;
}

/** What this node's own requests leave to do for a graph that lists some of its agents. */
export type NextJoinStep =
  /** `again`: it repeats a request that no curator decided on. */
  | { readonly kind: 'ask'; readonly agentAddress: string; readonly again: boolean }
  /** That request has not had its time yet. */
  | { readonly kind: 'wait'; readonly forMs: number }
  | { readonly kind: 'resume'; readonly agentAddress: string }
  /** Until the curator adds the agent that the user asked for, no other is asked for. */
  | ({ readonly kind: 'look-again' } & JoinObstacle)
  /** Only the user can go on. */
  | ({ readonly kind: 'stop' } & JoinObstacle);

/** What is left of the time a request gets for a decision. */
function decisionTimeLeft(sentAt: number | undefined): number {
  const elapsed = sentAt === undefined ? Infinity : Date.now() - sentAt;
  // A time that is still to come says nothing: the clock was set back. It must not hold the graph up until then.
  return elapsed < 0 ? 0 : Math.max(0, LISTED_MEMBER_JOIN_DECISION_WAIT_MS - elapsed);
}

/**
 * The one rule for what the node does by itself for a graph whose member list
 * names `listed`. What it chooses is asked again at the moment it takes effect.
 */
export function nextJoinStep(
  listed: readonly [string, ...string[]],
  requests: readonly RequesterJoinRequestSummary[],
  holdsKeyOf: (agentAddress: string) => boolean,
): NextJoinStep {
  const place = new Map(listed.map((address, index) => [address.toLowerCase(), index]));
  const placeOf = ({ agentAddress }: RequesterJoinRequestSummary) => place.get(agentAddress.toLowerCase()) ?? -1;
  const isListed = (request: RequesterJoinRequestSummary) => placeOf(request) !== -1;
  // Agents that are not listed first, then the list's order: it begins with the agent remembered for this graph.
  const byPlace = [...requests].sort((a, b) => placeOf(a) - placeOf(b));
  const ofListed = byPlace.filter(isListed);
  const ofUser = byPlace.filter(({ agentChosenByUser }) => agentChosenByUser);
  const firstWith = (status: RequesterJoinRequestStatus, among: readonly RequesterJoinRequestSummary[]) => (
    among.find((request) => request.status === status)
  );
  // The first of these says what comes next.
  const request = joinRequestOfUser(byPlace)
    ?? firstWith('approved', ofListed)
    // Once the curator rejected what the user asked for, only the user asks again, for whichever agent.
    ?? firstWith('rejected', ofUser)
    ?? firstWith('pending', ofListed)
    ?? firstWith('rejected', ofListed);
  if (request === undefined) return { kind: 'ask', agentAddress: listed[0], again: false };
  const { agentAddress, status } = request;
  if (!isListed(request)) {
    if (!holdsKeyOf(agentAddress)) return { kind: 'stop', reason: 'key-elsewhere', agentAddress, status };
    return { kind: status === 'rejected' ? 'stop' : 'look-again', reason: 'unlisted', agentAddress, status };
  }
  switch (status) {
    case 'approved':
      return { kind: 'resume', agentAddress };
    case 'pending': {
      const forMs = decisionTimeLeft(request.sentAt);
      return forMs > 0 ? { kind: 'wait', forMs } : { kind: 'ask', agentAddress, again: true };
    }
    case 'rejected':
      return { kind: 'stop', reason: 'rejected', agentAddress, status };
  }
}

/**
 * Whether this peer may decide the request: the one it is with, and while it is
 * open also the other nodes of the curator that the node sent it to.
 */
export function mayDecideJoinRequest(
  { status, curatorPeerId, sentToPeerIds }: Pick<RequesterJoinRequestState, 'status' | 'curatorPeerId' | 'sentToPeerIds'>,
  peerId: string,
): boolean {
  return peerId === curatorPeerId || (status === 'pending' && sentToPeerIds?.includes(peerId) === true);
}

/** What became of a curator's decision, judged and written under the lock of the request it names. */
export type RequesterJoinDecision =
  /** `subscription`: how the graph is subscribed with it, now and until that is done. */
  | { readonly kind: 'approved'; readonly subscription: ApprovedJoinSubscription }
  /** `isNew`: it was not rejected before, so nobody has been told. */
  | { readonly kind: 'rejected'; readonly isNew: boolean }
  /** An approval nobody waits for any more, of a request that the node sent (`approvedJoinSubscription`). */
  | { readonly kind: 'withdrawn' }
  /** Of another generation or curator, or decided otherwise before. */
  | { readonly kind: 'stale' };

/** The curator has decided on the request already, which the node learned meanwhile or from the answer to it. */
export interface JoinRequestDecided { readonly kind: 'decided'; readonly status: 'approved' | 'rejected' }

/** What the answer to a request says of an earlier decision on this very request. */
export type JoinRequestReplyOutcome =
  /** `status`: what is on record for it now. */
  | JoinRequestDecided
  /** The curator rejected it, and this node could not store that: it stays open here, is sent again, and told the same. */
  | { readonly kind: 'rejection-not-stored' };

/** Why a request that the node wanted to send by itself was not sent. */
export type AutomaticJoinRequestDropped =
  | JoinRequestDecided
  /** The user sent a request of their own meanwhile, so this one is no longer the next. */
  | { readonly kind: 'superseded' }
  /** It was the user's, and they have left the graph since. The node may have subscribed it by itself. */
  | { readonly kind: 'left' }
  /**
   * It is not the open request over again, which cannot be signed again as it
   * was: it has expired, an earlier version stored it, or the agent's
   * operational key has changed. The curator may have rejected that one without
   * this node knowing, so only the user asks anew.
   */
  | { readonly kind: 'unrepeatable' };

/** What came of sending a join request to the curator's node, or of holding its approval already. */
export interface JoinRequestDelivery {
  delivered: number;
  queued?: boolean;
  errors: string[];
  refusal?: string;
  /** Beside a refusal, when that tells of an earlier decision. */
  outcome?: JoinRequestReplyOutcome;
  alreadyMember?: boolean;
  autoApproved?: boolean;
  /** Not sent: the node holds the curator's approval, and fetches the graph's metadata. */
  approvedMetadataPending?: boolean;
  /** Beside any of that, for a request by hand: why it could not be stored that the user wants the graph again. */
  wishNotStored?: string;
}

/** The answer to a join request whose approval the node holds already, shaped as a delivery. */
export interface HeldJoinApprovalAnswer {
  readonly delivered: 0;
  readonly errors: string[];
  readonly alreadyMember: true;
  readonly approvedMetadataPending: true;
}
export const heldJoinApprovalAnswer = (): HeldJoinApprovalAnswer => (
  { delivered: 0, errors: [], alreadyMember: true, approvedMetadataPending: true }
);

/**
 * The one reading of a delivery for a request that the user makes. An approval that came before the refusal is
 * the answer, as when the node holds it before the request is sent. The graph's metadata can have arrived by then
 * too, so `isMetadataPending` is asked in that case.
 */
export async function manualJoinRequestResult(
  delivery: JoinRequestDelivery, isMetadataPending: () => Promise<boolean>,
): Promise<JoinRequestDelivery> {
  const { outcome } = delivery;
  if (outcome?.kind !== 'decided' || outcome.status !== 'approved') return delivery;
  return await isMetadataPending() ? heldJoinApprovalAnswer() : { delivered: 0, errors: [], alreadyMember: true };
}

/** What came of a request that the node wanted to send by itself. */
export type AutomaticJoinRequestResult =
  /** Nothing is left to send: the curator's node has it, or gets it as soon as it can be reached, or approved it before. */
  | { readonly kind: 'sent' }
  | AutomaticJoinRequestDropped
  | JoinRequestReplyOutcome
  | { readonly kind: 'failed'; readonly reason: string };

/** The one reading of a delivery for a request that the node sends by itself. */
export function automaticJoinRequestResult(delivery: JoinRequestDelivery): AutomaticJoinRequestResult {
  const { delivered, queued, alreadyMember, outcome, refusal, errors } = delivery;
  if (outcome !== undefined) return outcome;
  if (delivered > 0 || queued === true || alreadyMember === true) return { kind: 'sent' };
  return { kind: 'failed', reason: refusal ?? errors[0] ?? 'no reason given' };
}

/**
 * Whether what the node is about to do by itself (ask, or go on with an
 * approval) is still next, given all of its requests for the graph.
 */
export type IsNextJoinRequest = (requests: readonly RequesterJoinRequestSummary[]) => boolean;

/**
 * What a request that the node sends by itself is asked on its way, because
 * preparing and delivering it take a while. One that the user makes is asked
 * nothing.
 */
export interface AutomaticJoinRequest {
  /** Asked when it goes on record. */
  readonly isNext: IsNextJoinRequest;
  /** Asked right before it goes out: whether the graph still waits for it. */
  readonly isWanted: () => boolean;
}

/** A request about to go out, to `curatorPeerId`. */
export type OutgoingJoinRequest = Pick<RequesterJoinRequestState, 'requestGeneration' | 'issuedAtMs'>
  & { readonly curatorPeerId: string; readonly sentAt: number; readonly wantedSince: string };

/** What goes on record for a request. */
export interface PendingJoinRequest {
  readonly kind: 'pending';
  readonly state: RequesterJoinRequestState;
}

/**
 * The rule for a request that is about to go out, given the state it replaces and
 * all of the node's requests for the graph. `hasLeft`: whether the user has left
 * the graph since that state, as far as anybody knows. `Dropped` says why it may
 * not go on record: `never` for one that always does.
 */
export type JoinRequestRule<Dropped extends AutomaticJoinRequestDropped> = (
  request: OutgoingJoinRequest,
  previous: RequesterJoinRequestState | null,
  requests: readonly RequesterJoinRequestSummary[],
  hasLeft: boolean | undefined,
) => PendingJoinRequest | Dropped;

/**
 * What is on record again after `current` was not accepted: the state from before. Only once the node has begun to send
 * a request of the user's again, its approval goes by whether they have left the graph (`manual-retry`), however and
 * whenever that attempt ends. The peer it was meant for may not decide it, nor does it get more time.
 */
export function requestAfterFailedSend(
  previous: RequesterJoinRequestState, { origin, wantedSince }: Pick<RequesterJoinRequestState, 'origin' | 'wantedSince'>,
): RequesterJoinRequestState {
  if (origin !== 'manual-retry') return previous;
  return { ...previous, origin, ...(wantedSince === undefined ? {} : { wantedSince }) };
}

/** All peers that this request went to, with one more. Each of them may decide it. */
const sentAlsoTo = ({ sentToPeerIds, curatorPeerId }: RequesterJoinRequestState, peerId: string): readonly string[] => (
  [...new Set([...(sentToPeerIds ?? (curatorPeerId === undefined ? [] : [curatorPeerId])), peerId])]
);

/**
 * The same open request after `peerId` has rejected it and this could not be stored: that peer's notice of it still
 * counts, although the attempt is taken back.
 */
export function requestRejectedBy(request: RequesterJoinRequestState, peerId: string): RequesterJoinRequestState {
  return request.status !== 'pending' || mayDecideJoinRequest(request, peerId) ? request : { ...request, sentToPeerIds: sentAlsoTo(request, peerId) };
}

/** The user's own request replaces anything, and is their last choice of agent. */
export const manualJoinRequest: JoinRequestRule<never> = (request, _previous, requests) => (
  { kind: 'pending', state: { ...request, status: 'pending', origin: 'manual', choice: nextUserChoice(requests) } }
);

/**
 * One that the node sends by itself never replaces a decision, which may have
 * arrived while the request was prepared, nor an open request by another one,
 * and `isNext` has the last word, on what the user asked for until now. One of
 * the user's stays their choice of agent (`manual-retry`) from when they made it,
 * and is not sent again once they have left the graph. One that goes to one more
 * node of the curator stays with the others.
 */
export function automaticJoinRequest(isNext: IsNextJoinRequest): JoinRequestRule<AutomaticJoinRequestDropped> {
  return ({ wantedSince, ...request }, previous, requests, hasLeft) => {
    if (previous !== null && previous.status !== 'pending') return { kind: 'decided', status: previous.status };
    if (!isNext(requests)) return { kind: 'superseded' };
    const ofUser = previous !== null && previous.origin !== 'automatic';
    if (ofUser && hasLeft) return { kind: 'left' };
    if (previous !== null && previous.requestGeneration !== request.requestGeneration) return { kind: 'unrepeatable' };
    const sentToPeerIds = previous === null ? [] : sentAlsoTo(previous, request.curatorPeerId);
    return {
      kind: 'pending',
      state: {
        ...request,
        status: 'pending',
        ...(ofUser ? { origin: 'manual-retry', wantedSince: previous.wantedSince ?? wantedSince } : { origin: 'automatic' }),
        ...(sentToPeerIds.length > 1 ? { sentToPeerIds } : {}),
        ...(previous?.choice === undefined ? {} : { choice: previous.choice }),
      },
    };
  };
}
