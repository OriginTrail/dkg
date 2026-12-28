// SPDX-License-Identifier: Apache-2.0
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { GRAPH_KA_CONTENT_SCOPE_VERSION, SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';

const isSystemGraph = (contextGraphId: string): boolean => (
  (Object.values(SYSTEM_CONTEXT_GRAPHS) as string[]).includes(contextGraphId)
);

/**
 * Whether publish gossip in the old format, without a graph scope, is stored.
 *
 * A graph that this node knows to be registered takes the graph-scoped format
 * only, which has to match the shared copy that this node holds. A graph
 * without a registration has only the old format, and so has a node without a
 * chain. The system graphs take it for announcements and agent profiles.
 */
export async function acceptsUnscopedPublishGossip(
  chain: Pick<ChainAdapter, 'chainId'> | undefined,
  contextGraphId: string,
  isKnownRegistered: ((contextGraphId: string) => Promise<boolean>) | undefined,
): Promise<boolean> {
  if (chain === undefined || chain.chainId === 'none' || isSystemGraph(contextGraphId)) return true;
  return await isKnownRegistered?.(contextGraphId) !== true;
}

/** What the publishing node logs before it sends a publish to its peers. */
export function publishReachMessage(
  contextGraphId: string,
  onChainId: string | undefined,
  result: { readonly contentScopeVersion?: number },
): string {
  const sending = 'Local publish complete, broadcasting to peers';
  if (onChainId !== undefined || result.contentScopeVersion === GRAPH_KA_CONTENT_SCOPE_VERSION || isSystemGraph(contextGraphId)) {
    return sending;
  }
  return `${sending}. This node doesn't know of a registration of "${contextGraphId}"; a node that knows of one doesn't take this publish over`;
}
