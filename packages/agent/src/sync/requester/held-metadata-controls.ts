// SPDX-License-Identifier: Apache-2.0
import { readLocallyTrustedKnowledgeAssetControls, projectGraphKnowledgeAssetReplayControls } from '@origintrail-official/dkg-publisher';
import type { Quad, QueryOptions, TripleStore } from '@origintrail-official/dkg-storage';

const ATTRIBUTION = 'http://www.w3.org/ns/prov#wasAttributedTo';

/**
 * Skip DATA only if a replay would retain the same trusted local controls.
 *
 * `acceptLocalAttribution` also takes the attribution that publish and
 * finalization store and a replay drops, but only beside trusted controls: they
 * always name a publisher peer, and readers use the attribution only without one.
 */
export async function heldMetadataControlsMatchReplay(
  store: TripleStore, metaGraph: string, ual: string,
  rows: readonly Pick<Quad, 'predicate' | 'object'>[], options: QueryOptions,
  acceptLocalAttribution = false,
): Promise<boolean> {
  const metadata = rows.map(row => ({ ...row, subject: ual, graph: metaGraph }));
  const trusted = await readLocallyTrustedKnowledgeAssetControls(store, metaGraph, ual, metadata, options);
  const canonical = (values: readonly Pick<Quad, 'predicate' | 'object'>[]) =>
    [...new Set(projectGraphKnowledgeAssetReplayControls(values)
      .map(row => JSON.stringify([row.predicate, row.object])))].sort();
  const compared = acceptLocalAttribution && trusted.length > 0
    ? metadata.filter(row => row.predicate !== ATTRIBUTION) : metadata;
  const stored = canonical(compared), expected = canonical(trusted);
  // Receiver-owned timestamps/provenance are intentionally outside this comparison.
  return stored.length === expected.length && stored.every((value, index) => value === expected[index]);
}
