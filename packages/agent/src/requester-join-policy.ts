// SPDX-License-Identifier: Apache-2.0

/**
 * What decides about a node's own join requests (`requester-join-state-record.ts`
 * says how they are stored): which one the user stands by, who may decide one,
 * and whether one that the node makes by itself still goes on.
 */

import type { ApprovedJoinSubscription } from './context-graph-subscription-policy.js';
import type { RequesterJoinRequestState, RequesterJoinRequestSummary } from './requester-join-state-record.js';

/**
 * The request the user stands by: the last one they made by hand that no
 * curator rejected. Its agent is the graph's, also after an approval of a
 * request that the node sent by itself. A request of an earlier version has no
 * time and counts as the oldest; of two with the same time the first in
 * `requests` counts.
 */
export function joinRequestOfUser(
  requests: readonly RequesterJoinRequestSummary[],
): RequesterJoinRequestSummary | undefined {
  let last: RequesterJoinRequestSummary | undefined;
  for (const request of requests) {
    if (!request.agentChosenByUser || request.status === 'rejected') continue;
    if (last === undefined || (request.sentAt ?? 0) > (last.sentAt ?? 0)) last = request;
  }
  return last;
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
  | { readonly kind: 'rejected' }
  /** An approval nobody waits for: the node sent the request by itself, and the user has left the graph. */
  | { readonly kind: 'withdrawn' }
  /** Of another generation or curator, or decided otherwise before. */
  | { readonly kind: 'stale' };

/** Why a request that the node wanted to send by itself was not sent. */
export type AutomaticJoinRequestDropped =
  /** The curator decided on the one before it meanwhile. */
  | { readonly kind: 'decided'; readonly status: 'approved' | 'rejected' }
  /** The user sent a request of their own meanwhile, so this one is no longer the next. */
  | { readonly kind: 'superseded' };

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
