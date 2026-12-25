// SPDX-License-Identifier: Apache-2.0

/**
 * The member list in a context graph's root `_meta`, and who a node takes it
 * from.
 *
 * A node takes a public graph's definition from any peer that holds it (the
 * RFC-64 metadata bootstrap, a Core's hosted copy): the definition is checked
 * against the policy the node accepted, and the chain-registration claims are
 * stripped. The member list is the curator's to state: the agents allowed to
 * write, the participants, the allowed peers, the revocations and the agents'
 * delegations. A node takes it only from the curator: through the join
 * approval, through the curator refresh, or from a node a share signed by the
 * owner's wallet ties to the graph. A snapshot served by any other peer adds
 * the definition only and leaves the member list the node holds as it is.
 */

import {
  assertSafeIri,
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  DKG_ONTOLOGY,
  sparqlString,
} from '@origintrail-official/dkg-core';
import { PreparedSubjectProjection, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { stripLiteral } from './dkg-agent-utils.js';

/** The root `_meta` predicates of a graph's member list. */
export const MEMBER_LIST_ROOT_PREDICATES: readonly string[] = Object.freeze([
  DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
  DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT,
  DKG_ONTOLOGY.DKG_ALLOWED_PEER,
  DKG_ONTOLOGY.DKG_REVOKED_AGENT,
]);

/**
 * Every root predicate that says who may access a graph: the member list and
 * the legacy identity-id participants. A graph's own `_meta` is the only graph
 * that states them.
 */
export const ACCESS_ROW_ROOT_PREDICATES: ReadonlySet<string> = new Set([
  ...MEMBER_LIST_ROOT_PREDICATES,
  DKG_ONTOLOGY.DKG_PARTICIPANT_IDENTITY_ID,
]);

/** Include delegations that retain only timestamps after an interrupted write. */
export const DELEGATION_SUBJECT_PREDICATES: readonly string[] = Object.freeze([
  DKG_ONTOLOGY.DKG_DELEGATION_AGENT,
  DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT,
  DKG_ONTOLOGY.DKG_DELEGATION_EXPIRES_AT,
  DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER,
  DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_KEY,
]);

/** The subject prefix of a graph's agent delegations. */
export function memberDelegationPrefix(contextGraphId: string): string {
  return `did:dkg:agent-delegation:${contextGraphId}:`;
}

/** Whether a row of the graph's root `_meta` belongs to its member list. */
export function isMemberListQuad(contextGraphId: string, quad: Quad): boolean {
  if (quad.subject.startsWith(memberDelegationPrefix(contextGraphId))) return true;
  return quad.subject === contextGraphDataGraphUri(contextGraphId)
    && MEMBER_LIST_ROOT_PREDICATES.includes(quad.predicate);
}

/** The snapshot without its member list: what a peer other than the curator contributes. */
export function withoutMemberList(contextGraphId: string, snapshot: readonly Quad[]): Quad[] {
  return snapshot.filter((quad) => !isMemberListQuad(contextGraphId, quad));
}

/** The member-list rows of a snapshot. */
export function memberListOf(contextGraphId: string, snapshot: readonly Quad[]): Quad[] {
  return snapshot.filter((quad) => isMemberListQuad(contextGraphId, quad));
}

/**
 * The snapshot with its revocations applied instead of kept: without the
 * revocation rows and without the agents they name. A revocation this node
 * stores outlasts every later snapshot ({@link prepareCuratorMetaReplacement}),
 * so an agent that was removed and approved again would stay off this node's
 * list. Leaving its rows out keeps it off the list for as long as the owner does.
 */
export function withoutRevokedMembers(contextGraphId: string, snapshot: readonly Quad[]): Quad[] {
  const root = contextGraphDataGraphUri(contextGraphId);
  const agentOf = (quad: Quad) => stripLiteral(quad.object).trim().toLowerCase();
  const ofRoot = (quad: Quad, ...predicates: string[]) => quad.subject === root && predicates.includes(quad.predicate);
  const revoked = new Set(snapshot.filter((quad) => ofRoot(quad, DKG_ONTOLOGY.DKG_REVOKED_AGENT)).map(agentOf));
  return snapshot.filter((quad) => !ofRoot(quad, DKG_ONTOLOGY.DKG_REVOKED_AGENT) && !(
    ofRoot(quad, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT) && revoked.has(agentOf(quad))
  ));
}

/**
 * Whether the store already holds exactly what an authoritative replacement
 * with `snapshot` would leave, so that it needs no write. The revocations the
 * replacement keeps don't count; `snapshot` carries none.
 */
export async function holdsCuratorProjection(
  store: TripleStore, contextGraphId: string, snapshot: readonly Quad[],
): Promise<boolean> {
  const graph = `<${assertSafeIri(contextGraphMetaGraphUri(contextGraphId))}>`;
  const root = `<${assertSafeIri(contextGraphDataGraphUri(contextGraphId))}>`;
  const anchors = DELEGATION_SUBJECT_PREDICATES.map((predicate) => `<${assertSafeIri(predicate)}>`).join(' ');
  // sparql-scan-allow: R4 -- subject discovery uses indexed predicate anchors in one graph.
  const result = await store.query(`
    SELECT DISTINCT ?s ?p ?o WHERE {
      { GRAPH ${graph} { ${root} ?p ?o . FILTER(?p != <${DKG_ONTOLOGY.DKG_REVOKED_AGENT}>) } BIND(${root} AS ?s) }
      UNION
      { GRAPH ${graph} {
        VALUES ?anchor { ${anchors} }
        ?s ?anchor ?anchorValue .
        FILTER(STRSTARTS(STR(?s), ${sparqlString(memberDelegationPrefix(contextGraphId))}))
        ?s ?p ?o .
      } }
    }
  `, { source: 'agent.metaRefresh.readHeldProjection' });
  if (result.type !== 'bindings') return false;
  const rowKey = (subject?: string, predicate?: string, object?: string) => JSON.stringify([subject, predicate, object]);
  const held = new Set(result.bindings.map((row) => rowKey(row['s'], row['p'], row['o'])));
  const wanted = new Set(snapshot.map((quad) => rowKey(quad.subject, quad.predicate, quad.object)));
  return held.size === wanted.size && [...wanted].every((key) => held.has(key));
}

/** Whether the snapshot's root names `curatorAddress` (an EVM address) as its curator. */
export function snapshotNamesCurator(
  contextGraphId: string,
  snapshot: readonly Quad[],
  curatorAddress: string,
): boolean {
  const root = contextGraphDataGraphUri(contextGraphId);
  const expected = `did:dkg:agent:${curatorAddress.toLowerCase()}`;
  return snapshot.some((quad) => (
    quad.subject === root
    && quad.predicate === DKG_ONTOLOGY.DKG_CURATOR
    && stripLiteral(quad.object).trim().toLowerCase() === expected
  ));
}

/** A local revocation alone must not prevent a relayed member list from filling an empty one. */
export async function hasLocalMemberList(
  store: TripleStore,
  metaGraph: string,
  contextGraphUri: string,
): Promise<boolean> {
  const kept = MEMBER_LIST_ROOT_PREDICATES.filter((predicate) => predicate !== DKG_ONTOLOGY.DKG_REVOKED_AGENT);
  const result = await store.query(`
    ASK WHERE {
      GRAPH <${assertSafeIri(metaGraph)}> {
        <${assertSafeIri(contextGraphUri)}> ?p ?o .
        VALUES ?p { ${kept.map((predicate) => `<${assertSafeIri(predicate)}>`).join(' ')} }
      }
    }
  `, { source: 'agent.metaRefresh.readLocalMemberList' });
  if (result.type !== 'boolean' || typeof result.value !== 'boolean') {
    throw new Error('Curator metadata replacement requires a boolean member-list result');
  }
  return result.value;
}

/**
 * A definition-only refresh keeps the local member list. For an authoritative
 * snapshot, also replace delegations with any protocol anchor (including
 * timestamp-only remnants), retaining the node-local root revocation rows.
 */
export function prepareCuratorMetaReplacement(
  contextGraphId: string, graph: string, snapshot: readonly Quad[], keepLocalMembers: boolean,
) {
  const root = contextGraphDataGraphUri(contextGraphId);
  return new PreparedSubjectProjection(keepLocalMembers
    ? { graph, root, keepPredicates: MEMBER_LIST_ROOT_PREDICATES }
    : {
      graph, root, keepPredicates: [DKG_ONTOLOGY.DKG_REVOKED_AGENT],
      related: { subjectPrefix: memberDelegationPrefix(contextGraphId), anchors: DELEGATION_SUBJECT_PREDICATES },
    }, snapshot);
}
