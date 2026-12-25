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
  DKG_ONTOLOGY,
} from '@origintrail-official/dkg-core';
import { PreparedSubjectProjection, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { stripLiteral } from './dkg-agent-utils.js';
import { RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1 } from './private-roster-version.js';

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

/** The newest version of the member roster in these rows, 0 without one. */
export function rosterVersionIn(contextGraphId: string, rows: readonly Quad[]): bigint {
  const root = contextGraphDataGraphUri(contextGraphId);
  return rows
    .filter((quad) => quad.subject === root && quad.predicate === RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1)
    .map((quad) => stripLiteral(quad.object)).filter((value) => /^[0-9]+$/u.test(value)).map(BigInt)
    .reduce((newest, version) => (version > newest ? version : newest), 0n);
}

/**
 * The removals among the `held` rows that stay when the owner's own answer
 * replaces them. One goes when the owner has approved the agent again: the
 * answer lists it as a member, doesn't name its removal, and has a newer
 * roster version than this node. With an equal version, an older one, or none
 * here, the answer may be from before the removal. On a node of the owner all
 * removals stay, because it may have removed the member itself and the node
 * that answers doesn't know.
 */
export function removalsKeptFrom(
  host: object, contextGraphId: string, held: readonly Quad[], answer: readonly Quad[],
): Quad[] {
  const node = host as { readonly peerId: string; readonly localAgents?: ReadonlyMap<string, unknown> };
  const root = contextGraphDataGraphUri(contextGraphId);
  const valuesOf = (...predicates: readonly string[]) => new Set(answer
    .filter((quad) => quad.subject === root && predicates.includes(quad.predicate))
    .map((quad) => stripLiteral(quad.object).trim().toLowerCase()));
  const removals = held.filter((quad) => quad.subject === root && quad.predicate === DKG_ONTOLOGY.DKG_REVOKED_AGENT);
  const heldVersion = rosterVersionIn(contextGraphId, held);
  const owners = valuesOf(DKG_ONTOLOGY.DKG_CURATOR);
  if (
    heldVersion === 0n
    || rosterVersionIn(contextGraphId, answer) <= heldVersion
    || [node.peerId, ...node.localAgents?.keys() ?? []].some((id) => owners.has(`did:dkg:agent:${id}`.toLowerCase()))
  ) return removals;
  const listed = valuesOf(DKG_ONTOLOGY.DKG_ALLOWED_AGENT, DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT);
  const removed = valuesOf(DKG_ONTOLOGY.DKG_REVOKED_AGENT);
  return removals.filter((quad) => {
    const agent = stripLiteral(quad.object).trim().toLowerCase();
    return !listed.has(agent) || removed.has(agent);
  });
}

/** {@link removalsKeptFrom} the stored rows, or undefined when all of them stay. */
export async function readRemovalsToKeep(
  host: { readonly store: TripleStore }, contextGraphId: string, metaGraph: string, answer: readonly Quad[],
): Promise<Quad[] | undefined> {
  const root = contextGraphDataGraphUri(contextGraphId);
  const predicates = [DKG_ONTOLOGY.DKG_REVOKED_AGENT, RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1];
  const result = await host.store.query(`
    SELECT ?p ?o WHERE {
      GRAPH <${assertSafeIri(metaGraph)}> {
        VALUES ?p { ${predicates.map((predicate) => `<${assertSafeIri(predicate)}>`).join(' ')} }
        <${assertSafeIri(root)}> ?p ?o .
      }
    }
  `, { source: 'agent.metaRefresh.readRemovals' });
  if (result.type !== 'bindings') throw new Error('Curator metadata replacement requires the stored removals');
  const held = result.bindings.map((row) => ({ subject: root, predicate: row['p']!, object: row['o']!, graph: metaGraph }));
  const kept = removalsKeptFrom(host, contextGraphId, held, answer);
  return kept.length === held.filter(({ predicate }) => predicate === DKG_ONTOLOGY.DKG_REVOKED_AGENT).length
    ? undefined
    : kept;
}

/**
 * A definition-only refresh keeps the local member list. For an authoritative
 * snapshot, also replace delegations with any protocol anchor (including
 * timestamp-only remnants), retaining the node-local root revocation rows, or
 * only `keptRemovals` when the owner took some of them back.
 */
export function prepareCuratorMetaReplacement(
  contextGraphId: string, graph: string, snapshot: readonly Quad[], keepLocalMembers: boolean,
  keptRemovals?: readonly Quad[],
) {
  const root = contextGraphDataGraphUri(contextGraphId);
  return new PreparedSubjectProjection(keepLocalMembers
    ? { graph, root, keepPredicates: MEMBER_LIST_ROOT_PREDICATES }
    : {
      graph, root, keepPredicates: keptRemovals === undefined ? [DKG_ONTOLOGY.DKG_REVOKED_AGENT] : [],
      related: { subjectPrefix: memberDelegationPrefix(contextGraphId), anchors: DELEGATION_SUBJECT_PREDICATES },
    }, [...snapshot, ...keptRemovals ?? []]);
}
