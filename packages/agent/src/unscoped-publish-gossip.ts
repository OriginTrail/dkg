// SPDX-License-Identifier: Apache-2.0
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';

/**
 * Whether publish gossip in the old format, without a graph scope, is stored.
 *
 * The system graphs take it: announcements and agent profiles use it. So does a
 * node without a chain, which has no other format. Any other graph takes the
 * graph-scoped format, which is compared with the shared copy and the chain; a
 * publish that isn't on chain stays on the node that made it.
 */
export function acceptsUnscopedPublishGossip(
  chain: Pick<ChainAdapter, 'chainId'> | undefined,
  request: { readonly contextGraphId?: string; readonly subGraphName?: string },
): boolean {
  if (chain === undefined || chain.chainId === 'none') return true;
  return !request.subGraphName
    && (Object.values(SYSTEM_CONTEXT_GRAPHS) as string[]).includes(request.contextGraphId ?? '');
}
