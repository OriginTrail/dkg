// SPDX-License-Identifier: Apache-2.0

import type { DKGAgent } from '../dkg-agent.js';
import type { Rfc64BackgroundWorkDispatcherV1 } from '../rfc64/background-work-dispatcher-v1.js';
import { takeUnansweredPeer } from './refused-replay-peers.js';

/** However often a peer asks or reconnects, it is asked back at most this often for one graph. */
export const ASK_BACK_INTERVAL_MS = 30_000;

/** When each peer was last asked back, per graph. A disconnect does not reset it. */
const askedBackByAgent = new WeakMap<object, Map<string, number>>();

/**
 * A peer asks this node for a private graph's catalog lists, and this node's
 * policy check admitted it. When the peer gave no answer to our own last
 * request, ask it again now. A node that comes back refuses requests until it
 * has accepted the graph's policy, and asks its peers right after that, so its
 * request says that it can answer now. Without this, our next request could
 * take minutes. A peer that answered is not asked again.
 */
export function askBackForLists(
  agent: DKGAgent,
  background: Rfc64BackgroundWorkDispatcherV1,
  contextGraphId: string,
  peerId: string,
): void {
  if (agent.readAcceptedRfc64CatalogAccessSnapshotV1(contextGraphId)?.policy.accessPolicy !== 1) return;
  let askedBack = askedBackByAgent.get(agent);
  if (askedBack === undefined) askedBackByAgent.set(agent, askedBack = new Map());
  const now = Date.now();
  for (const [key, atMs] of askedBack) if (now - atMs >= ASK_BACK_INTERVAL_MS) askedBack.delete(key);
  const key = `${contextGraphId}\0${peerId}`;
  if (askedBack.has(key) || !takeUnansweredPeer(agent, contextGraphId, peerId)) return;
  askedBack.set(key, now);
  background.scheduleKeyed(`catalog-ask-back\0${key}`, async (signal) => {
    if (agent.markRfc64CatalogReplayPeerPendingV1(contextGraphId, peerId) === null) return;
    await agent.continueRfc64CatalogHeadReplayRecoveryV1(contextGraphId, signal);
  });
}
