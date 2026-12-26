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
}

const refusalsByAgent = new WeakMap<object, Map<string, GraphRefusals>>();

/**
 * What the latest request to this peer came to; without an error it answered. A request that failed on the way,
 * by a timeout for example, says nothing new about the peer: what was noted before stays.
 */
export function noteReplayAnswer(agent: object, contextGraphId: string, peerId: string, joined: boolean, error?: unknown): void {
  const refusals = refusalsByAgent.get(agent)?.get(contextGraphId);
  if (!joined || !(error instanceof Rfc64PeerRefusedReplayErrorV1)) {
    const notAllowedByUs = error instanceof Rfc64PublicCatalogTransportErrorV1 && error.code === 'catalog-transport-policy-denied';
    if (!joined || error === undefined || notAllowedByUs) refusals?.peers.delete(peerId);
    return;
  }
  const { peers } = refusals ?? refusalsOf(agent, contextGraphId);
  if (!peers.has(peerId)) peers.set(peerId, false);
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

/** The last connection to the peer closed. */
export function forgetRefusingPeer(agent: object, peerId: string): void {
  for (const { peers } of refusalsByAgent.get(agent)?.values() ?? []) peers.delete(peerId);
}

/** This node no longer follows the graph. */
export function forgetReplayRefusals(agent: object, contextGraphId: string): void {
  refusalsByAgent.get(agent)?.delete(contextGraphId);
}

function refusalsOf(agent: object, contextGraphId: string): GraphRefusals {
  let graphs = refusalsByAgent.get(agent);
  if (graphs === undefined) refusalsByAgent.set(agent, graphs = new Map());
  let graph = graphs.get(contextGraphId);
  if (graph === undefined) graphs.set(contextGraphId, graph = { scheduleUsedUp: false, peers: new Map() });
  return graph;
}
