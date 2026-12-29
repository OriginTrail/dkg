// SPDX-License-Identifier: Apache-2.0
import {
  assertSafeIri, ENTITY_PRED_ALT, contextGraphDataUri, contextGraphMetaUri, contextGraphSubGraphUri,
  sparqlString, validateSubGraphName, MemoryLayer, contextGraphLayerUriCandidates, createGraphKnowledgeAssetScope,
  LEGACY_TRUST_LEVEL_PREDICATE, TRUST_LEVEL_PREDICATE, WORKSPACE_OWNER_PREDICATE,
} from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { stripLiteral } from './dkg-agent-utils.js';
import type { TripleStore } from '@origintrail-official/dkg-storage';

const DKG = 'http://dkg.io/ontology/';
/** A statement added by the local node is not evidence of an asset payload. */
export function publishedContentFilter(predicate: `?${string}`): string {
  return `FILTER(${predicate} NOT IN (<${TRUST_LEVEL_PREDICATE}>,
    <${LEGACY_TRUST_LEVEL_PREDICATE}>, <${WORKSPACE_OWNER_PREDICATE}>))`;
}
type Presence =
  | { status: 'unknown' }
  | { status: 'unmarked' | 'missing'; allowShare: boolean }
  | { status: 'present'; allowShare: boolean; publishedGraphs: readonly string[] };

/** UALs without an author and number have no per-asset layer graph. */
export function legacyLayerGraphs({ contextGraphId, ual, subGraphName }: {
  contextGraphId: string; ual: string; subGraphName?: string;
}, layer: MemoryLayer.SharedWorkingMemory | MemoryLayer.VerifiableMemory): string[] {
  let scope: ReturnType<typeof createGraphKnowledgeAssetScope>;
  try {
    scope = createGraphKnowledgeAssetScope(ual, 1);
  } catch {
    return [];
  }
  return contextGraphLayerUriCandidates(
    contextGraphId, layer, ethers.getAddress(scope.agentAddress), scope.kaNumber, subGraphName,
  );
}

function legacyPublishedGraphs({ contextGraphId: id, onChainCgId, subGraphName, ual }: {
  contextGraphId: string; onChainCgId: string; subGraphName?: string; ual: string;
}): string[] {
  const replicas = subGraphName ? [contextGraphSubGraphUri(id, subGraphName)]
    : [contextGraphDataUri(id), ...(onChainCgId ? [contextGraphDataUri(id, onChainCgId)] : [])];
  return [...replicas, ...legacyLayerGraphs({ contextGraphId: id, ual, subGraphName }, MemoryLayer.VerifiableMemory)];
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
  const union = (graphs: string[], pattern: string) => graphs.map(graph =>
    `{ GRAPH <${assertSafeIri(graph)}> { ${pattern} } }`).join(' UNION ');
  try {
    const marker = union(meta, `<${ual}> <${DKG}status> "confirmed"`);
    const marked = await store.query(`ASK { ${marker} }`,
      { source: 'agent.finalization.alreadyConfirmed' });
    if (marked.type !== 'boolean') return { status: 'unknown' };
    if (!marked.value) return { status: 'unmarked', allowShare: true };
    // This fallback is only for an already marked legacy asset. A UAL
    // label cannot establish an authenticated graph-scoped namespace.
    const labels = union(meta, `<${ual}> <${DKG}subGraphName> ?name`);
    let subGraphName = asset.subGraphName;
    let namespaceGuard = '';
    if (subGraphName === undefined) {
      const names = await store.query(`SELECT DISTINCT ?name WHERE {
        ${labels}
      } LIMIT 2`, { source: 'agent.finalization.legacyNamespace' });
      if (names.type !== 'bindings' || names.bindings.length > 1) return { status: 'unknown' };
      if (names.bindings.length) {
        subGraphName = stripLiteral(names.bindings[0]!.name ?? '');
        if (!validateSubGraphName(subGraphName).valid) return { status: 'unknown' };
      }
      namespaceGuard = subGraphName === undefined
        ? `FILTER NOT EXISTS { ${labels} }`
        : `FILTER EXISTS { ${labels} }
           FILTER NOT EXISTS { { ${labels} } FILTER(STR(?name) != ${sparqlString(subGraphName)}) }`;
    }
    const allowShare = asset.subGraphName !== undefined || subGraphName === undefined;
    const data = legacyPublishedGraphs({ ...asset, subGraphName });

    // Both the collapsed UAL and the token + partOf layout are in use.
    const links = union(meta, `{ <${ual}> ${ENTITY_PRED_ALT} ?root } UNION {
      ?token <${DKG}partOf> <${ual}> ; ${ENTITY_PRED_ALT} ?root
    }`);
    // Test membership and completeness in one store snapshot. During a
    // replacement the marker can survive deletion of the last entity link.
    const payload = union(data, `?root ?p ?o ${publishedContentFilter('?p')}`);
    // Resolve the marker, effective namespace, membership and all roots
    // in one snapshot. No row means the earlier routing evidence changed.
    // A bound marker alone means the copy needs recovery.
    const result = await store.query(`SELECT ?marked ?complete WHERE {
      { ${marker} }
      ${namespaceGuard}
      BIND(1 AS ?marked)
      OPTIONAL {
        FILTER EXISTS { ${links} }
        FILTER NOT EXISTS { { ${links} } FILTER NOT EXISTS { ${payload} } }
        BIND(1 AS ?complete)
      }
    } LIMIT 1`, { source: 'agent.finalization.legacyPresence' });
    if (result.type !== 'bindings' || !result.bindings[0]?.marked) return { status: 'unknown' };
    // A surviving payload alone cannot prove membership after the last
    // entity link disappears. Leave the matching local share eligible
    // for full verification against the chain before requesting peers.
    return result.bindings[0].complete !== undefined
      ? { status: 'present', publishedGraphs: data, allowShare }
      : { status: 'missing', allowShare };
  } catch {
    return { status: 'unknown' };
  }
}
