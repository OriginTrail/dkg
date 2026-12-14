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
  formatSparqlTerm,
  sparqlString,
  unwrapIri,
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
 * Replace the definition in a graph's root `_meta` with the supplied VALUES and keep
 * the member list this node holds: the root's member-list rows and the
 * delegations are not touched. DELETE and INSERT execute in one atomic MODIFY.
 */
export function replaceCuratorMetaDefinitionSparql(
  contextGraphId: string,
  metaGraph: string,
  snapshot: readonly Quad[],
): string {
  const root = assertSafeIri(contextGraphDataGraphUri(contextGraphId));
  const memberList = MEMBER_LIST_ROOT_PREDICATES.map((predicate) => `<${assertSafeIri(predicate)}>`).join(', ');
  return selectiveReplacement(metaGraph, snapshot, `
    GRAPH <${assertSafeIri(metaGraph)}> {
      <${root}> ?stalePredicate ?staleObject .
      FILTER (?stalePredicate NOT IN (${memberList}))
    }
    BIND(<${root}> AS ?staleSubject)
  `);
}

/**
 * Replace only the curator-replicated portion of a CG's root `_meta` graph.
 * `dkg:revokedAgent` is deliberately retained as a node-local tombstone.
 */
export function replaceCuratorMetaProjectionSparql(
  contextGraphId: string,
  metaGraph: string,
  snapshot: readonly Quad[],
): string {
  const contextGraphUri = assertSafeIri(contextGraphDataGraphUri(contextGraphId));
  const delegationPrefix = `did:dkg:agent-delegation:${contextGraphId}:`;
  assertSafeIri(metaGraph);
  // Discover delegation subjects through their protocol predicates, not a scan
  // of all KA lifecycle metadata. Even a damaged one-field delegation is found;
  // all its extension rows are removed with it. An unknown-only orphan cannot
  // grant access and is outside the authoritative delegation projection.
  const anchors = DELEGATION_SUBJECT_PREDICATES.map(predicate => `<${assertSafeIri(predicate)}>`).join(' ');
  // sparql-scan-allow: R4 -- subjects are bound to the CG root or indexed delegation-predicate matches; unrelated KA metadata is never enumerated.
  return selectiveReplacement(metaGraph, snapshot, `
      { SELECT DISTINCT ?staleSubject ?stalePredicate ?staleObject WHERE {
        {
          GRAPH <${metaGraph}> {
            <${contextGraphUri}> ?stalePredicate ?staleObject .
            FILTER (?stalePredicate != <${DKG_ONTOLOGY.DKG_REVOKED_AGENT}>)
          }
          BIND(<${contextGraphUri}> AS ?staleSubject)
        }
        UNION
        {
          GRAPH <${metaGraph}> {
            VALUES ?anchor { ${anchors} }
            ?staleSubject ?anchor ?authorityValue .
            FILTER(STRSTARTS(STR(?staleSubject), ${JSON.stringify(delegationPrefix)}))
            ?staleSubject ?stalePredicate ?staleObject .
          }
        }
      } }
  `);
}

/** One atomic replacement envelope; selection policies stay in their builders. */
function selectiveReplacement(metaGraph: string, snapshot: readonly Quad[], staleRows: string): string {
  const freshRows = replacementValues(snapshot);
  assertSafeIri(metaGraph);
  // Embedded Oxigraph currently loses overlapping delete/insert rows; keep
  // exact overlap exclusion in one place until its regression passes without it.
  return `DELETE {
    GRAPH <${metaGraph}> { ?staleSubject ?stalePredicate ?staleObject . }
  }
  INSERT {
    GRAPH <${metaGraph}> { ?freshSubject ?freshPredicate ?freshObject . }
  }
  WHERE {
    {
      ${staleRows}
      FILTER NOT EXISTS {
        ${freshRows}
        FILTER(sameTerm(?freshSubject, ?staleSubject) && sameTerm(?freshPredicate, ?stalePredicate) && sameTerm(?freshObject, ?staleObject))
      }
    }
    UNION
    {
      ${freshRows}
    }
  }`;
}

/**
 * Bind IRIs from data columns, separately from literal objects. This keeps
 * the changelog guard's scan of IRI references limited to the fixed update
 * template and its validated graph. No payload variable names a graph.
 * Validate each term in its RDF position before serializing the data row.
 */
function replacementValues(snapshot: readonly Quad[]): string {
  const rows = snapshot.map(quad => {
    const subject = formatSparqlTerm(quad.subject, { position: 'subject' });
    const predicate = formatSparqlTerm(quad.predicate, { position: 'predicate' });
    const object = formatSparqlTerm(quad.object, { position: 'object' });
    const objectColumns = object.startsWith('<')
      ? `${sparqlString(unwrapIri(object))} true`
      : `${object} false`;
    return `(${sparqlString(unwrapIri(subject))} ${sparqlString(unwrapIri(predicate))} ${objectColumns})`;
  });
  return `VALUES (?subjectIri ?predicateIri ?objectTerm ?isIriObject) { ${rows.join('\n')} }
    BIND(IRI(?subjectIri) AS ?freshSubject)
    BIND(IRI(?predicateIri) AS ?freshPredicate)
    BIND(IF(?isIriObject, IRI(?objectTerm), ?objectTerm) AS ?freshObject)`;
}
