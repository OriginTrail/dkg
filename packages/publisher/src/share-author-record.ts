// SPDX-License-Identifier: Apache-2.0

/**
 * How the record of a shared-memory share names its author.
 *
 * `prov:wasAttributedTo <did:dkg:agent:…>` is written only for an author this
 * node knows: its own agent, the signer of the share's envelope, or the signer
 * of the asset's author seal. A name that came without such a proof is kept
 * as `dkg:claimedAuthor` instead, so readers can still show it, and can tell
 * the two apart. A record holds one name: two records are compared by it.
 *
 * A sync carries the record of a share without its envelope or its seal. So the
 * names in a synced record are claims here ({@link receivedShareAuthorRows}).
 * On the wire both forms keep the one name every version reads
 * ({@link servedShareAuthorPredicate}); each receiver judges for itself.
 *
 * Rows stored before this distinction carry no mark. Who may read the private
 * part of a share, and who may send its next version, goes by the publisher
 * peer id and the asset's UAL, never by a name here. The one decision that looks
 * at the record: which share of the same version gives way to one its author
 * signed ({@link shareGivesWayToItsAuthor}).
 */

import { toAgentDid } from '@origintrail-official/dkg-core';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { workspaceOperationSubject } from './workspace-metadata-subjects.js';

export const SHARE_AUTHOR_PREDICATE = 'http://www.w3.org/ns/prov#wasAttributedTo';
export const SHARE_CLAIMED_AUTHOR_PREDICATE = 'http://dkg.io/ontology/claimedAuthor';
/** Says that a known author is proven by the asset's seal alone, in a share that nobody signed. */
const SHARE_AUTHOR_PROOF_PREDICATE = 'http://dkg.io/ontology/authorProof';

const SHARED_MEMORY_META_SUFFIX = '/_shared_memory_meta';

export interface ShareAuthorNames {
  /** An author this node knows. */
  readonly agentAddress?: string;
  /** Without {@link agentAddress}: the author the share names without a proof this node could check. */
  readonly claimedAgentAddress?: string;
  /** The publisher's peer id as an RDF literal. */
  readonly publisherLiteral: string;
}

/** The row that names the author of the share `subject`; the publisher's peer id where there is no name at all. */
export function shareAuthorRow(subject: string, names: ShareAuthorNames, graph: string): Quad {
  const { agentAddress, claimedAgentAddress, publisherLiteral } = names;
  if (agentAddress) return { subject, predicate: SHARE_AUTHOR_PREDICATE, object: toAgentDid(agentAddress), graph };
  return claimedAgentAddress
    ? { subject, predicate: SHARE_CLAIMED_AUTHOR_PREDICATE, object: toAgentDid(claimedAgentAddress), graph }
    : { subject, predicate: SHARE_AUTHOR_PREDICATE, object: publisherLiteral, graph };
}

/** The row beside {@link shareAuthorRow} for a share whose author only the seal proves. */
export function authorProvenBySealRow(contextGraphId: string, shareOperationId: string, graph: string): Quad {
  return { subject: workspaceOperationSubject(contextGraphId, shareOperationId), predicate: SHARE_AUTHOR_PROOF_PREDICATE, object: '"seal"', graph };
}

/** Synced shared-memory metadata, with the authors it names as claims. A peer id (a literal) stays as it is. */
export function receivedShareAuthorRows(rows: readonly Quad[]): Quad[] {
  return rows.map((row) => (
    row.predicate === SHARE_AUTHOR_PREDICATE
    && !row.object.startsWith('"')
    && row.graph.endsWith(SHARED_MEMORY_META_SUFFIX)
      ? { ...row, predicate: SHARE_CLAIMED_AUTHOR_PREDICATE }
      : row
  ));
}

/** The predicate a stored row is served under in a sync. */
export function servedShareAuthorPredicate(predicate: string): string {
  return predicate === SHARE_CLAIMED_AUTHOR_PREDICATE ? SHARE_AUTHOR_PREDICATE : predicate;
}

/** Whether a row names a share's author, known or claimed. */
export function isShareAuthorPredicate(predicate: string): boolean {
  return predicate === SHARE_AUTHOR_PREDICATE || predicate === SHARE_CLAIMED_AUTHOR_PREDICATE;
}

/**
 * Whether the share that these operation records describe gives way to one of the
 * same version that its author signed. With other content it does when its author
 * is only claimed. With the same content it does unless the author signed it too,
 * so that two nodes of one author never take turns.
 */
export async function shareGivesWayToItsAuthor(
  store: Pick<TripleStore, 'query'>, metaGraph: string, contextGraphId: string,
  shareOperationIds: readonly string[], author: string, sameContent: boolean,
): Promise<boolean> {
  const operations = shareOperationIds.map((id) => `<${workspaceOperationSubject(contextGraphId, id)}>`);
  const result = await store.query(
    `SELECT ?operation ?name ?value WHERE { GRAPH <${metaGraph}> { VALUES ?operation { ${operations.join(' ')} } `
      + `?operation ?name ?value . FILTER(?name IN (<${SHARE_AUTHOR_PREDICATE}>, <${SHARE_CLAIMED_AUTHOR_PREDICATE}>, <${SHARE_AUTHOR_PROOF_PREDICATE}>)) } }`,
    { source: 'publisher.swm.shareAuthorNames' },
  );
  if (result.type !== 'bindings') return false;
  const names = result.bindings.filter((row) => row['name'] !== SHARE_AUTHOR_PROOF_PREDICATE);
  if (!sameContent) return names.length > 0 && names.every((row) => row['name'] === SHARE_CLAIMED_AUTHOR_PREDICATE);
  const bySeal = new Set(result.bindings.filter((row) => !names.includes(row)).map((row) => row['operation']));
  return !names.some((row) => (
    row['name'] === SHARE_AUTHOR_PREDICATE && row['value'] === toAgentDid(author) && !bySeal.has(row['operation'])
  ));
}
