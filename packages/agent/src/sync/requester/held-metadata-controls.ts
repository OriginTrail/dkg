// SPDX-License-Identifier: Apache-2.0
import { readLocallyTrustedControlsOfAssets, projectGraphKnowledgeAssetReplayControls } from '@origintrail-official/dkg-publisher';
import type { Quad, QueryOptions, TripleStore } from '@origintrail-official/dkg-storage';

const ATTRIBUTION = 'http://www.w3.org/ns/prov#wasAttributedTo';

/**
 * The assets whose DATA may be skipped: a replay would retain the same trusted local controls.
 * One read of the store for all assets of a chunk.
 *
 * `acceptLocalAttribution` also takes the attribution that publish and
 * finalization store and a replay drops, but only beside trusted controls: they
 * always name a publisher peer, and readers use the attribution only without one.
 */
export async function assetsWhoseControlsMatchReplay(
  store: TripleStore, metaGraph: string,
  rowsByAsset: ReadonlyMap<string, readonly Pick<Quad, 'predicate' | 'object'>[]>, options: QueryOptions,
  acceptLocalAttribution = false,
): Promise<Set<string>> {
  const metadata = new Map([...rowsByAsset].map(([ual, rows]) =>
    [ual, rows.map(row => ({ ...row, subject: ual, graph: metaGraph }))]));
  const trustedByAsset = await readLocallyTrustedControlsOfAssets(store, metaGraph, metadata, options);
  const canonical = (values: readonly Pick<Quad, 'predicate' | 'object'>[]) =>
    [...new Set(projectGraphKnowledgeAssetReplayControls(values)
      .map(row => JSON.stringify([row.predicate, row.object])))].sort();
  const matching = new Set<string>();
  for (const [ual, rows] of metadata) {
    const trusted = trustedByAsset.get(ual) ?? [];
    const compared = acceptLocalAttribution && trusted.length > 0
      ? rows.filter(row => row.predicate !== ATTRIBUTION) : rows;
    const stored = canonical(compared), expected = canonical(trusted);
    // Receiver-owned timestamps/provenance are intentionally outside this comparison.
    if (stored.length === expected.length && stored.every((value, index) => value === expected[index])) matching.add(ual);
  }
  return matching;
}
