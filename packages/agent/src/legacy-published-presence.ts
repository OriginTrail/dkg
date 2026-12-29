// SPDX-License-Identifier: Apache-2.0
import {
  assertSafeIri, DKG_ENTITY, DKG_ROOT_ENTITY_LEGACY, contextGraphDataUri, contextGraphMetaUri, contextGraphSubGraphUri,
  sparqlString, validateSubGraphName, MemoryLayer, contextGraphLayerUriCandidates, createGraphKnowledgeAssetScope,
  LEGACY_TRUST_LEVEL_PREDICATE, TRUST_LEVEL_PREDICATE, WORKSPACE_OWNER_PREDICATE,
} from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { stripLiteral } from './dkg-agent-utils.js';
import { computeFlatKCRootV10 } from '@origintrail-official/dkg-publisher';
import {
  EXACT_GRAPH_EXPORT_MAX_ROWS, EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES, isStoreResponseTooLargeError, type Quad, type TripleStore,
} from '@origintrail-official/dkg-storage';

const DKG = 'http://dkg.io/ontology/';
// The snapshot also includes commitments, member links and the stored anchor.
// Allow another bounded set of rows for those, with the same byte ceiling.
const MEMBER_SNAPSHOT_MAX_ROWS = 2 * EXACT_GRAPH_EXPORT_MAX_ROWS;
/** A statement added by the local node is not evidence of an asset payload. */
export function publishedContentFilter(predicate: `?${string}`): string {
  return `FILTER(${predicate} NOT IN (<${TRUST_LEVEL_PREDICATE}>,
    <${LEGACY_TRUST_LEVEL_PREDICATE}>, <${WORKSPACE_OWNER_PREDICATE}>))`;
}
type Presence =
  | { status: 'unknown' }
  // A legacy label alone can locate a replica but cannot authenticate
  // a promotion. An empty list allows a share without a replica to compare.
  | { status: 'unmarked' | 'missing' | 'present'; shareCheck?: { publishedGraphs: readonly string[] } };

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
  contextGraphId: string; onChainCgId: string; ual: string; subGraphName?: string; merkleRoot?: Uint8Array;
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
    if (!marked.value) return { status: 'unmarked', shareCheck: { publishedGraphs: [] } };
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
    // Blazegraph expands property paths to UNION. Nesting that UNION in
    // another graph alternative can fail during planning. Bind the two
    // accepted predicates explicitly and keep the alternatives flat.
    const entity = `VALUES ?entityPredicate { <${DKG_ROOT_ENTITY_LEGACY}> <${DKG_ENTITY}> }`;
    const memberLinks = (variable: '?root' | '?parent') => [
      union(meta, `${entity} <${ual}> ?entityPredicate ${variable}`),
      union(meta, `${entity} ?token <${DKG}partOf> <${ual}> ; ?entityPredicate ${variable}`),
    ].join(' UNION ');
    const links = memberLinks('?root');
    // A surviving token must still name its entity in the same graph as
    // partOf. Losing its link would otherwise shrink the set we check.
    const orphaned = union(meta, `?entry <${DKG}partOf> <${ual}> .
      FILTER NOT EXISTS { ?entry <${DKG_ENTITY}> ?named }
      FILTER NOT EXISTS { ?entry <${DKG_ROOT_ENTITY_LEGACY}> ?named }`);
    // Test membership and completeness in one store snapshot. During a
    // replacement the marker can survive deletion of the last entity link.
    const payload = union(data, `?root ?p ?o ${publishedContentFilter('?p')}`);
    // Resolve the marker, effective namespace, membership and all roots
    // in one snapshot. No row means the earlier routing evidence changed.
    // A bound marker alone means the copy needs recovery.
    const commitments = [
      union(meta, `<${ual}> <${DKG}privateMerkleRoot> ?priv`),
      union(meta, `${entity} ?member <${DKG}partOf> <${ual}> ; <${DKG}privateMerkleRoot> ?priv ; ?entityPredicate ?paired`),
    ].join(' UNION ');
    const result = await store.query(`SELECT ?marked ?complete ?hasPrivate WHERE {
      { ${marker} }
      ${namespaceGuard}
      BIND(1 AS ?marked)
      OPTIONAL { FILTER EXISTS { ${commitments} } BIND(1 AS ?hasPrivate) }
      OPTIONAL {
        FILTER EXISTS { ${links} }
        FILTER NOT EXISTS { ${orphaned} }
        FILTER NOT EXISTS { { ${links} } FILTER NOT EXISTS { ${payload} } }
        BIND(1 AS ?complete)
      }
    } LIMIT 1`, { source: 'agent.finalization.legacyPresence' });
    if (result.type !== 'bindings' || !result.bindings[0]?.marked) return { status: 'unknown' };
    // A surviving payload alone cannot prove membership after the last
    // entity link disappears. Leave the matching local share eligible
    // for full verification against the chain before requesting peers.
    let complete = result.bindings[0].complete !== undefined;
    if (!complete && result.bindings[0].hasPrivate !== undefined) {
      // Legacy metadata records a private root for mixed members too. Only
      // a verified whole collection can explain a missing public subject.
      const anchor = union(meta, `<${ual}> <${DKG}merkleRoot> ?stored`);
      // The publisher includes skolemized blank nodes in a root's public
      // statements. Select descendants by a full boundary, and project the
      // actual subject once even when metadata or replicas are duplicated.
      const children = union(data, `?child ?p ?o
        ${publishedContentFilter('?p')}
        FILTER(CONTAINS(STR(?child), "/.well-known/genid/"))`);
      // Older collections collapsed all commitments onto the UAL. Detect
      // token metadata independently so that losing a token's commitment
      // cannot silently switch the collection to the collapsed policy.
      const tokens = union(meta, `?entry <${DKG}partOf> <${ual}> . BIND(1 AS ?tokenLayout)`);
      const snapshot = await store.query(`SELECT DISTINCT ?root ?child ?p ?o ?paired ?priv ?stored ?tokenLayout ?orphan WHERE {
        FILTER EXISTS { ${marker} }
        ${namespaceGuard}
        { { ${links} } OPTIONAL { ${payload} } }
        UNION {
          { ${children} }
          { ${memberLinks('?parent')} }
          FILTER(STRSTARTS(STR(?child), CONCAT(STR(?parent), "/.well-known/genid/")))
        }
        UNION ${commitments}
        UNION ${anchor}
        UNION ${tokens}
        UNION { { ${orphaned} } BIND(1 AS ?orphan) }
      } LIMIT ${MEMBER_SNAPSHOT_MAX_ROWS + 1}`, {
        source: 'agent.finalization.legacyPrivateMembers', maxResponseBytes: EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES,
      }).catch(error => {
        if (isStoreResponseTooLargeError(error)) return null;
        throw error;
      });
      // Repeating an oversized read can never settle the ordinal. Let
      // normal verified recovery handle it, without trusting partial data.
      if (snapshot && snapshot.type !== 'bindings') return { status: 'unknown' };
      const verified = snapshot ? verifyPrivateMembers(snapshot.bindings, asset.merkleRoot) : false;
      if (verified === undefined) return { status: 'unknown' };
      complete = verified;
    }
    return {
      status: complete ? 'present' : 'missing',
      shareCheck: allowShare ? { publishedGraphs: complete ? data : [] } : undefined,
    };
  } catch {
    return { status: 'unknown' };
  }
}

/** Verify the whole collection without assigning ownership of a private commitment. */
function verifyPrivateMembers(rows: readonly Record<string, string>[], expected?: Uint8Array): boolean | undefined {
  if (!rows.length) return;
  if (rows.length > MEMBER_SNAPSHOT_MAX_ROWS) return false;
  const members = new Set<string>(), published = new Set<string>(), paired = new Set<string>();
  const privateRoots = new Set<string>(), anchors = new Set<string>();
  const quads: Quad[] = [];
  let tokenLayout = false;
  let bytes = 0;
  for (const row of rows) {
    for (const term of Object.values(row)) bytes += Buffer.byteLength(term);
    if (bytes > EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES) return false;
    if (row.orphan) return false;
    if (row.tokenLayout) {
      tokenLayout = true;
    } else if (row.root) {
      members.add(row.root);
      if (row.p && row.o) {
        published.add(row.root);
        quads.push({ subject: row.root, predicate: row.p, object: row.o, graph: '' });
      }
    } else if (row.child && row.p && row.o) {
      quads.push({ subject: row.child, predicate: row.p, object: row.o, graph: '' });
    } else if (row.priv || row.stored) {
      // Partition and label metadata can carry different local versions.
      // With a chain root, neither recorded version is authoritative.
      if (expected && row.stored) continue;
      const hex = stripLiteral(row.priv ?? row.stored!).replace(/^0x/i, '').toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(hex)) return row.priv ? false : undefined;
      (row.priv ? privateRoots : anchors).add('0x' + hex);
      if (row.paired) paired.add(row.paired);
    } else return;
  }
  if (!members.size || !privateRoots.size) return false;
  if (!expected && anchors.size !== 1) return;
  if (tokenLayout || paired.size) {
    // Distinct tokens can carry the same commitment. The publisher keeps
    // their associations even though the collection counts that root once.
    for (const subject of members) {
      if (!published.has(subject) && !paired.has(subject)) return false;
    }
  } else if (members.size - published.size > privateRoots.size) {
    // Without token associations, one commitment cannot account for
    // multiple absent subjects. Leave that ambiguity to verified recovery.
    return false;
  }
  // Local classification has only the recorded anchor. Reconciliation
  // supplies the actual chain root and cannot settle on an older version.
  const wanted = expected ? ethers.hexlify(expected) : [...anchors][0];
  if (!wanted) return;
  const computed = computeFlatKCRootV10(quads, [...privateRoots].map(root => ethers.getBytes(root)));
  return ethers.hexlify(computed) === wanted;
}
