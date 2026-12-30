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
const ENTITY_PREDICATES = [DKG_ROOT_ENTITY_LEGACY, DKG_ENTITY];
const entityValues = ENTITY_PREDICATES.map(predicate => `<${predicate}>`).join(' ');
const routeFacts = ['marked', 'held', 'missing', 'detail', 'private', 'shared'] as const;
type RouteFact = typeof routeFacts[number];
const routeFact = (fact: RouteFact) => `"${fact}"`;
const isRouteFact = (value: string): value is RouteFact => routeFacts.some(fact => fact === value);
// With DISTINCT, two different labels suffice to prove a conflict.
const routeResultLimit = routeFacts.length + 2;
type Status = 'present' | 'missing' | 'unknown';
type Skip = { mode: 'skip' };
type Recover = { mode: 'recover' };
type Compare = { mode: 'compare'; publishedGraphs: readonly string[] };
export type OldSharePolicy = Skip | Recover | Compare;
export type Presence =
  | { status: 'unknown'; reason: string }
  | { status: 'unmarked'; oldShare: Recover }
  | { status: 'missing'; oldShare: Skip | Recover }
  | { status: 'present'; oldShare: Skip | Compare };

function published(status: 'present' | 'missing', graphs: readonly string[], namespaceEstablished: boolean): Presence {
  // Only an established namespace can identify the share to consume.
  if (status === 'missing') return { status, oldShare: { mode: namespaceEstablished ? 'recover' : 'skip' } };
  return { status, oldShare: namespaceEstablished ? { mode: 'compare', publishedGraphs: graphs } : { mode: 'skip' } };
}

type MemberCheck = 'private' | 'shared';
function memberCheck(hasPrivate: boolean, shared: boolean): MemberCheck | undefined {
  return hasPrivate ? 'private' : shared ? 'shared' : undefined;
}

type Route = {
  snapshot: MemberCheck | undefined;
  status: 'marked'; data: string[]; meta: string[]; marker: string; namespaceGuard: string; namespaceEstablished: boolean;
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

// A copy in a context-wide graph can belong to another asset naming
// the same subject. A per-token link of our own is not a collision.
function otherAsset(meta: string[], ual: string): string {
  const graphs = meta.map(graph => `<${assertSafeIri(graph)}>`).join(' ');
  return `VALUES ?ownerGraph { ${graphs} } GRAPH ?ownerGraph {
    VALUES ?otherPredicate { ${entityValues} }
    ?other ?otherPredicate ?root .
    FILTER(?other != <${ual}>)
    FILTER NOT EXISTS { ?other <${DKG}partOf> <${ual}> }
  }`;
}

const entity = `VALUES ?entityPredicate { ${entityValues} }`;
const directLink = (ual: string, variable: '?root' | '?parent') => `${entity} <${ual}> ?entityPredicate ${variable}`;
const rootPayload = `?root ?p ?o ${publishedContentFilter('?p')}`;
// Keep the same public member and payload predicates across both query
// plans. Discovery binds a graph variable, guarded reads retain replica IDs.
function publicMember(ual: string, inData: (pattern: string) => string) {
  return { link: directLink(ual, '?root'), payload: inData(rootPayload) };
}
const directCommitment = (ual: string) => `<${ual}> <${DKG}privateMerkleRoot> ?priv`;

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
  const { link, payload } = publicMember(ual, pattern => `VALUES ?d { ${graphs(data)} } GRAPH ?d { ${pattern} }`);
  const discovery = await store.query(`SELECT DISTINCT ?fact ?name WHERE {
    VALUES ?g { ${graphs(meta)} }
    GRAPH ?g {
      { <${ual}> <${DKG}status> "confirmed" . BIND(${routeFact('marked')} AS ?fact) }
      ${hint === undefined ? `UNION { <${ual}> <${DKG}subGraphName> ?name . BIND("label" AS ?fact) }` : ''}
      UNION { ?token <${DKG}partOf> <${ual}> . BIND(${routeFact('detail')} AS ?fact) }
      UNION { ${directCommitment(ual)} . BIND(${routeFact('private')} AS ?fact) }
      UNION {
        ${link} .
        BIND(IF(EXISTS { ${otherAsset(meta, ual)} }, ${routeFact('shared')},
          IF(EXISTS { ${payload} }, ${routeFact('held')}, ${routeFact('missing')})) AS ?fact)
      }
    }
  } LIMIT ${routeResultLimit}`, { source: 'agent.finalization.legacyRoute' });
  if (discovery.type !== 'bindings') return { status: 'unknown', reason: 'unexpected marker result' };
  const facts = new Set<RouteFact>();
  const names = new Set<string>();
  for (const row of discovery.bindings) {
    const fact = stripLiteral(row.fact ?? '');
    if (fact === 'label' && row.name !== undefined) names.add(row.name);
    else if (isRouteFact(fact)) facts.add(fact);
    else return { status: 'unknown', reason: 'unrecognized presence result' };
  }
  if (!facts.has('marked')) {
    // A full page of conflicting labels can hide the marker. Only this
    // exceptional case needs another read before permitting share recovery.
    if (discovery.bindings.length < routeResultLimit) return { status: 'unmarked', oldShare: { mode: 'recover' } };
    const check = await store.query(`SELECT * WHERE { ${union(meta, `<${ual}> <${DKG}status> "confirmed"`)} } LIMIT 1`,
      { source: 'agent.finalization.legacyMarker' });
    if (check.type !== 'bindings') return { status: 'unknown', reason: 'unexpected marker check' };
    if (!check.bindings.length) return { status: 'unmarked', oldShare: { mode: 'recover' } };
  }
  // A persistent label conflict will not be fixed by re-reading the
  // same metadata. Ask for recovery without trusting either namespace.
  if (names.size > 1) return published('missing', [], false);
  const inferred = names.size ? stripLiteral([...names][0]!) : undefined;
  if (inferred !== undefined && !validateSubGraphName(inferred).valid) {
    return published('missing', [], false);
  }
  const snapshot = memberCheck(facts.has('private'), facts.has('shared'));
  if (!snapshot && inferred === undefined && !facts.has('detail')) {
    return published(facts.has('held') && !facts.has('missing') ? 'present' : 'missing', data, true);
  }
  const marker = union(meta, `<${ual}> <${DKG}status> "confirmed"`);
  const labels = union(meta, `<${ual}> <${DKG}subGraphName> ?name`);
  const namespaceGuard = hint !== undefined ? '' : inferred === undefined
    ? `FILTER NOT EXISTS { ${labels} }`
    : `FILTER EXISTS { ${labels} }
       FILTER NOT EXISTS { { ${labels} } FILTER(STR(?name) != ${sparqlString(inferred)}) }`;
  return { status: 'marked', snapshot, marker, meta, namespaceGuard, namespaceEstablished: hint !== undefined || inferred === undefined,
    data: inferred === undefined ? data : legacyPublishedGraphs({ ...asset, subGraphName: inferred }) };
}

function presencePatterns({ meta, data, marker, namespaceGuard }: Route, ual: string) {
  // Both the collapsed UAL and the token + partOf layout are in use.
  // Blazegraph expands property paths to UNION. Nesting that UNION in
  // another graph alternative can fail during planning. Bind the two
  // accepted predicates explicitly and keep the alternatives flat.
  const replica = (pattern: string) => data.map(graph =>
    `{ GRAPH <${assertSafeIri(graph)}> { ${pattern} } BIND(<${assertSafeIri(graph)}> AS ?copy) }`).join(' UNION ');
  const { link, payload } = publicMember(ual, replica);
  const memberLinks = (variable: '?root' | '?parent') => [
    union(meta, variable === '?root' ? link : directLink(ual, variable)),
    union(meta, `${entity} ?token <${DKG}partOf> <${ual}> ; ?entityPredicate ${variable}`),
  ].join(' UNION ');
  const links = memberLinks('?root');
  // A surviving token must still name its entity in the same graph as
  // partOf. Losing its link would otherwise shrink the set we check.
  const orphaned = union(meta, `?entry <${DKG}partOf> <${ual}> .
    ${ENTITY_PREDICATES.map(predicate => `FILTER NOT EXISTS { ?entry <${predicate}> ?named }`).join(' ')}`);
  // Test membership and completeness in one store snapshot. During a
  // replacement the marker can survive deletion of the last entity link.
  // Retain replica identity for the private read. One complete copy can
  // verify even when the context graph holds unrelated rows on its subjects.
  // Resolve the marker, effective namespace, membership and all roots
  // in one snapshot. No row means the earlier routing evidence changed.
  // A bound marker alone means the copy needs recovery.
  const commitments = [
    union(meta, directCommitment(ual)),
    union(meta, `${entity} ?member <${DKG}partOf> <${ual}> ; <${DKG}privateMerkleRoot> ?priv ; ?entityPredicate ?paired`),
  ].join(' UNION ');
  return { meta, ual, marker, namespaceGuard, links, payload, replica, memberLinks, commitments, orphaned };
}

/** A marker alone cannot settle an older asset. Check all linked subjects
 * and revalidate the routing evidence in the snapshot that decides it. */
export async function legacyPublishedPresence(store: TripleStore, asset: Asset): Promise<Presence> {
  let step = 'legacy route';
  try {
    const route = await legacyRoute(store, asset);
    if (route.status !== 'marked') return route;
    step = 'published subjects';
    const patterns = presencePatterns(route, asset.ual);
    const decision = route.snapshot ?? await checkPublicMembers(store, patterns, route);
    if (typeof decision !== 'string') return decision;
    step = 'member snapshot';
    return await checkMembers(store, patterns, route, decision, asset.merkleRoot);
  } catch (error) {
    return { status: 'unknown', reason: `${step}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function checkPublicMembers(
  store: TripleStore, patterns: ReturnType<typeof presencePatterns>, route: Route,
): Promise<Presence | MemberCheck> {
  const { data, meta, namespaceEstablished } = route;
  const { ual } = patterns;
  const { marker, namespaceGuard, links, payload, commitments, orphaned } = patterns;
  const result = await store.query(`SELECT ?marked ?complete ?hasPrivate ?shared WHERE {
    { ${marker} }
    ${namespaceGuard}
    BIND(1 AS ?marked)
    OPTIONAL { FILTER EXISTS { ${commitments} } BIND(1 AS ?hasPrivate) }
    OPTIONAL { FILTER EXISTS { { ${links} } ${otherAsset(meta, ual)} } BIND(1 AS ?shared) }
    OPTIONAL {
      FILTER NOT EXISTS { ${commitments} }
      FILTER EXISTS { ${links} }
      FILTER NOT EXISTS { ${orphaned} }
      FILTER NOT EXISTS { { ${links} } FILTER NOT EXISTS { ${payload} } }
      BIND(1 AS ?complete)
    }
  } LIMIT 1`, { source: 'agent.finalization.legacyPresence' });
  if (result.type !== 'bindings' || !result.bindings[0]?.marked) {
    return { status: 'unknown', reason: 'marker or namespace changed' };
  }
  const row = result.bindings[0];
  const requirement = memberCheck(row.hasPrivate !== undefined, row.shared !== undefined);
  return requirement ?? published(row.complete === undefined ? 'missing' : 'present', data, namespaceEstablished);
}

async function checkMembers(
  store: TripleStore, patterns: ReturnType<typeof presencePatterns>, route: Route,
  requirement: MemberCheck, expected?: Uint8Array,
): Promise<Presence> {
  const snapshot = await readPrivateSnapshot(store, patterns);
  const status = snapshot.kind === 'complete' ? verifyPrivateMembers(snapshot, requirement, expected) : snapshot.kind;
  if (status === 'unknown') return { status, reason: 'inconclusive member snapshot or anchor' };
  return published(status, route.data, route.namespaceEstablished);
}

type PrivateSnapshot = {
  kind: 'complete';
  tokenLayout: boolean;
  members: Set<string>; paired: Set<string>;
  privateRoots: Set<string>; anchors: Set<string>; quads: Quad[];
};
type SnapshotResult = PrivateSnapshot | { kind: 'unknown' | 'missing' };

async function readPrivateSnapshot(
  store: TripleStore,
  { meta, ual, marker, namespaceGuard, links, payload, replica, memberLinks, commitments, orphaned }: ReturnType<typeof presencePatterns>,
): Promise<SnapshotResult> {
  const anchor = union(meta, `<${ual}> <${DKG}merkleRoot> ?stored`);
  // The publisher includes skolemized blank nodes in a root's public
  // statements. Select descendants by a full boundary, and project the
  // actual subject once even when metadata or replicas are duplicated.
  const children = replica(`?root ?p ?o
    ${publishedContentFilter('?p')}
    FILTER(CONTAINS(STR(?root), "/.well-known/genid/"))`);
  // Older collections collapsed all commitments onto the UAL. Detect
  // token metadata independently so that losing a token's commitment
  // cannot silently switch the collection to the collapsed policy.
  const tokens = union(meta, `?entry <${DKG}partOf> <${ual}>`);
  const snapshot = await store.query(`SELECT DISTINCT ?kind ?copy ?root ?p ?o ?paired ?priv ?stored WHERE {
    FILTER EXISTS { ${marker} }
    ${namespaceGuard}
    { { ${links} } OPTIONAL { ${payload} } BIND("member" AS ?kind) }
    UNION {
      { ${children} }
      { ${memberLinks('?parent')} }
      FILTER(STRSTARTS(STR(?root), CONCAT(STR(?parent), "/.well-known/genid/")))
      BIND("child" AS ?kind)
    }
    UNION { { ${commitments} } BIND("commitment" AS ?kind) }
    UNION { { ${anchor} } BIND("anchor" AS ?kind) }
    UNION { { ${tokens} } BIND("token" AS ?kind) }
    UNION { { ${orphaned} } BIND("orphan" AS ?kind) }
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
  const members = new Set<string>(), paired = new Set<string>();
  const privateRoots = new Set<string>(), anchors = new Set<string>();
  const quads: Quad[] = [];
  let tokenLayout = false;
  let bytes = 0;
  for (const row of rows) {
    for (const term of Object.values(row)) bytes += Buffer.byteLength(term);
    if (bytes > EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES) return { kind: 'missing' };
    const kind = stripLiteral(row.kind ?? '');
    if (kind === 'orphan') return { kind: 'missing' };
    if (kind === 'token') {
      tokenLayout = true;
    } else if (kind === 'member' || kind === 'child') {
      if (!row.root) return { kind: 'unknown' };
      if (kind === 'member') members.add(row.root);
      if (kind === 'member' && row.p === undefined && row.o === undefined && row.copy === undefined) continue;
      if (!row.copy || !row.p || row.o === undefined) return { kind: 'unknown' };
      quads.push({ subject: row.root, predicate: row.p, object: row.o, graph: row.copy });
    } else if (kind === 'commitment' || kind === 'anchor') {
      if (kind === 'commitment' ? !row.priv || row.stored : !row.stored || row.priv) return { kind: 'unknown' };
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
  return { kind: 'complete', tokenLayout, members, paired, privateRoots, anchors, quads };
}

function verifyPrivateMembers(snapshot: PrivateSnapshot, requirement: MemberCheck, expected?: Uint8Array): Status {
  const { tokenLayout, members, paired, privateRoots, anchors, quads } = snapshot;
  if (!members.size || (requirement === 'private' && !privateRoots.size)) return 'missing';
  if (!expected && !privateRoots.size && !anchors.size) return 'missing';
  if (!expected && (anchors.size !== 1 || anchors.has('invalid'))) return 'unknown';
  // Local classification has only the recorded anchor. Reconciliation
  // supplies the actual chain root and cannot settle on an older version.
  const wanted = expected ? ethers.hexlify(expected) : [...anchors][0];
  if (!wanted) return 'unknown';
  const commitments = [...privateRoots].map(root => ethers.getBytes(root));
  const verifies = (rows: Quad[]) => {
    // Membership must hold in this candidate itself, independently of
    // what a different replica might say about the same subject.
    const held = new Set(rows.map(row => row.subject));
    const absent = [...members].filter(subject => !held.has(subject));
    if (tokenLayout || paired.size ? absent.some(subject => !paired.has(subject)) : absent.length > privateRoots.size) return false;
    return ethers.hexlify(computeFlatKCRootV10(rows, commitments)) === wanted;
  };
  const copies = new Map<string, Quad[]>();
  const combined = new Map<string, Quad>();
  for (const quad of quads) {
    const group = copies.get(quad.graph) ?? [];
    group.push(quad);
    copies.set(quad.graph, group);
    combined.set(JSON.stringify([quad.subject, quad.predicate, quad.object]), quad);
  }
  // A private-only collection can be fully accounted for by its
  // commitments. Rows from another publication must not displace it.
  if (commitments.length && verifies([])) return 'present';
  if (copies.size > 1 && [...copies.values()].some(verifies)) return 'present';
  // Older replicas may each hold just part of the collection.
  if (verifies([...combined.values()])) return 'present';
  // Two single-statement publications can use the same public subject
  // in the same replica. Check each complete statement against this UAL's
  // own anchor. Never infer ownership from the subject alone.
  if (!commitments.length && members.size === 1 && combined.size > 1) {
    for (const quad of combined.values()) {
      if (members.has(quad.subject) && verifies([quad])) return 'present';
    }
  }
  return 'missing';
}
