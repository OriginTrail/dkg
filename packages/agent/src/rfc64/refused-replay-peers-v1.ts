// SPDX-License-Identifier: Apache-2.0

import { Rfc64PeerRefusedReplayErrorV1 } from './public-catalog-transport-v1.js';

/**
 * Members that refused this node's last request for their catalog lists, per
 * agent and graph. Our own list of members lets us ask them, so the likely
 * reason is that theirs does not name this node yet. A peer that we may not ask
 * (most connected nodes are not in the graph) does not count.
 */
const refusedByAgent = new WeakMap<object, Map<string, Set<string>>>();

/** What the latest request to this peer came to; without an error it answered. */
export function noteReplayAnswerV1(agent: object, contextGraphId: string, peerId: string, error?: unknown): void {
  let graphs = refusedByAgent.get(agent);
  const refused = graphs?.get(contextGraphId);
  if (!(error instanceof Rfc64PeerRefusedReplayErrorV1)) {
    refused?.delete(peerId);
    if (refused?.size === 0) graphs?.delete(contextGraphId);
    return;
  }
  if (refused !== undefined) {
    refused.add(peerId);
    return;
  }
  if (graphs === undefined) refusedByAgent.set(agent, graphs = new Map());
  graphs.set(contextGraphId, new Set([peerId]));
}

/** Whether a member that is still connected refused our latest request. */
export function connectedMemberRefusedReplayV1(
  agent: object, contextGraphId: string, connectedPeers: () => Iterable<{ toString(): string }>,
): boolean {
  const refused = refusedByAgent.get(agent)?.get(contextGraphId);
  if (refused === undefined) return false;
  for (const peer of connectedPeers()) if (refused.has(peer.toString())) return true;
  return false;
}
