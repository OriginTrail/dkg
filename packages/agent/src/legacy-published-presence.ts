// SPDX-License-Identifier: Apache-2.0
import {
  assertSafeIri, ENTITY_PRED_ALT, contextGraphDataUri, contextGraphMetaUri, contextGraphSubGraphUri,
  LEGACY_TRUST_LEVEL_PREDICATE, TRUST_LEVEL_PREDICATE, WORKSPACE_OWNER_PREDICATE,
} from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';

const DKG = 'http://dkg.io/ontology/';
/** A statement added by the local node is not evidence of an asset payload. */
export const PUBLISHED_CONTENT_FILTER = `FILTER(?p NOT IN (<${TRUST_LEVEL_PREDICATE}>,
  <${LEGACY_TRUST_LEVEL_PREDICATE}>, <${WORKSPACE_OWNER_PREDICATE}>))`;
type Presence = 'unmarked' | 'present' | 'missing' | 'unknown';

/**
 * Before per-asset graphs, the status and the entity links can be in
 * different metadata partitions. A marker alone says nothing about the
 * statements. Check only this UAL's roots in its own published graphs.
 * This is a presence check, not a proof of the current chain root.
 */
export async function legacyPublishedPresence(store: TripleStore, asset: {
  contextGraphId: string; onChainCgId: string; ual: string; subGraphName?: string;
}): Promise<Presence> {
  const { contextGraphId: id, onChainCgId: onChain, subGraphName } = asset;
  const ual = assertSafeIri(asset.ual);
  const meta = [contextGraphMetaUri(id), ...(onChain ? [contextGraphMetaUri(id, onChain)] : [])];
  const data = subGraphName ? [contextGraphSubGraphUri(id, subGraphName)]
    : [contextGraphDataUri(id), ...(onChain ? [contextGraphDataUri(id, onChain)] : [])];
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
    const roots = await store.query(`ASK { ${links} }`, { source: 'agent.finalization.legacyRoots' });
    if (roots.type !== 'boolean') return 'unknown';
    if (!roots.value) return 'missing';

    // ASK is insensitive to duplicate links. Keep the root correlated across
    // both data partitions without collecting or paging the member list.
    const payload = union(data, `?root ?p ?o ${PUBLISHED_CONTENT_FILTER}`);
    const missing = await store.query(`ASK { { ${links} } FILTER NOT EXISTS { ${payload} } }`,
      { source: 'agent.finalization.legacyPresence' });
    if (missing.type !== 'boolean') return 'unknown';
    return missing.value ? 'missing' : 'present';
  } catch {
    return 'unknown';
  }
}
