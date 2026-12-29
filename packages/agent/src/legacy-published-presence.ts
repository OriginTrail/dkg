// SPDX-License-Identifier: Apache-2.0
import {
  assertSafeIri, contextGraphDataUri, contextGraphMetaUri, contextGraphSubGraphUri,
  LEGACY_TRUST_LEVEL_PREDICATE, TRUST_LEVEL_PREDICATE, WORKSPACE_OWNER_PREDICATE,
} from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';

const DKG = 'http://dkg.io/ontology/';
const ROOT_LIMIT = 1024;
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
    const links = `{ <${ual}> <${DKG}rootEntity> ?root } UNION {
      ?token <${DKG}partOf> <${ual}> ; <${DKG}rootEntity> ?root
    }`;
    const result = await store.query(`SELECT DISTINCT ?root WHERE { ${union(meta, links)} } LIMIT ${ROOT_LIMIT + 1}`,
      { source: 'agent.finalization.legacyRoots' });
    if (result.type !== 'bindings' || result.bindings.length > ROOT_LIMIT) return 'unknown';
    if (!result.bindings.length) return 'missing';
    const roots = result.bindings.map(row => assertSafeIri(row.root!));
    for (let i = 0; i < roots.length; i += 64) {
      const batch = roots.slice(i, i + 64);
      const values = batch.map(root => `<${root}>`).join(' ');
      const payload = `?root ?p ?o FILTER(?p NOT IN (<${TRUST_LEVEL_PREDICATE}>,
        <${LEGACY_TRUST_LEVEL_PREDICATE}>, <${WORKSPACE_OWNER_PREDICATE}>))`;
      const held = await store.query(`SELECT DISTINCT ?root WHERE {
        VALUES ?root { ${values} } { ${union(data, payload)} }
      } LIMIT ${batch.length}`, { source: 'agent.finalization.legacyPresence' });
      if (held.type !== 'bindings') return 'unknown';
      const names = new Set(held.bindings.map(row => row.root));
      if (batch.some(root => !names.has(root))) return 'missing';
    }
    return 'present';
  } catch {
    return 'unknown';
  }
}
