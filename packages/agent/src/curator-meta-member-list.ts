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
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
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

/** A partial delegation may contain only timestamps; both replacement paths discover it. */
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

/** The member-list rows of the graph's root this node holds, revocations aside (read separately). */
export async function readLocalMemberListRootRows(
  store: TripleStore,
  metaGraph: string,
  contextGraphUri: string,
): Promise<Quad[]> {
  const kept = MEMBER_LIST_ROOT_PREDICATES.filter((predicate) => predicate !== DKG_ONTOLOGY.DKG_REVOKED_AGENT);
  const result = await store.query(`
    SELECT ?p ?o WHERE {
      GRAPH <${assertSafeIri(metaGraph)}> {
        <${assertSafeIri(contextGraphUri)}> ?p ?o .
        VALUES ?p { ${kept.map((predicate) => `<${assertSafeIri(predicate)}>`).join(' ')} }
      }
    }
  `, { source: 'agent.metaRefresh.readLocalMemberList' });
  if (result.type !== 'bindings') throw new Error('Curator metadata replacement requires control-plane bindings');
  return result.bindings
    .filter((row) => typeof row['p'] === 'string' && typeof row['o'] === 'string')
    .map((row) => ({ subject: contextGraphUri, predicate: row['p']!, object: row['o']!, graph: metaGraph }));
}

/**
 * Replace the definition in a graph's root `_meta` with the staged one and keep
 * the member list this node holds: the root's member-list rows and the
 * delegations are not touched. A row the staged definition repeats stays in
 * place instead of being deleted and inserted again, so the result does not
 * depend on the order in which a store applies the two halves.
 */
export function replaceCuratorMetaDefinitionSparql(
  contextGraphId: string,
  metaGraph: string,
  stagingGraph: string,
): string {
  const root = assertSafeIri(contextGraphDataGraphUri(contextGraphId));
  assertSafeIri(metaGraph);
  assertSafeIri(stagingGraph);
  const memberList = MEMBER_LIST_ROOT_PREDICATES.map((predicate) => `<${assertSafeIri(predicate)}>`).join(', ');
  return `DELETE {
    GRAPH <${metaGraph}> { <${root}> ?stalePredicate ?staleObject . }
  }
  INSERT {
    GRAPH <${metaGraph}> { ?freshSubject ?freshPredicate ?freshObject . }
  }
  WHERE {
    {
      GRAPH <${metaGraph}> {
        <${root}> ?stalePredicate ?staleObject .
        FILTER (?stalePredicate NOT IN (${memberList}))
        FILTER NOT EXISTS { GRAPH <${stagingGraph}> { <${root}> ?stalePredicate ?staleObject . } }
      }
    }
    UNION
    {
      GRAPH <${stagingGraph}> { ?freshSubject ?freshPredicate ?freshObject . }
    }
  }`;
}

/**
 * Replace only the curator-replicated portion of a CG's root `_meta` graph.
 * `dkg:revokedAgent` is deliberately retained as a node-local tombstone.
 */
export function replaceCuratorMetaProjectionSparql(
  contextGraphId: string,
  metaGraph: string,
  stagingGraph: string,
): string {
  const contextGraphUri = assertSafeIri(contextGraphDataGraphUri(contextGraphId));
  const delegationPrefix = `did:dkg:agent-delegation:${contextGraphId}:`;
  assertSafeIri(metaGraph);
  assertSafeIri(stagingGraph);
  // sparql-scan-allow: R4 -- exact CG root plus subjects selected by the shared delegation predicate policy;
  // no per-KA metadata walk. The INSERT side reads only this validated control snapshot's scratch graph.
  return `DELETE {
    GRAPH <${metaGraph}> { ?staleSubject ?stalePredicate ?staleObject . }
  }
  INSERT {
    GRAPH <${metaGraph}> { ?freshSubject ?freshPredicate ?freshObject . }
  }
  WHERE {
    {
      GRAPH <${metaGraph}> {
        {
          <${contextGraphUri}> ?stalePredicate ?staleObject .
          FILTER (?stalePredicate != <${DKG_ONTOLOGY.DKG_REVOKED_AGENT}>)
          BIND (<${contextGraphUri}> AS ?staleSubject)
        }
        UNION
        {
          VALUES ?delegationPredicate {
            ${DELEGATION_SUBJECT_PREDICATES.map(predicate => `<${predicate}>`).join(' ')}
          }
          ?staleSubject ?delegationPredicate ?delegationValue ; ?stalePredicate ?staleObject .
          FILTER (STRSTARTS(STR(?staleSubject), ${JSON.stringify(delegationPrefix)}))
        }
      }
      FILTER NOT EXISTS {
        GRAPH <${stagingGraph}> { ?staleSubject ?stalePredicate ?staleObject . }
      }
    }
    UNION
    {
      GRAPH <${stagingGraph}> { ?freshSubject ?freshPredicate ?freshObject . }
    }
  }`;
}
