// SPDX-License-Identifier: Apache-2.0
import {
  assertSafeIri, ENTITY_PRED_ALT, contextGraphDataUri, contextGraphMetaUri, contextGraphSubGraphUri,
  LEGACY_TRUST_LEVEL_PREDICATE, TRUST_LEVEL_PREDICATE, WORKSPACE_OWNER_PREDICATE,
} from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';

const DKG = 'http://dkg.io/ontology/';
/** A statement added by the local node is not evidence of an asset payload. */
export function publishedContentFilter(predicate: `?${string}`): string {
  return `FILTER(${predicate} NOT IN (<${TRUST_LEVEL_PREDICATE}>,
    <${LEGACY_TRUST_LEVEL_PREDICATE}>, <${WORKSPACE_OWNER_PREDICATE}>))`;
}
type Presence = 'unmarked' | 'present' | 'missing' | 'unknown';

export function legacyPublishedGraphs({ contextGraphId: id, onChainCgId, subGraphName }: {
  contextGraphId: string; onChainCgId: string; subGraphName?: string;
}): string[] {
  if (subGraphName) return [contextGraphSubGraphUri(id, subGraphName)];
  return [contextGraphDataUri(id), ...(onChainCgId ? [contextGraphDataUri(id, onChainCgId)] : [])];
}

/**
 * Before per-asset graphs, the status and the entity links can be in
 * different metadata partitions. A marker alone says nothing about the
 * statements. Check only this UAL's roots in its own published graphs.
 * This is a presence check, not a proof of the current chain root.
 */
export async function legacyPublishedPresence(store: TripleStore, asset: {
  contextGraphId: string; onChainCgId: string; ual: string; subGraphName?: string;
}): Promise<Presence> {
  const { contextGraphId: id, onChainCgId: onChain } = asset;
  const ual = assertSafeIri(asset.ual);
  const meta = [contextGraphMetaUri(id), ...(onChain ? [contextGraphMetaUri(id, onChain)] : [])];
  const data = legacyPublishedGraphs(asset);
  const union = (graphs: string[], pattern: string) => graphs.map(graph =>
    `{ GRAPH <${assertSafeIri(graph)}> { ${pattern} } }`).join(' UNION ');
  try {
    const marked = await store.query(`ASK { ${union(meta, `<${ual}> <${DKG}status> "confirmed"`)} }`,
      { source: 'agent.finalization.alreadyConfirmed' });
    if (marked.type !== 'boolean') return 'unknown';
    if (!marked.value) return 'unmarked';

    // Both the collapsed UAL and the token + partOf layout are in use.
    const links = union(meta, `{ <${ual}> ${ENTITY_PRED_ALT} ?root } UNION {
      ?token <${DKG}partOf> <${ual}> ; ${ENTITY_PRED_ALT} ?root
    }`);
    // Test membership and completeness in one store snapshot. During a
    // replacement the marker can survive deletion of the last entity link.
    const payload = union(data, `?root ?p ?o ${publishedContentFilter('?p')}`);
    const complete = await store.query(`ASK {
      FILTER EXISTS { ${links} }
      FILTER NOT EXISTS { { ${links} } FILTER NOT EXISTS { ${payload} } }
    }`, { source: 'agent.finalization.legacyPresence' });
    if (complete.type !== 'boolean') return 'unknown';
    return complete.value ? 'present' : 'missing';
  } catch {
    return 'unknown';
  }
}
