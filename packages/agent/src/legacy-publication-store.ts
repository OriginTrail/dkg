// SPDX-License-Identifier: Apache-2.0
import {
  assertSafeIri, DKG_ENTITY, DKG_ROOT_ENTITY_LEGACY, contextGraphDataUri, contextGraphMetaUri, contextGraphSubGraphUri,
  sparqlString, validateSubGraphName, MemoryLayer,
} from '@origintrail-official/dkg-core';
import { legacyLayerGraphs, publishedContentFilter, type AssetInNamespace } from './legacy-asset-graphs.js';
import { stripLiteral } from './dkg-agent-utils.js';
import {
  EXACT_GRAPH_EXPORT_MAX_ROWS, EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES, isStoreResponseTooLargeError, type Quad, type TripleStore,
} from '@origintrail-official/dkg-storage';

const DKG = 'http://dkg.io/ontology/';
// The snapshot also includes commitments, member links and the stored anchor.
// Allow up to three batches of rows while retaining the same byte ceiling.
const MEMBER_SNAPSHOT_MAX_ROWS = 3 * EXACT_GRAPH_EXPORT_MAX_ROWS;
export type Asset = AssetInNamespace & { onChainCgId: string; merkleRoot?: Uint8Array };
const ENTITY_PREDICATES = [DKG_ROOT_ENTITY_LEGACY, DKG_ENTITY];
const entityValues = ENTITY_PREDICATES.map(predicate => `<${predicate}>`).join(', ');
const isEntity = (variable: string) => `FILTER(${variable} IN (${entityValues}))`;
export type Status = 'present' | 'missing' | 'unknown';
type MemberCheck = { requireCommitment: boolean; includeNeighborAnchors: boolean };
export type ShareEligibility = { mode: 'skip' } | { mode: 'eligible'; replicas: readonly string[] };
type Route = {
  data: string[]; meta: string[]; subGraphName?: string; marker: string; namespaceGuard: string;
  // Only an established namespace can authorize consuming an old share.
  share: ShareEligibility;
};

type PublicEvidence = { hasPrivate: boolean; shared: boolean; complete: boolean };
type Settled =
  | { status: 'unknown'; reason: string }
  | { status: 'unmarked' }
  | { status: 'present' | 'missing'; share: ShareEligibility };
type Discovery = Settled
  | { route: Route; evidence?: PublicEvidence };

function union(graphs: string[], pattern: string): string {
  return graphs.map(graph => `{ GRAPH <${assertSafeIri(graph)}> { ${pattern} } }`).join(' UNION ');
}

function legacyPublishedGraphs({ contextGraphId: id, onChainCgId, subGraphName, ual }: Asset): { data: string[]; replicas: string[] } {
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
  const metadata = graphs(meta);
  return `VALUES ?ownerGraph { ${metadata} } GRAPH ?ownerGraph {
    ?other ?otherPredicate ?root . ${isEntity('?otherPredicate')}
    FILTER(?other != <${ual}>)
  }
  FILTER NOT EXISTS {
    VALUES ?ownGraph { ${metadata} }
    GRAPH ?ownGraph { ?other <${DKG}partOf> <${ual}> }
  }`;
}

// A link may identify a UAL directly or a token whose parent is in
// either metadata graph. Both namespace and anchor reads need the UAL.
function ownerOfOtherAsset(meta: string[], ual: string): string {
  return `${otherAsset(meta, ual)}
    OPTIONAL {
      VALUES ?parentGraph { ${graphs(meta)} }
      GRAPH ?parentGraph { ?other <${DKG}partOf> ?parentUal }
    }
    BIND(COALESCE(?parentUal, ?other) AS ?owner)`;
}

const entity = isEntity('?entityPredicate');
const directLink = (ual: string, variable: '?root' | '?parent') => `<${ual}> ?entityPredicate ${variable} . ${entity}`;
const directEvidence = (ual: string) => ({
  marker: `<${ual}> <${DKG}status> "confirmed"`,
  token: `?entry <${DKG}partOf> <${ual}>`,
  commitment: `<${ual}> <${DKG}privateMerkleRoot> ?hash`,
  count: privateCount(`<${ual}>`),
  link: directLink(ual, '?root'),
});
const graphs = (iris: string[]) => iris.map(iri => `<${assertSafeIri(iri)}>`).join(' ');
const rootPayload = `?root ?p ?o ${publishedContentFilter('?p')}`;
// The last commitment may have disappeared while the publisher's count
// survives. Legacy data includes both typed integers and plain literals.
const privateCount = (subject: string) => `${subject} <${DKG}privateTripleCount> ?privateCount .
  FILTER(<http://www.w3.org/2001/XMLSchema#integer>(STR(?privateCount)) > 0)`;

function decodeDiscovery(rows: readonly Record<string, string>[]) {
  if (!rows.some(row => row.marked !== undefined)) return undefined;
  const names = new Set(rows.flatMap(row => row.name === undefined ? [] : [row.name]));
  const hasPrivate = rows.some(row => row.hasPrivate !== undefined);
  const shared = rows.some(row => row.shared !== undefined);
  const detail = rows.some(row => row.detail !== undefined);
  const held = rows.some(row => row.held !== undefined);
  const missing = rows.some(row => row.missing !== undefined);
  const complete = held && !missing;
  return { names, hasPrivate, shared, detail, complete, markerOnly: !detail && !hasPrivate && !held && !missing };
}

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
  const direct = directEvidence(ual);
  const discovery = await store.query(`SELECT DISTINCT ?marked ?detail ?hasPrivate ?held ?missing ?shared ?name WHERE {
    {
      VALUES ?g { ${graphs(meta)} }
      GRAPH ?g {
        { ${direct.marker} . BIND(1 AS ?marked) }
        UNION { ${direct.token} . BIND(1 AS ?detail) }
        UNION { ${direct.commitment} . BIND(1 AS ?hasPrivate) }
        UNION { ${direct.count} BIND(1 AS ?hasPrivate) }
        UNION {
          ${direct.link}
          FILTER EXISTS { ${payload} }
          BIND(1 AS ?held)
        }
        UNION {
          ${direct.link}
          FILTER NOT EXISTS { ${payload} }
          BIND(1 AS ?missing)
        }
      }
    }
    UNION {
      VALUES ?sourceGraph { ${graphs(meta)} }
      GRAPH ?sourceGraph { ${direct.link} }
      FILTER EXISTS { ${otherAsset(meta, ual)} }
      BIND(1 AS ?shared)
    }
    ${hint === undefined ? `UNION {
      { SELECT DISTINCT ?name WHERE {
        VALUES ?labelGraph { ${graphs(meta)} }
        GRAPH ?labelGraph { <${ual}> <${DKG}subGraphName> ?name }
      } LIMIT 2 }
    }` : ''}
  }`, { source: 'agent.finalization.legacyRoute' });
  if (discovery.type !== 'bindings') return { status: 'unknown', reason: 'unexpected marker result' };
  const facts = decodeDiscovery(discovery.bindings);
  if (!facts) return { status: 'unmarked' };
  const { names, hasPrivate, shared, detail, complete, markerOnly } = facts;
  // A persistent label conflict will not be fixed by re-reading the
  // same metadata. Ask for recovery without trusting either namespace.
  if (names.size > 1) return { status: 'missing', share: { mode: 'skip' } };
  const inferred = names.size ? stripLiteral([...names][0]!) : undefined;
  if (inferred !== undefined && !validateSubGraphName(inferred).valid) {
    return { status: 'missing', share: { mode: 'skip' } };
  }
  // For a named payload, a competing link must be checked against
  // its own namespace before it can force an anchor read.
  const subGraphName = hint ?? inferred;
  const marker = union(meta, direct.marker);
  const labels = union(meta, `<${ual}> <${DKG}subGraphName> ?name`);
  const namespaceGuard = hint !== undefined ? '' : inferred === undefined
    ? `FILTER NOT EXISTS { ${labels} }`
    : `FILTER EXISTS { ${labels} }
       FILTER NOT EXISTS { { ${labels} } FILTER(STR(?name) != ${sparqlString(inferred)}) }`;
  const route: Route = {
    marker, meta, namespaceGuard, subGraphName,
    data: inferred === undefined ? publishedGraphs.data : legacyPublishedGraphs({ ...asset, subGraphName: inferred }).data,
    share: inferred === undefined || markerOnly ? { mode: 'eligible', replicas: publishedGraphs.replicas } : { mode: 'skip' },
  };
  // Counts may be split across partitions. Named collisions need the
  // other owner's namespace. Only an explicit name permits comparison.
  if (!hasPrivate && (detail || inferred !== undefined || (shared && subGraphName))) return { route };
  return { route, evidence: { hasPrivate, shared, complete } };
}

export type PrivateSnapshot = {
  kind: 'complete';
  tokenLayout: boolean;
  members: Set<string>; paired: Set<string>;
  privateRoots: Set<string>; anchors: Set<string>; invalidAnchor: boolean; neighbors: Set<string>; quads: Quad[];
};
type SnapshotResult = PrivateSnapshot | { kind: 'unknown' | 'missing' };


export const SKOLEM = '/.well-known/genid/';
export type ChildScope = 'roots' | 'descendants' | ReadonlySet<string>;

function memberReader(store: TripleStore, { meta, data, marker, namespaceGuard, subGraphName }: Route, ual: string) {
  // Both the collapsed UAL and the token + partOf layout are in use.
  // Blazegraph expands property paths to UNION. Nesting that UNION in
  // another graph alternative can fail during planning. Bind the two
  // accepted predicates explicitly and keep the alternatives flat.
  const direct = directEvidence(ual);
  const replica = (pattern: string) => data.map(graph =>
    `{ GRAPH <${assertSafeIri(graph)}> { ${pattern} } BIND(<${assertSafeIri(graph)}> AS ?copy) }`).join(' UNION ');
  const payload = replica(rootPayload);
  const tokenEntity = (variable: '?root' | '?parent' | '?named' | '?paired') =>
    `?entry ?entityPredicate ${variable} . ${entity}`;
  const memberLinks = (variable: '?root' | '?parent') => [
    union(meta, directLink(ual, variable)),
    union(meta, `${direct.token} . ${tokenEntity(variable)}`),
  ].join(' UNION ');
  const links = memberLinks('?root');
  // Each token needs a complete pair in one accepted graph. A partial
  // duplicate elsewhere does not invalidate that pair.
  const metadata = graphs(meta);
  const orphaned = `{ ${union(meta, direct.token)} }
    FILTER NOT EXISTS { ${union(meta, `${direct.token} . ${tokenEntity('?named')}`)} }`;
  // Bind each token before probing the owner's entity predicates. Keeping
  // these tests correlated avoids joining an entire token catalog on ?root.
  const existsMember = (condition: string) => `
    EXISTS { { ${union(meta, direct.link)} } FILTER(${condition}) }
    || EXISTS {
      ${meta.map(graph => `{ GRAPH <${assertSafeIri(graph)}> {
        ${direct.token}
        FILTER EXISTS {
          ${tokenEntity('?root')}
          FILTER(${condition})
        }
      } }`).join(' UNION ')}
    }`;
  // Test membership and completeness in one store snapshot. During a
  // replacement the marker can survive deletion of the last entity link.
  // Retain replica identity for the private read. One complete copy can
  // verify even when the context graph holds unrelated rows on its subjects.
  // Resolve the marker, effective namespace, membership and all roots
  // in one snapshot. No row means the earlier routing evidence changed.
  // A bound marker alone means the copy needs recovery.
  const commitments = [
    union(meta, direct.commitment),
    union(meta, `${direct.token} ; <${DKG}privateMerkleRoot> ?hash . ${tokenEntity('?paired')}`),
  ].join(' UNION ');

  // A token always forces the guarded read. Count and membership may
  // survive in different partitions, even if no commitment did.
  const privateEvidence = `${commitments}
    UNION ${union(meta, direct.count)}
    UNION {
      VALUES ?memberGraph { ${metadata} }
      GRAPH ?memberGraph { ?counted <${DKG}partOf> <${ual}> }
      VALUES ?countGraph { ${metadata} }
      GRAPH ?countGraph { ${privateCount('?counted')} }
    }`;

  async function readPublic(): Promise<PublicEvidence | { status: 'unknown'; reason: string }> {
    // Only a single valid, different label proves disjoint ownership.
    // Missing, conflicting and excessive metadata keep the guarded path.
    const limit = 65;
    const ownership = subGraphName
      ? `OPTIONAL {
          { ${links} }
          ${ownerOfOtherAsset(meta, ual)}
          OPTIONAL {
            VALUES ?labelGraph { ${metadata} }
            GRAPH ?labelGraph { ?owner <${DKG}subGraphName> ?ownerName }
          }
          BIND(1 AS ?shared)
        }`
      : `OPTIONAL { FILTER(${existsMember(`EXISTS { ${otherAsset(meta, ual)} }`)}) BIND(1 AS ?shared) }`;
    const result = await store.query(`SELECT DISTINCT ?marked ?complete ?hasPrivate ?shared ?other ?owner ?ownerName WHERE {
      { ${marker} }
      ${namespaceGuard}
      BIND(1 AS ?marked)
      OPTIONAL { FILTER EXISTS { ${privateEvidence} } BIND(1 AS ?hasPrivate) }
      ${ownership}
      OPTIONAL {
        FILTER NOT EXISTS { ${privateEvidence} }
        FILTER EXISTS { ${union(meta, direct.link)} UNION ${union(meta, direct.token)} }
        FILTER NOT EXISTS { ${orphaned} }
        FILTER(!(${existsMember(`NOT EXISTS { ${payload} }`)}))
        BIND(1 AS ?complete)
      }
    } LIMIT ${subGraphName ? limit : 1}`, { source: 'agent.finalization.legacyPresence' });
    if (result.type !== 'bindings' || !result.bindings[0]?.marked) {
      return { status: 'unknown', reason: 'marker or namespace changed' };
    }
    const row = result.bindings[0];
    const names = new Map<string, string>();
    const shared = result.bindings.length >= limit || result.bindings.some(binding => {
      if (binding.shared === undefined) return false;
      if (!subGraphName || !binding.other || !binding.owner || !binding.ownerName?.startsWith('"')) return true;
      const name = stripLiteral(binding.ownerName);
      if (name === subGraphName || !validateSubGraphName(name).valid) return true;
      const label = JSON.stringify([binding.owner, name]);
      const previous = names.get(binding.other);
      names.set(binding.other, label);
      return previous !== undefined && previous !== label;
    });
    return { hasPrivate: row.hasPrivate !== undefined, shared, complete: row.complete !== undefined };
  }

  function childPattern(scope: ChildScope): string {
    if (scope === 'roots') return '';
    const candidates = scope === 'descendants'
      ? replica(`${rootPayload} FILTER(CONTAINS(STR(?root), "${SKOLEM}"))`)
      : `VALUES ?root { ${graphs([...scope])} } { ${payload} }`;
    return `UNION {
      { ${candidates} }
      { ${memberLinks('?parent')} }
      FILTER(STRSTARTS(STR(?root), CONCAT(STR(?parent), "${SKOLEM}")))
      BIND("child" AS ?kind)
    }`;
  }

  async function readSnapshot(includeNeighborAnchors: boolean, scope: ChildScope): Promise<SnapshotResult> {
    const anchor = union(meta, `<${ual}> <${DKG}merkleRoot> ?hash`);
    // Older collections collapsed all commitments onto the UAL. Detect
    // token metadata independently so that losing a token's commitment
    // cannot silently switch the collection to the collapsed policy.
    const tokens = union(meta, direct.token);
    const snapshot = await store.query(`SELECT DISTINCT ?kind ?copy ?root ?p ?o ?paired ?hash WHERE {
      FILTER EXISTS { ${marker} }
      ${namespaceGuard}
      { { ${links} } OPTIONAL { ${payload} } BIND("member" AS ?kind) }
      ${childPattern(scope)}
      UNION { { ${commitments} } BIND("commitment" AS ?kind) }
      UNION { { ${anchor} } BIND("anchor" AS ?kind) }
      ${includeNeighborAnchors ? `UNION {
        { ${links} }
        ${ownerOfOtherAsset(meta, ual)}
        VALUES ?statusGraph { ${metadata} }
        GRAPH ?statusGraph { ?owner <${DKG}status> "confirmed" }
        VALUES ?anchorGraph { ${metadata} }
        GRAPH ?anchorGraph { ?owner <${DKG}merkleRoot> ?hash }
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

export interface MemberRead {
  status: 'check-members';
  share: ShareEligibility;
  requireCommitment: boolean;
  readSnapshot(scope: ChildScope): Promise<SnapshotResult>;
}

/** Resolve routing once. Every wider member read rechecks the marker and
 * namespace and uses the same UAL, ownership and commitment requirements. */
export async function readLegacyPublication(store: TripleStore, asset: Asset): Promise<Settled | MemberRead> {
  const next = await legacyRoute(store, asset);
  if (!('route' in next)) return next;
  const { share } = next.route;
  const evidence = next.evidence ?? await memberReader(store, next.route, asset.ual).readPublic();
  if ('status' in evidence) return evidence;
  // One statement per linked subject suffices only for local discovery.
  // A supplied root can detect a missing second predicate or descendant.
  if (!evidence.hasPrivate && !evidence.shared && (!asset.merkleRoot || !evidence.complete)) {
    return { status: evidence.complete ? 'present' : 'missing', share };
  }
  const { requireCommitment, includeNeighborAnchors }: MemberCheck = {
    requireCommitment: evidence.hasPrivate, includeNeighborAnchors: evidence.shared,
  };
  return {
    status: 'check-members', share, requireCommitment,
    readSnapshot: scope => memberReader(store, next.route, asset.ual).readSnapshot(includeNeighborAnchors, scope),
  };
}
