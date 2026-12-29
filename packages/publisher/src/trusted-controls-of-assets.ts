// SPDX-License-Identifier: Apache-2.0
import { assertSafeIri } from '@origintrail-official/dkg-core';
import { LOCAL_TRUSTED_KA_CONTROLS_GRAPH, type Quad, type QueryOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import { LOCAL_TRUSTED_KA_SIDECAR_PREDICATES, LOCAL_TRUSTED_KA_UAL_PREDICATE, controlEntryPicker, visibleControlRows } from './metadata.js';

/**
 * `readLocallyTrustedKnowledgeAssetControls` for several assets with one read of the store.
 * Each asset comes with its metadata rows; the caller bounds how many it names.
 */
export async function readLocallyTrustedControlsOfAssets(
  store: TripleStore,
  metaGraph: string,
  assets: ReadonlyMap<string, readonly Quad[]>,
  options: QueryOptions = {},
): Promise<Map<string, Quad[]>> {
  assertSafeIri(metaGraph);
  if (assets.size === 0) return new Map();
  const uals = [...assets.keys()].map((ual) => `<${assertSafeIri(ual)}>`).join(' ');
  const predicates = [...LOCAL_TRUSTED_KA_SIDECAR_PREDICATES].map((predicate) => `<${predicate}>`).join(' ');
  // Exact graph; the assets and the predicates are finite lists, so the store looks up each one.
  const result = await store.query(
    `SELECT ?ual ?entry ?predicate ?object WHERE { GRAPH <${LOCAL_TRUSTED_KA_CONTROLS_GRAPH}> { VALUES ?ual { ${uals} } ?entry <${LOCAL_TRUSTED_KA_UAL_PREDICATE}> ?ual . VALUES ?predicate { ${predicates} } ?entry ?predicate ?object } }`,
    options,
  );
  const rows = new Map<string, Array<Record<string, string>>>();
  if (result.type === 'bindings') for (const row of result.bindings) {
    const known = rows.get(row['ual'] ?? '');
    if (known) known.push(row);
    else rows.set(row['ual'] ?? '', [row]);
  }
  return new Map([...assets].map(([ual, metadata]) => {
    const pick = controlEntryPicker(metadata);
    return [ual, visibleControlRows(pick(rows.get(ual) ?? []), metaGraph, ual)];
  }));
}
