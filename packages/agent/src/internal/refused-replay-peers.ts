// SPDX-License-Identifier: Apache-2.0

import { Rfc64PeerRefusedReplayErrorV1, Rfc64PublicCatalogTransportErrorV1 } from '../rfc64/public-catalog-transport-v1.js';

/**
 * Members that refused this node's last request for their catalog lists, per
 * agent and graph. Our own list of members lets us ask them, so the likely
 * reason is that theirs does not name this node yet. Kept only for a private
 * graph that this node joined, where the requests wait for them. A peer that our
 * own policy does not let us ask (most connected nodes are not in the graph) is
 * never one of them, and one that disconnects is dropped.
 */
interface GraphRefusals {
  /** The accepted policy that the requests were made under. Its digest does not cover the member list. */
  policyDigest?: string;
  /** A whole schedule of requests was made under that policy. */
  scheduleUsedUp: boolean;
  /** Each refusing member, and whether a whole schedule of requests has waited for it already. */
  readonly peers: Map<string, boolean>;
  /** Peers that refused or failed our last request, in any graph, joined or not; the oldest goes first. */
  readonly unanswered: Set<string>;
}

/** Per graph; a request goes to at most 64 peers. */
const MAX_UNANSWERED_PEERS = 256;

const refusalsByAgent = new WeakMap<object, Map<string, GraphRefusals>>();

/**
 * What the latest request to this peer came to; without an error it answered. A request that failed on the way,
 * by a timeout for example, says nothing new about the peer: what was noted before stays.
 */
export function noteReplayAnswer(agent: object, contextGraphId: string, peerId: string, joined: boolean, error?: unknown): void {
  const refused = error instanceof Rfc64PeerRefusedReplayErrorV1;
  const notAllowedByUs = !refused && error instanceof Rfc64PublicCatalogTransportErrorV1
    && error.code === 'catalog-transport-policy-denied';
  const answeredOrOut = error === undefined || notAllowedByUs;
  const graph = answeredOrOut ? refusalsByAgent.get(agent)?.get(contextGraphId) : refusalsOf(agent, contextGraphId);
  if (answeredOrOut) graph?.unanswered.delete(peerId);
  else if (graph !== undefined) noteUnanswered(graph.unanswered, peerId);
  if (!joined || answeredOrOut) graph?.peers.delete(peerId);
  else if (refused && !graph?.peers.has(peerId)) graph?.peers.set(peerId, false);
}

/**
 * Requests under this policy are asked for. Another policy is a reason to wait for every member again. A changed
 * member list is not: it gets one round of requests at once, and then one with each pass.
 */
export function beginReplaySchedule(agent: object, contextGraphId: string, policyDigest: string): void {
  const graph = refusalsOf(agent, contextGraphId);
  if (graph.policyDigest === policyDigest) return;
  for (const peer of graph.peers.keys()) graph.peers.set(peer, false);
  graph.scheduleUsedUp = false;
  graph.policyDigest = policyDigest;
}

/**
 * Whether to ask again: a member refused, or nobody answered, and no whole
 * schedule has waited for that yet. A schedule for an earlier policy leaves it
 * to its successor.
 */
export function awaitsMembers(agent: object, contextGraphId: string, policyDigest: string, answered: boolean): boolean {
  const graph = refusalsByAgent.get(agent)?.get(contextGraphId);
  if (graph?.policyDigest !== policyDigest) return false;
  return (!answered && !graph.scheduleUsedUp) || [...graph.peers.values()].includes(false);
}

/** The schedule is used up: from now on each pass asks once, also members that still refuse. */
export function endReplaySchedule(agent: object, contextGraphId: string, policyDigest: string): void {
  const graph = refusalsByAgent.get(agent)?.get(contextGraphId);
  if (graph?.policyDigest !== policyDigest) return;
  graph.scheduleUsedUp = true;
  for (const peer of graph.peers.keys()) graph.peers.set(peer, true);
}

/** Whether the peer gave no answer to our last request; a new request is then the caller's. */
export function takeUnansweredPeer(agent: object, contextGraphId: string, peerId: string): boolean {
  return refusalsByAgent.get(agent)?.get(contextGraphId)?.unanswered.delete(peerId) === true;
}

/** The last connection to the peer closed. */
export function forgetRefusingPeer(agent: object, peerId: string): void {
  for (const { peers, unanswered } of refusalsByAgent.get(agent)?.values() ?? []) {
    peers.delete(peerId);
    unanswered.delete(peerId);
  }
}

/** This node no longer follows the graph. */
export function forgetReplayRefusals(agent: object, contextGraphId: string): void {
  refusalsByAgent.get(agent)?.delete(contextGraphId);
}

function noteUnanswered(unanswered: Set<string>, peerId: string): void {
  unanswered.delete(peerId);
  unanswered.add(peerId);
  if (unanswered.size > MAX_UNANSWERED_PEERS) unanswered.delete(unanswered.values().next().value!);
}

function refusalsOf(agent: object, contextGraphId: string): GraphRefusals {
  let graphs = refusalsByAgent.get(agent);
  if (graphs === undefined) refusalsByAgent.set(agent, graphs = new Map());
  let graph = graphs.get(contextGraphId);
  if (graph === undefined) graphs.set(contextGraphId, graph = { scheduleUsedUp: false, peers: new Map(), unanswered: new Set() });
  return graph;
}
