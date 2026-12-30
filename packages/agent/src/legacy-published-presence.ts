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
type Asset = {
  contextGraphId: string; onChainCgId: string; ual: string; subGraphName?: string; merkleRoot?: Uint8Array;
};
export type OldShareCheck = { kind: 'verify' } | { kind: 'compare'; publishedGraphs: readonly string[] };
type Status = 'present' | 'missing' | 'unknown';
type Presence =
  | { status: 'unknown'; reason: string }
  | { status: 'unmarked'; share: { kind: 'verify' } }
  | { status: 'missing'; share: { kind: 'verify' } | { kind: 'skip' } }
  | { status: 'present'; share: Extract<OldShareCheck, { kind: 'compare' }> | { kind: 'skip' } };

function published(status: 'present' | 'missing', graphs: readonly string[], allowShare: boolean): Presence {
  if (!allowShare) return { status, share: { kind: 'skip' } };
  return status === 'present'
    ? { status, share: { kind: 'compare', publishedGraphs: graphs } }
    : { status, share: { kind: 'verify' } };
}

type Route = {
  status: 'marked'; data: string[]; meta: string[]; marker: string; namespaceGuard: string; allowShare: boolean;
};

function union(graphs: string[], pattern: string): string {
  return graphs.map(graph => `{ GRAPH <${assertSafeIri(graph)}> { ${pattern} } }`).join(' UNION ');
}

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

// Most older public assets link their subjects straight from the UAL.
// Discover the marker, namespace and completeness in a single snapshot.
// One missing subject wins over any number of intact subjects. Named
// replicas, tokens and private commitments need the full guarded read.
async function legacyRoute(store: TripleStore, asset: Asset): Promise<Route | Presence> {
  const { contextGraphId: id, onChainCgId: onChain, subGraphName: hint } = asset;
  const ual = assertSafeIri(asset.ual);
  const meta = [contextGraphMetaUri(id), ...(onChain ? [contextGraphMetaUri(id, onChain)] : [])];
  const data = legacyPublishedGraphs(asset);
  const graphs = (iris: string[]) => iris.map(iri => `<${assertSafeIri(iri)}>`).join(' ');
  // DISTINCT has four non-label outcomes and at most one valid label.
  // Six rows therefore suffice to detect ambiguity, even for large assets.
  const payload = `VALUES ?d { ${graphs(data)} } GRAPH ?d { ?root ?p ?o ${publishedContentFilter('?p')} }`;
  const discovery = await store.query(`SELECT DISTINCT ?fact ?name WHERE {
    VALUES ?g { ${graphs(meta)} }
    GRAPH ?g {
      { <${ual}> <${DKG}status> "confirmed" . BIND("marked" AS ?fact) }
      ${hint === undefined ? `UNION { <${ual}> <${DKG}subGraphName> ?name . BIND("label" AS ?fact) }` : ''}
      UNION { ?token <${DKG}partOf> <${ual}> . BIND("detail" AS ?fact) }
      UNION { <${ual}> <${DKG}privateMerkleRoot> ?priv . BIND("detail" AS ?fact) }
      UNION {
        VALUES ?entity { <${DKG_ROOT_ENTITY_LEGACY}> <${DKG_ENTITY}> }
        <${ual}> ?entity ?root .
        BIND(IF(EXISTS { ${payload} }, "held", "missing") AS ?fact)
      }
    }
  } LIMIT 6`, { source: 'agent.finalization.legacyRoute' });
  if (discovery.type !== 'bindings') return { status: 'unknown', reason: 'unexpected marker result' };
  const facts = new Set<string>();
  const names = new Set<string>();
  for (const row of discovery.bindings) {
    const fact = stripLiteral(row.fact ?? '');
    if (fact === 'label' && row.name !== undefined) names.add(row.name);
    else if (fact === 'marked' || fact === 'held' || fact === 'missing' || fact === 'detail') facts.add(fact);
    else return { status: 'unknown', reason: 'unrecognized presence result' };
  }
  if (!facts.has('marked') && discovery.bindings.length < 6) return { status: 'unmarked', share: { kind: 'verify' } };
  if (names.size > 1) return { status: 'unknown', reason: 'ambiguous legacy route' };
  const inferred = names.size ? stripLiteral([...names][0]!) : undefined;
  if (inferred !== undefined && !validateSubGraphName(inferred).valid) {
    return { status: 'unknown', reason: 'invalid legacy namespace' };
  }
  if (inferred === undefined && !facts.has('detail')) {
    return published(facts.has('held') && !facts.has('missing') ? 'present' : 'missing', data, true);
  }
  const marker = union(meta, `<${ual}> <${DKG}status> "confirmed"`);
  const labels = union(meta, `<${ual}> <${DKG}subGraphName> ?name`);
  const namespaceGuard = hint !== undefined ? '' : inferred === undefined
    ? `FILTER NOT EXISTS { ${labels} }`
    : `FILTER EXISTS { ${labels} }
       FILTER NOT EXISTS { { ${labels} } FILTER(STR(?name) != ${sparqlString(inferred)}) }`;
  return { status: 'marked', marker, meta, namespaceGuard, allowShare: hint !== undefined || inferred === undefined,
    data: inferred === undefined ? data : legacyPublishedGraphs({ ...asset, subGraphName: inferred }) };
}

function presencePatterns({ meta, data, marker, namespaceGuard }: Route, ual: string) {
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
  return { ual, marker, namespaceGuard, links, payload, memberLinks, commitments, orphaned };
}

/** A marker alone cannot settle an older asset. Check all linked subjects
 * and revalidate the routing evidence in the snapshot that decides it. */
export async function legacyPublishedPresence(store: TripleStore, asset: Asset): Promise<Presence> {
  let step = 'legacy route';
  try {
    const route = await legacyRoute(store, asset);
    if (route.status !== 'marked') return route;
    const { data, allowShare } = route;
    const { ual } = asset;
    step = 'published subjects';
    const patterns = presencePatterns(route, ual);
    const { marker, namespaceGuard, links, payload, commitments, orphaned } = patterns;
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
    if (result.type !== 'bindings' || !result.bindings[0]?.marked) {
      return { status: 'unknown', reason: 'marker or namespace changed' };
    }
    let status: Status = result.bindings[0].complete !== undefined ? 'present' : 'missing';
    if (status === 'missing' && result.bindings[0].hasPrivate !== undefined) {
      step = 'private member snapshot';
      const snapshot = await readPrivateSnapshot(store, route, patterns);
      step = 'private member verification';
      status = snapshot.kind === 'complete' ? verifyPrivateMembers(snapshot, asset.merkleRoot) : snapshot.kind;
      if (status === 'unknown') return { status, reason: 'inconclusive private member snapshot or anchor' };
    }
    return published(status, data, allowShare);
  } catch (error) {
    return { status: 'unknown', reason: `${step}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

type PrivateSnapshot = {
  kind: 'complete';
  tokenLayout: boolean;
  members: Set<string>; published: Set<string>; paired: Set<string>;
  privateRoots: Set<string>; anchors: Set<string>; quads: Quad[];
};
type SnapshotResult = PrivateSnapshot | { kind: 'unknown' | 'missing' };

async function readPrivateSnapshot(
  store: TripleStore, { data, meta }: Route,
  { ual, marker, namespaceGuard, links, payload, memberLinks, commitments, orphaned }: ReturnType<typeof presencePatterns>,
): Promise<SnapshotResult> {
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
  // Oversized results require normal verified recovery. Retrying the same
  // bounded read cannot succeed. Transient failures remain inconclusive.
  if (!snapshot) return { kind: 'missing' };
  if (snapshot.type !== 'bindings' || !snapshot.bindings.length) return { kind: 'unknown' };
  return decodePrivateSnapshot(snapshot.bindings);
}

function decodePrivateSnapshot(rows: readonly Record<string, string>[]): SnapshotResult {
  if (rows.length > MEMBER_SNAPSHOT_MAX_ROWS) return { kind: 'missing' };
  const members = new Set<string>(), published = new Set<string>(), paired = new Set<string>();
  const privateRoots = new Set<string>(), anchors = new Set<string>();
  const quads: Quad[] = [];
  let tokenLayout = false;
  let bytes = 0;
  for (const row of rows) {
    for (const term of Object.values(row)) bytes += Buffer.byteLength(term);
    if (bytes > EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES) return { kind: 'missing' };
    if (row.orphan) return { kind: 'missing' };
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
      const hex = stripLiteral(row.priv ?? row.stored!).replace(/^0x/i, '').toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(hex)) {
        if (row.priv) return { kind: 'missing' };
        // Invalid local anchors must not mask a supplied chain root.
        anchors.add('invalid');
        continue;
      }
      (row.priv ? privateRoots : anchors).add('0x' + hex);
      if (row.paired) paired.add(row.paired);
    } else return { kind: 'unknown' };
  }
  return { kind: 'complete', tokenLayout, members, published, paired, privateRoots, anchors, quads };
}

function verifyPrivateMembers(snapshot: PrivateSnapshot, expected?: Uint8Array): Status {
  const { tokenLayout, members, published, paired, privateRoots, anchors, quads } = snapshot;
  if (!members.size || !privateRoots.size) return 'missing';
  if (!expected && (anchors.size !== 1 || anchors.has('invalid'))) return 'unknown';
  if (tokenLayout || paired.size) {
    // Distinct tokens can carry the same commitment. The publisher keeps
    // their associations even though the collection counts that root once.
    for (const subject of members) {
      if (!published.has(subject) && !paired.has(subject)) return 'missing';
    }
  } else if (members.size - published.size > privateRoots.size) {
    // Without token associations, one commitment cannot account for
    // multiple absent subjects. Leave that ambiguity to verified recovery.
    return 'missing';
  }
  // Local classification has only the recorded anchor. Reconciliation
  // supplies the actual chain root and cannot settle on an older version.
  const wanted = expected ? ethers.hexlify(expected) : [...anchors][0];
  if (!wanted) return 'unknown';
  const computed = computeFlatKCRootV10(quads, [...privateRoots].map(root => ethers.getBytes(root)));
  return ethers.hexlify(computed) === wanted ? 'present' : 'missing';
}
