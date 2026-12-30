// SPDX-License-Identifier: Apache-2.0
import {
  assertSafeIri, isSafeIri, DKG_ENTITY, DKG_ROOT_ENTITY_LEGACY, contextGraphDataUri, contextGraphMetaUri, contextGraphSubGraphUri,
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
  data: string[]; replicas: string[]; meta: string[]; marker: string; namespaceGuard: string; namespaceEstablished: boolean;
};

type Members = { status: 'check-members'; requirement: MemberCheck };
type Discovery = Presence | ({ route: Route } & ({ status: 'check-public' } | Members));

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
}): Pick<Route, 'data' | 'replicas'> {
  const replicas = subGraphName ? [contextGraphSubGraphUri(id, subGraphName)]
    : [contextGraphDataUri(id), ...(onChainCgId ? [contextGraphDataUri(id, onChainCgId)] : [])];
  // A per-asset VM can still hold payload when its finalization metadata is
  // gone. Only context replicas can make a verified old share redundant.
  const vm = legacyLayerGraphs({ contextGraphId: id, ual, subGraphName }, MemoryLayer.VerifiableMemory);
  return { replicas, data: [...replicas, ...vm] };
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
const graphs = (iris: string[]) => iris.map(iri => `<${assertSafeIri(iri)}>`).join(' ');
const rootPayload = `?root ?p ?o ${publishedContentFilter('?p')}`;
const directCommitment = (ual: string) => `<${ual}> <${DKG}privateMerkleRoot> ?hash`;

// Most older public assets link their subjects straight from the UAL.
// Discover the marker, namespace and completeness in a single snapshot.
// One missing subject wins over any number of intact subjects. Named
// replicas, tokens and private commitments need the full guarded read.
async function legacyRoute(store: TripleStore, asset: Asset): Promise<Discovery> {
  const { contextGraphId: id, onChainCgId: onChain, subGraphName: hint } = asset;
  const ual = assertSafeIri(asset.ual);
  const meta = [contextGraphMetaUri(id), ...(onChain ? [contextGraphMetaUri(id, onChain)] : [])];
  const publishedGraphs = legacyPublishedGraphs(asset);
  const payload = `VALUES ?d { ${graphs(publishedGraphs.data)} } GRAPH ?d { ${rootPayload} }`;
  const discovery = await store.query(`SELECT DISTINCT ?fact ?name WHERE {
    {
      VALUES ?g { ${graphs(meta)} }
      GRAPH ?g {
        { <${ual}> <${DKG}status> "confirmed" . BIND(${routeFact('marked')} AS ?fact) }
        UNION { ?token <${DKG}partOf> <${ual}> . BIND(${routeFact('detail')} AS ?fact) }
        UNION { ${directCommitment(ual)} . BIND(${routeFact('private')} AS ?fact) }
        UNION {
          ${directLink(ual, '?root')} .
          BIND(IF(EXISTS { ${payload} }, ${routeFact('held')}, ${routeFact('missing')}) AS ?fact)
        }
      }
    }
    UNION {
      VALUES ?sourceGraph { ${graphs(meta)} }
      GRAPH ?sourceGraph { ${directLink(ual, '?root')} }
      FILTER EXISTS { ${otherAsset(meta, ual)} }
      BIND(${routeFact('shared')} AS ?fact)
    }
    ${hint === undefined ? `UNION {
      { SELECT DISTINCT ?name WHERE {
        VALUES ?labelGraph { ${graphs(meta)} }
        GRAPH ?labelGraph { <${ual}> <${DKG}subGraphName> ?name }
      } LIMIT 2 }
      BIND("label" AS ?fact)
    }` : ''}
  }`, { source: 'agent.finalization.legacyRoute' });
  if (discovery.type !== 'bindings') return { status: 'unknown', reason: 'unexpected marker result' };
  const facts = new Set<RouteFact>();
  const names = new Set<string>();
  for (const row of discovery.bindings) {
    const fact = stripLiteral(row.fact ?? '');
    if (fact === 'label' && row.name !== undefined) names.add(row.name);
    else if (isRouteFact(fact)) facts.add(fact);
    else return { status: 'unknown', reason: 'unrecognized presence result' };
  }
  if (!facts.has('marked')) return { status: 'unmarked', oldShare: { mode: 'recover' } };
  // A persistent label conflict will not be fixed by re-reading the
  // same metadata. Ask for recovery without trusting either namespace.
  if (names.size > 1) return published('missing', [], false);
  const inferred = names.size ? stripLiteral([...names][0]!) : undefined;
  if (inferred !== undefined && !validateSubGraphName(inferred).valid) {
    return published('missing', [], false);
  }
  const snapshot = memberCheck(facts.has('private'), facts.has('shared'));
  if (!snapshot && inferred === undefined && !facts.has('detail')) {
    return published(facts.has('held') && !facts.has('missing') ? 'present' : 'missing', publishedGraphs.replicas, true);
  }
  const marker = union(meta, `<${ual}> <${DKG}status> "confirmed"`);
  const labels = union(meta, `<${ual}> <${DKG}subGraphName> ?name`);
  const namespaceGuard = hint !== undefined ? '' : inferred === undefined
    ? `FILTER NOT EXISTS { ${labels} }`
    : `FILTER EXISTS { ${labels} }
       FILTER NOT EXISTS { { ${labels} } FILTER(STR(?name) != ${sparqlString(inferred)}) }`;
  const route = { marker, meta, namespaceGuard, namespaceEstablished: hint !== undefined || inferred === undefined,
    ...(inferred === undefined ? publishedGraphs : legacyPublishedGraphs({ ...asset, subGraphName: inferred })) };
  return snapshot ? { status: 'check-members', route, requirement: snapshot } : { status: 'check-public', route };
}

/** A marker alone cannot settle an older asset. Check all linked subjects
 * and revalidate the routing evidence in the snapshot that decides it. */
export async function legacyPublishedPresence(store: TripleStore, asset: Asset): Promise<Presence> {
  let step = 'legacy route';
  try {
    const next = await legacyRoute(store, asset);
    if (next.status !== 'check-public' && next.status !== 'check-members') return next;
    step = 'published subjects';
    const { replicas, namespaceEstablished } = next.route;
    const reader = memberReader(store, next.route, asset.ual);
    const decision = next.status === 'check-public' ? await reader.readPublic() : next;
    if (decision.status === 'unknown') return decision;
    if (decision.status !== 'check-members') return published(decision.status, replicas, namespaceEstablished);
    step = 'member snapshot';
    const status = await verifyMemberSnapshot(reader, decision.requirement, asset.merkleRoot);
    if (status === 'unknown') return { status, reason: 'inconclusive member snapshot or anchor' };
    return published(status, replicas, namespaceEstablished);
  } catch (error) {
    return { status: 'unknown', reason: `${step}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

type PrivateSnapshot = {
  kind: 'complete';
  tokenLayout: boolean;
  members: Set<string>; paired: Set<string>;
  privateRoots: Set<string>; anchors: Set<string>; invalidAnchor: boolean; neighbors: Set<string>; quads: Quad[];
};
type SnapshotResult = PrivateSnapshot | { kind: 'unknown' | 'missing' };

type PublicEvidence = Members | { status: 'present' | 'missing' } | { status: 'unknown'; reason: string };

const MAX_CHILD_HINT_BYTES = 16_384;

// A root-only match already proves the requested payload. Only pay for
// descendants on a mismatch. Hints never supply evidence: every retry
// re-reads the marker, namespace, links, payload and anchors together.
async function verifyMemberSnapshot(
  reader: ReturnType<typeof memberReader>, requirement: MemberCheck, expected?: Uint8Array,
): Promise<Status> {
  const verify = (snapshot: SnapshotResult) => snapshot.kind === 'complete'
    ? verifyPrivateMembers(snapshot, requirement, expected) : snapshot.kind;
  const direct = await reader.readSnapshot(requirement, 'roots');
  const status = verify(direct);
  if (status !== 'missing' || direct.kind !== 'complete' || !direct.quads.length) return status;
  const children = new Set<string>();
  let bytes = 0;
  for (const { subject, object } of direct.quads) {
    if (!object.startsWith(subject + '/.well-known/genid/') || !isSafeIri(object) || children.has(object)) continue;
    children.add(object);
    bytes += Buffer.byteLength(object) + 3;
    if (bytes > MAX_CHILD_HINT_BYTES) break;
  }
  if (children.size && bytes <= MAX_CHILD_HINT_BYTES) {
    const linked = await reader.readSnapshot(requirement, children);
    const linkedStatus = verify(linked);
    if (linkedStatus !== 'missing' || linked.kind !== 'complete') return linkedStatus;
  }
  // Older layouts can include disconnected or deeper skolem subjects.
  return verify(await reader.readSnapshot(requirement, 'descendants'));
}

function memberReader(store: TripleStore, { meta, data, marker, namespaceGuard }: Route, ual: string) {
  // Both the collapsed UAL and the token + partOf layout are in use.
  // Blazegraph expands property paths to UNION. Nesting that UNION in
  // another graph alternative can fail during planning. Bind the two
  // accepted predicates explicitly and keep the alternatives flat.
  const replica = (pattern: string) => data.map(graph =>
    `{ GRAPH <${assertSafeIri(graph)}> { ${pattern} } BIND(<${assertSafeIri(graph)}> AS ?copy) }`).join(' UNION ');
  const payload = replica(rootPayload);
  const memberLinks = (variable: '?root' | '?parent') => [
    union(meta, directLink(ual, variable)),
    union(meta, `${entity} ?token <${DKG}partOf> <${ual}> ; ?entityPredicate ${variable}`),
  ].join(' UNION ');
  const links = memberLinks('?root');
  // Each token needs a complete pair in one accepted graph. A partial
  // duplicate elsewhere does not invalidate that pair.
  const metadata = meta.map(graph => `<${assertSafeIri(graph)}>`).join(' ');
  const orphaned = `VALUES ?entryGraph { ${metadata} }
    GRAPH ?entryGraph { ?entry <${DKG}partOf> <${ual}> }
    FILTER NOT EXISTS {
      VALUES ?pairGraph { ${metadata} }
      GRAPH ?pairGraph {
        VALUES ?pairPredicate { ${entityValues} }
        ?entry <${DKG}partOf> <${ual}> ; ?pairPredicate ?named
      }
    }`;
  // Test membership and completeness in one store snapshot. During a
  // replacement the marker can survive deletion of the last entity link.
  // Retain replica identity for the private read. One complete copy can
  // verify even when the context graph holds unrelated rows on its subjects.
  // Resolve the marker, effective namespace, membership and all roots
  // in one snapshot. No row means the earlier routing evidence changed.
  // A bound marker alone means the copy needs recovery.
  const commitments = [
    union(meta, directCommitment(ual)),
    union(meta, `${entity} ?member <${DKG}partOf> <${ual}> ; <${DKG}privateMerkleRoot> ?hash ; ?entityPredicate ?paired`),
  ].join(' UNION ');

  async function readPublic(): Promise<PublicEvidence> {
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
    return requirement ? { status: 'check-members', requirement } : { status: row.complete === undefined ? 'missing' : 'present' };
  }

  async function readSnapshot(requirement: MemberCheck, scope: 'roots' | 'descendants' | Set<string>): Promise<SnapshotResult> {
    const anchor = union(meta, `<${ual}> <${DKG}merkleRoot> ?hash`);
    // The publisher includes skolemized blank nodes in a root's public
    // statements. Select descendants by a full boundary, and project the
    // actual subject once even when metadata or replicas are duplicated.
    const children = scope === 'roots' ? '' : `UNION {
      ${scope === 'descendants' ? '' : `VALUES ?root { ${graphs([...scope])} }`}
      { ${scope === 'descendants' ? replica(`${rootPayload} FILTER(CONTAINS(STR(?root), "/.well-known/genid/"))`) : payload} }
      { ${memberLinks('?parent')} }
      FILTER(STRSTARTS(STR(?root), CONCAT(STR(?parent), "/.well-known/genid/")))
      BIND("child" AS ?kind)
    }`;
    // Older collections collapsed all commitments onto the UAL. Detect
    // token metadata independently so that losing a token's commitment
    // cannot silently switch the collection to the collapsed policy.
    const tokens = union(meta, `?entry <${DKG}partOf> <${ual}>`);
    const snapshot = await store.query(`SELECT DISTINCT ?kind ?copy ?root ?p ?o ?paired ?hash WHERE {
      FILTER EXISTS { ${marker} }
      ${namespaceGuard}
      { { ${links} } OPTIONAL { ${payload} } BIND("member" AS ?kind) }
      ${children}
      UNION { { ${commitments} } BIND("commitment" AS ?kind) }
      UNION { { ${anchor} } BIND("anchor" AS ?kind) }
      ${requirement === 'shared' ? `UNION {
        { ${links} }
        ${otherAsset(meta, ual)}
        OPTIONAL {
          VALUES ?parentGraph { ${metadata} }
          GRAPH ?parentGraph { ?other <${DKG}partOf> ?otherUal }
        }
        BIND(COALESCE(?otherUal, ?other) AS ?publisher)
        FILTER(?publisher != <${ual}>)
        VALUES ?statusGraph { ${metadata} }
        GRAPH ?statusGraph { ?publisher <${DKG}status> "confirmed" }
        VALUES ?anchorGraph { ${metadata} }
        GRAPH ?anchorGraph { ?publisher <${DKG}merkleRoot> ?hash }
        BIND("neighbor" AS ?kind)
      }` : ''}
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

  return { readPublic, readSnapshot };
}

type SnapshotRow =
  | { kind: 'orphan' | 'token' }
  | { kind: 'member'; root: string; quad?: Quad }
  | { kind: 'child'; quad: Quad }
  | { kind: 'commitment'; hash?: string; paired?: string }
  | { kind: 'anchor'; hash?: string }
  | { kind: 'neighbor'; hash?: string };

function snapshotRow(raw: Record<string, string>): SnapshotRow | undefined {
  const kind = stripLiteral(raw.kind ?? '');
  if (kind === 'orphan' || kind === 'token') return { kind };
  if (kind === 'anchor' || kind === 'neighbor' || kind === 'commitment') {
    if (!raw.hash) return;
    const hex = stripLiteral(raw.hash).replace(/^0x/i, '').toLowerCase();
    const hash = /^[a-f0-9]{64}$/.test(hex) ? '0x' + hex : undefined;
    return kind === 'commitment' ? { kind, hash, paired: raw.paired } : { kind, hash };
  }
  if (!raw.root || (kind !== 'member' && kind !== 'child')) return;
  if (kind === 'member' && raw.p === undefined && raw.o === undefined && raw.copy === undefined) {
    return { kind, root: raw.root };
  }
  if (!raw.copy || !raw.p || raw.o === undefined) return;
  const quad = { subject: raw.root, predicate: raw.p, object: raw.o, graph: raw.copy };
  return kind === 'child' ? { kind, quad } : { kind, root: raw.root, quad };
}

function decodePrivateSnapshot(rows: readonly Record<string, string>[]): SnapshotResult {
  if (rows.length > MEMBER_SNAPSHOT_MAX_ROWS) return { kind: 'missing' };
  const members = new Set<string>(), paired = new Set<string>();
  const privateRoots = new Set<string>(), anchors = new Set<string>(), neighbors = new Set<string>();
  const quads: Quad[] = [];
  let tokenLayout = false, invalidAnchor = false;
  let bytes = 0;
  for (const raw of rows) {
    for (const term of Object.values(raw)) bytes += Buffer.byteLength(term);
    if (bytes > EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES) return { kind: 'missing' };
    const row = snapshotRow(raw);
    if (!row) return { kind: 'unknown' };
    switch (row.kind) {
      case 'orphan': return { kind: 'missing' };
      case 'token': tokenLayout = true; break;
      case 'member':
        members.add(row.root);
        if (row.quad) quads.push(row.quad);
        break;
      case 'child': quads.push(row.quad); break;
      case 'commitment':
        if (!row.hash) return { kind: 'missing' };
        privateRoots.add(row.hash);
        if (row.paired) paired.add(row.paired);
        break;
      case 'anchor':
        if (row.hash) anchors.add(row.hash);
        else invalidAnchor = true;
        break;
      case 'neighbor':
        if (row.hash) neighbors.add(row.hash);
        break;
    }
  }
  return { kind: 'complete', tokenLayout, invalidAnchor, members, paired, privateRoots, anchors, neighbors, quads };
}

function verifyPrivateMembers(snapshot: PrivateSnapshot, requirement: MemberCheck, expected?: Uint8Array): Status {
  const { tokenLayout, members, paired, privateRoots, anchors } = snapshot;
  if (!members.size || (requirement === 'private' && !privateRoots.size)) return 'missing';
  if (!expected && snapshot.invalidAnchor) return 'unknown';
  if (!expected && !privateRoots.size && !anchors.size) return 'missing';
  if (!expected && anchors.size !== 1) return 'unknown';
  // Local classification has only the recorded anchor. Reconciliation
  // supplies the actual chain root and cannot settle on an older version.
  const wanted = expected ? ethers.hexlify(expected) : [...anchors][0];
  if (!wanted) return 'unknown';
  const commitments = [...privateRoots].map(root => ethers.getBytes(root));
  for (const { rows, root } of replicaCandidates(snapshot)) {
    const held = new Set(rows.map(row => row.subject));
    const absent = [...members].filter(subject => !held.has(subject));
    if (tokenLayout || paired.size ? absent.some(subject => !paired.has(subject)) : absent.length > privateRoots.size) continue;
    if ((root ?? ethers.hexlify(computeFlatKCRootV10(rows, commitments))) === wanted) return 'present';
  }
  // The snapshot is complete. Unattributed overlap must reach verified
  // recovery instead of retrying the same local read indefinitely.
  return 'missing';
}

const MAX_NEIGHBOR_EXCLUSIONS = 4;

/** Candidate rows only. Membership and root checks are identical for every copy. */
function* replicaCandidates({ quads, privateRoots, members, neighbors }: PrivateSnapshot):
  Generator<{ rows: Quad[]; root?: string }> {
  if (privateRoots.size) yield { rows: [] };
  const copies = new Map<string, Quad[]>();
  const combined = new Map<string, Quad>();
  for (const quad of quads) {
    const group = copies.get(quad.graph) ?? [];
    group.push(quad);
    copies.set(quad.graph, group);
    combined.set(JSON.stringify([quad.subject, quad.predicate, quad.object]), quad);
  }
  if (copies.size > 1) {
    for (const rows of copies.values()) yield { rows };
  }
  // Older replicas may each hold just part of the collection.
  if (combined.size) yield { rows: [...combined.values()] };
  // In a shared replica, independently anchored single-statement publications
  // can be separated in a linear pass. Never search arbitrary row subsets or
  // accept the remainder without checking the requested publication's root.
  if (!privateRoots.size && combined.size > 1 && (neighbors.size || members.size === 1)) {
    const remaining: Quad[] = [], shared: Quad[] = [];
    for (const quad of combined.values()) {
      const owner = ethers.hexlify(computeFlatKCRootV10([quad], []));
      if (members.size === 1) yield { rows: [quad], root: owner };
      if (neighbors.has(owner)) shared.push(quad);
      else remaining.push(quad);
    }
    if (shared.length) yield { rows: remaining };
    // A statement can be owned by both assets. For a small number of
    // independently identified neighbors, exclude one neighbor at a time,
    // keeping any other shared statements. Cap extra full-copy checks.
    if (shared.length > 1 && shared.length <= MAX_NEIGHBOR_EXCLUSIONS) {
      const all = [...combined.values()];
      for (const neighbor of shared) {
        yield { rows: all.filter(row => row !== neighbor) };
      }
    }
  }
}
