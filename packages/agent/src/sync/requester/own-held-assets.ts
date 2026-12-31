// SPDX-License-Identifier: Apache-2.0
import type { KeepsContextGraphId } from '@origintrail-official/dkg-core';
import { ownsStoredGraph } from '../owned-graphs.js';
import type { ConfirmHeldAssetsCurrent } from './durable-data-holdings.js';
import type { ProveHeldAssets } from './held-assets-contracts.js';

/**
 * A peer may list assets whose graph another context graph on this node owns. That graph syncs
 * them, so for this one they count as settled: they are neither read, nor fetched, nor stored.
 */
export function proveOwnHeldAssets(prove: ProveHeldAssets, keeps: KeepsContextGraphId | undefined): ProveHeldAssets {
  return async (request, ...options) => {
    const own = request.descriptors.filter(copy => ownsStoredGraph(request.contextGraphId, copy.assertionGraph, keeps));
    if (own.length === request.descriptors.length) return prove(request, ...options);
    const proof = await prove({ ...request, descriptors: own }, ...options);
    if (proof === undefined) return undefined;
    const ownUals = new Set(own.map(copy => copy.ual));
    const settled = new Set(request.descriptors.map(copy => copy.ual).filter(ual => !ownUals.has(ual)));
    // Everything else the proof says is about own assets, and stays as it is.
    return {
      ...proof,
      held: { has: ual => settled.has(ual) || proof.held.has(ual), elsewhere: settled.size },
      retain: uals => proof.retain(new Set([...uals].filter(ual => !settled.has(ual)))),
    };
  };
}

/** The chain is asked about this context graph's own copies only. */
export function confirmOwnHeldAssets(
  confirm: ConfirmHeldAssetsCurrent, keeps: KeepsContextGraphId | undefined,
): ConfirmHeldAssetsCurrent {
  return (request, held, options) => confirm({
    ...request,
    descriptors: request.descriptors.filter(copy => ownsStoredGraph(request.contextGraphId, copy.assertionGraph, keeps)),
  }, held, options);
}
