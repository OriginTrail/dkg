// SPDX-License-Identifier: Apache-2.0
import { assertionLifecycleWriteLockKey } from '@origintrail-official/dkg-publisher';
import type { DKGAgent } from '../dkg-agent.js';
import type { OwnAsset } from '../sync/own-asset-records.js';

/** Own assets with a version of another node, left as they were because this node was publishing them itself. */
const leftByAgent = new WeakMap<DKGAgent, Map<string, OwnAsset>>();

/** Call this without a wait after seeing that the publish runs, or it can end in between and nobody comes back. */
export function leaveToOwnPublish(agent: DKGAgent, asset: OwnAsset): void {
  const left = leftByAgent.get(agent) ?? new Map<string, OwnAsset>();
  leftByAgent.set(agent, left.set(
    assertionLifecycleWriteLockKey(asset.contextGraphId, asset.name, asset.agentAddress, asset.subGraphName), asset));
}

/**
 * Run a publish of this node, and look again at what was left to it once it has ended: it can fail before it sends
 * anything, and then nothing else comes back to the asset. Does not keep the caller waiting. `publish` includes
 * whatever marks it as running. What is left to another publish by then is looked at when that one ends.
 */
export async function lookAgainAfter<T>(agent: DKGAgent, publish: () => Promise<T>): Promise<T> {
  try {
    return await publish();
  } finally {
    const left = leftByAgent.get(agent);
    leftByAgent.delete(agent);
    if (left) agent['workLifetime'].track(agent.recordPublishesElsewhere(left.values()));
  }
}
