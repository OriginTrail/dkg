// SPDX-License-Identifier: Apache-2.0
import type { ChainAdapter } from '@origintrail-official/dkg-chain';

/**
 * Why an update of a Knowledge Asset is not applied in the context graph that
 * its message names, or `undefined` when the chain has the asset in that graph.
 * Without an answer from the chain it is not applied either; the regular sync
 * brings the new version later.
 */
export async function updateGraphMismatch(
  chain: Pick<ChainAdapter, 'getKAContextGraphId'>,
  resolveOnChainCgId: ((contextGraphId: string) => Promise<string | null>) | undefined,
  contextGraphId: string,
  kaId: bigint,
): Promise<string | undefined> {
  if (!chain.getKAContextGraphId || !resolveOnChainCgId) {
    return 'graph-scoped chain/context-graph binding views are unavailable';
  }
  try {
    const [bound, requested] = await Promise.all([
      chain.getKAContextGraphId(kaId),
      resolveOnChainCgId(contextGraphId),
    ]);
    if (requested !== null && bound > 0n && BigInt(requested) === bound) return undefined;
    return `context graph ${contextGraphId} resolves to ${requested ?? '(unknown)'}, `
      + `but chain binds kaId=${kaId} to ${bound}`;
  } catch (err) {
    return `unable to verify chain/context-graph binding for kaId=${kaId}: `
      + `${err instanceof Error ? err.message : String(err)}`;
  }
}
