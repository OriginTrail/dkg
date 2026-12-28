// SPDX-License-Identifier: Apache-2.0

/**
 * A node gets the same list again and again: every pull of a graph asks for it,
 * and a new version of a list mostly has the assets of the one before. An asset
 * that the store already holds as listed counts as applied without a write. To
 * write it once more changes nothing, and with large assets it keeps everything
 * else waiting that needs the node's turn for lists.
 */
import { canonicalizeAuthorSealStoreRoundTripRowV1 } from '@origintrail-official/dkg-core';
import { workspacePublicQuadsDigest } from '@origintrail-official/dkg-publisher';
import { quadsToNQuads, type Quad } from '@origintrail-official/dkg-storage';

import type { Rfc64SemanticTransitionPreimageV1 } from '../rfc64/catalog-semantic-authority-transition-v1.js';
import { readBackHoldsProjectionV1 } from '../rfc64/projection-store-read-back-v1.js';

type Rows = readonly Readonly<Quad>[];

/** Whether the rows of a seal, as a store returns them, are exactly the listed ones. */
export function holdsSealRowsV1(stored: Rows, listed: Rows): boolean {
  const canonical = (rows: Rows) => rows.map(row => quadsToNQuads([canonicalizeAuthorSealStoreRoundTripRowV1(row)])).sort().join('\n');
  return stored.length === listed.length && canonical(stored) === canonical(listed);
}

/**
 * How a listed asset counts as applied when `held` is exactly its content and
 * its seal, or undefined if it has to be written. The digest is that of what the
 * store holds, in the store's own spelling, as after a write.
 */
export function unchangedListedAssetV1<Evidence>(
  held: Readonly<Rfc64SemanticTransitionPreimageV1>,
  listed: Readonly<{
    projectionBytes: Uint8Array; projectionMetadata: Readonly<{ publicTripleCount: string }>;
    sealBinding: Readonly<{ sealRows: Rows }>; expectedEvidence: Evidence;
  }>,
): Readonly<{ swmGraph: string; publicQuadsDigest: string; evidence: Evidence }> | undefined {
  const { swmGraph, graphQuads, sealQuads } = held;
  if (graphQuads.length !== Number(listed.projectionMetadata.publicTripleCount)) return undefined;
  try {
    if (!holdsSealRowsV1(sealQuads, listed.sealBinding.sealRows) || !readBackHoldsProjectionV1(listed.projectionBytes, graphQuads)) return undefined;
  } catch {
    // Rows without a canonical form did not come from a list.
    return undefined;
  }
  return { swmGraph, publicQuadsDigest: workspacePublicQuadsDigest(graphQuads), evidence: listed.expectedEvidence };
}
