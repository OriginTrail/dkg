// SPDX-License-Identifier: Apache-2.0
import type { DKGAgent } from '@origintrail-official/dkg-agent';

type History = DKGAgent['assertion']['history'];

/** The history of an asset, for a caller that is about to change it. A share that has expired no longer holds its name. */
export async function historyForWrite(agent: DKGAgent, ...asset: Parameters<History>): ReturnType<History> {
  const history = await agent.assertion.history(...asset);
  return history?.state === 'promoted' && await agent.assertion.releaseExpiredShare(...asset)
    ? agent.assertion.history(...asset) : history;
}

/** For a create that brings content for a draft and finalizes it: wait while an earlier version is being published. */
export async function awaitOpenPublishOf(
  agent: DKGAgent, contextGraphId: string, name: string,
  prior: { readonly status?: string; readonly state?: string; readonly reservedUal?: string; readonly agentAddress: string },
  lane: { readonly subGraphName?: string; readonly agentAddress?: string },
): Promise<void> {
  if (!prior.reservedUal || (prior.status !== 'draft-open' && prior.state !== 'discarded')) return;
  await agent.waitForOpenPublish({ contextGraphId, name, agentAddress: prior.agentAddress, ...lane, kaUal: prior.reservedUal });
}
