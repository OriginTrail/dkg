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
// Allow another bounded set of rows for those, with the same byte ceiling.
const MEMBER_SNAPSHOT_MAX_ROWS = 2 * EXACT_GRAPH_EXPORT_MAX_ROWS;
export type Asset = AssetInNamespace & { onChainCgId: string; merkleRoot?: Uint8Array };
const ENTITY_PREDICATES = [DKG_ROOT_ENTITY_LEGACY, DKG_ENTITY];
const entityValues = ENTITY_PREDICATES.map(predicate => `<${predicate}>`).join(' ');
const routeFacts = ['marked', 'held', 'missing', 'detail', 'private', 'shared'] as const;
type RouteFact = typeof routeFacts[number];
const routeFact = (fact: RouteFact) => `"${fact}"`;
const isRouteFact = (value: string): value is RouteFact => routeFacts.some(fact => fact === value);
export type Status = 'present' | 'missing' | 'unknown';
type MemberCheck = { hasPrivate: boolean; shared: boolean };
export type ShareEligibility = { mode: 'skip' } | { mode: 'eligible'; replicas: readonly string[] };
type Route = {
  data: string[]; meta: string[]; subGraphName?: string; marker: string; namespaceGuard: string;
  // Only an established namespace can authorize consuming an old share.
  share: ShareEligibility;
};

type Members = { status: 'check-members'; requirement: MemberCheck };
type Settled =
  | { status: 'unknown'; reason: string }
  | { status: 'unmarked' }
  | { status: 'present' | 'missing'; share: ShareEligibility };
type Discovery = Settled
  | ({ route: Route } & ({ status: 'check-public' } | Members));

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
    VALUES ?otherPredicate { ${entityValues} }
    ?other ?otherPredicate ?root .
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

const entity = `VALUES ?entityPredicate { ${entityValues} }`;
const directLink = (ual: string, variable: '?root' | '?parent') => `${entity} <${ual}> ?entityPredicate ${variable}`;
const graphs = (iris: string[]) => iris.map(iri => `<${assertSafeIri(iri)}>`).join(' ');
const rootPayload = `?root ?p ?o ${publishedContentFilter('?p')}`;
const directCommitment = (ual: string) => `<${ual}> <${DKG}privateMerkleRoot> ?hash`;
// The last commitment may have disappeared while the publisher's count
// survives. Legacy data includes both typed integers and plain literals.
const privateCount = (subject: string) => `${subject} <${DKG}privateTripleCount> ?privateCount .
  FILTER(<http://www.w3.org/2001/XMLSchema#integer>(STR(?privateCount)) > 0)`;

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
        UNION { ${privateCount(`<${ual}>`)} BIND(${routeFact('private')} AS ?fact) }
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
  if (!facts.has('marked')) return { status: 'unmarked' };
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
  const hasPrivate = facts.has('private');
  const shared = facts.has('shared');
  if (!hasPrivate && !shared && !facts.has('detail') && inferred === undefined) {
    const complete = facts.has('held') && !facts.has('missing');
    return { status: complete ? 'present' : 'missing', share: { mode: 'eligible', replicas: publishedGraphs.replicas } };
  }
  const marker = union(meta, `<${ual}> <${DKG}status> "confirmed"`);
  const labels = union(meta, `<${ual}> <${DKG}subGraphName> ?name`);
  const namespaceGuard = hint !== undefined ? '' : inferred === undefined
    ? `FILTER NOT EXISTS { ${labels} }`
    : `FILTER EXISTS { ${labels} }
       FILTER NOT EXISTS { { ${labels} } FILTER(STR(?name) != ${sparqlString(inferred)}) }`;
  const route: Route = {
    marker, meta, namespaceGuard, subGraphName,
    data: inferred === undefined ? publishedGraphs.data : legacyPublishedGraphs({ ...asset, subGraphName: inferred }).data,
    share: inferred === undefined ? { mode: 'eligible', replicas: publishedGraphs.replicas } : { mode: 'skip' },
  };
  // Discovery sees counts on the UAL only. With token membership, let
  // readPublic check token counts across both metadata partitions before
  // a shared subject can be accepted against a public-only anchor.
  if (hasPrivate || (shared && !subGraphName && !facts.has('detail'))) {
    return { status: 'check-members', requirement: { hasPrivate, shared }, route };
  }
  return { status: 'check-public', route };
}

export type PrivateSnapshot = {
  kind: 'complete';
  tokenLayout: boolean;
  members: Set<string>; paired: Set<string>;
  privateRoots: Set<string>; anchors: Set<string>; invalidAnchor: boolean; neighbors: Set<string>; quads: Quad[];
};
type SnapshotResult = PrivateSnapshot | { kind: 'unknown' | 'missing' };

type PublicEvidence = Members | { status: 'present' | 'missing' } | { status: 'unknown'; reason: string };

export const SKOLEM = '/.well-known/genid/';
export type ChildScope = 'roots' | 'descendants' | ReadonlySet<string>;

function memberReader(store: TripleStore, { meta, data, marker, namespaceGuard, subGraphName }: Route, ual: string) {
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
  const metadata = graphs(meta);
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

  // A token always forces the guarded read. Count and membership may
  // survive in different partitions, even if no commitment did.
  const privateEvidence = `${commitments}
    UNION ${union(meta, privateCount(`<${ual}>`))}
    UNION {
      VALUES ?memberGraph { ${metadata} }
      GRAPH ?memberGraph { ?counted <${DKG}partOf> <${ual}> }
      VALUES ?countGraph { ${metadata} }
      GRAPH ?countGraph { ${privateCount('?counted')} }
    }`;

  async function readPublic(): Promise<PublicEvidence> {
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
      : `OPTIONAL { FILTER EXISTS { { ${links} } ${otherAsset(meta, ual)} } BIND(1 AS ?shared) }`;
    const result = await store.query(`SELECT DISTINCT ?marked ?complete ?hasPrivate ?shared ?other ?owner ?ownerName WHERE {
      { ${marker} }
      ${namespaceGuard}
      BIND(1 AS ?marked)
      OPTIONAL { FILTER EXISTS { ${privateEvidence} } BIND(1 AS ?hasPrivate) }
      ${ownership}
      OPTIONAL {
        FILTER NOT EXISTS { ${privateEvidence} }
        FILTER EXISTS { ${links} }
        FILTER NOT EXISTS { ${orphaned} }
        FILTER NOT EXISTS { { ${links} } FILTER NOT EXISTS { ${payload} } }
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
    const hasPrivate = row.hasPrivate !== undefined;
    if (hasPrivate || shared) return { status: 'check-members', requirement: { hasPrivate, shared } };
    return { status: row.complete !== undefined ? 'present' : 'missing' };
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

  async function readSnapshot(requirement: MemberCheck, scope: ChildScope): Promise<SnapshotResult> {
    const anchor = union(meta, `<${ual}> <${DKG}merkleRoot> ?hash`);
    // Older collections collapsed all commitments onto the UAL. Detect
    // token metadata independently so that losing a token's commitment
    // cannot silently switch the collection to the collapsed policy.
    const tokens = union(meta, `?entry <${DKG}partOf> <${ual}>`);
    const snapshot = await store.query(`SELECT DISTINCT ?kind ?copy ?root ?p ?o ?paired ?hash WHERE {
      FILTER EXISTS { ${marker} }
      ${namespaceGuard}
      { { ${links} } OPTIONAL { ${payload} } BIND("member" AS ?kind) }
      ${childPattern(scope)}
      UNION { { ${commitments} } BIND("commitment" AS ?kind) }
      UNION { { ${anchor} } BIND("anchor" AS ?kind) }
      ${requirement.shared ? `UNION {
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
  hasPrivate: boolean;
  readSnapshot(scope: ChildScope): Promise<SnapshotResult>;
}

/** Resolve routing once. Every wider member read rechecks the marker and
 * namespace and uses the same UAL, ownership and commitment requirements. */
export async function readLegacyPublication(store: TripleStore, asset: Asset): Promise<Settled | MemberRead> {
  const next = await legacyRoute(store, asset);
  if (!('route' in next)) return next;
  const { share } = next.route;
  const reader = memberReader(store, next.route, asset.ual);
  const evidence = next.status === 'check-public' ? await reader.readPublic() : next;
  if (evidence.status === 'unknown') return evidence;
  if (evidence.status !== 'check-members') return { status: evidence.status, share };
  const { requirement } = evidence;
  return {
    status: 'check-members', share, hasPrivate: requirement.hasPrivate,
    readSnapshot: scope => reader.readSnapshot(requirement, scope),
  };
}
