// SPDX-License-Identifier: Apache-2.0
import { whileVmPublishRuns } from '@origintrail-official/dkg-publisher';
import type { DKGAgent } from '../dkg-agent.js';
import type { OwnAsset } from '../sync/own-asset-records.js';

/**
 * Own assets with a version of another node, left as they were because this node was publishing them itself: by what that
 * publish counts as running under, the key of the asset's lifecycle lock or the asset's UAL.
 */
const leftByAgent = new WeakMap<DKGAgent, Map<string, OwnAsset>>();

/** Call this without a wait after seeing that the publish runs, or it can end in between and nobody comes back. */
export function leaveToOwnPublish(agent: DKGAgent, runsUnder: string, asset: OwnAsset): void {
  const left = leftByAgent.get(agent) ?? new Map<string, OwnAsset>();
  leftByAgent.set(agent, left.set(runsUnder, asset));
}

/**
 * For a publish that no longer counts as running: look again at the asset that was left to it. It can fail before it
 * sends anything, and then nothing else comes back to the asset. Does not keep the caller waiting. When another publish
 * of the asset still runs, the asset is left to that one.
 */
export function lookAgainAfter(agent: DKGAgent, ranUnder: string): void {
  const left = leftByAgent.get(agent);
  const asset = left?.get(ranUnder);
  if (!asset) return;
  left!.delete(ranUnder);
  agent['workLifetime'].track(agent.recordPublishesElsewhere([asset]));
}

/** Run a publish of this node that others see by the asset's lifecycle key, with the look back once it has ended. */
export async function whileOwnPublishRuns<T>(agent: DKGAgent, lifecycleKey: string, publish: () => Promise<T>): Promise<T> {
  try {
    return await whileVmPublishRuns(agent.publisher, lifecycleKey, publish);
  } finally {
    lookAgainAfter(agent, lifecycleKey);
  }
}
