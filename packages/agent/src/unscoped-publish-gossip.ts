// SPDX-License-Identifier: Apache-2.0
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { GRAPH_KA_CONTENT_SCOPE_VERSION, SYSTEM_CONTEXT_GRAPHS, type Logger, type OperationContext } from '@origintrail-official/dkg-core';
import type { PublishResult } from '@origintrail-official/dkg-publisher';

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

/** Says in the log of the publishing node whether other nodes take its publish over from the message, and what to do if they don't. */
export function logPublishReach(
  log: Pick<Logger, 'info' | 'warn'>,
  ctx: OperationContext,
  chain: Pick<ChainAdapter, 'chainId'> | undefined,
  contextGraphId: string,
  result: Pick<PublishResult, 'contentScopeVersion' | 'subGraphName'>,
): void {
  if (result.contentScopeVersion === GRAPH_KA_CONTENT_SCOPE_VERSION
    || acceptsUnscopedPublishGossip(chain, { contextGraphId, subGraphName: result.subGraphName })) {
    log.info(ctx, 'Local publish complete, broadcasting to peers');
    return;
  }
  log.warn(ctx, `Other nodes may not receive the publish to "${contextGraphId}": the context graph is not registered on-chain. `
    + 'Register it before publishing, or share the triples, to reach them.');
}
