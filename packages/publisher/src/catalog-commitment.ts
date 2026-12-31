// SPDX-License-Identifier: Apache-2.0
import { catalogCommittedLeaves, computeCatalogRoot } from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';

/** Publish and update price and sign the same graphless UTF-8 payload.
 * Keep wire order and duplicate lines even though the root deduplicates. */
export function buildCatalogCommitment(catalogQuads: readonly Quad[]) {
  const leaves = catalogCommittedLeaves(catalogQuads);
  const commitment = leaves.length > 0 ? computeCatalogRoot(leaves) : undefined;
  const nquads = leaves.map(t =>
    `<${t.subject}> <${t.predicate}> ${t.object.startsWith('"') ? t.object : `<${t.object}>`} .`,
  ).join('\n');
  return { commitment, nquads, byteSize: BigInt(new TextEncoder().encode(nquads).length) };
}
