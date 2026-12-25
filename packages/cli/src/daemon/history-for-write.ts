// SPDX-License-Identifier: Apache-2.0
import type { DKGAgent } from '@origintrail-official/dkg-agent';

type History = DKGAgent['assertion']['history'];

/** The history of an asset, for a caller that is about to change it. A share that has expired no longer holds its name. */
export async function historyForWrite(agent: DKGAgent, ...asset: Parameters<History>): ReturnType<History> {
  const history = await agent.assertion.history(...asset);
  return history?.state === 'promoted' && await agent.assertion.releaseExpiredShare(...asset)
    ? agent.assertion.history(...asset) : history;
}
