// SPDX-License-Identifier: Apache-2.0

/**
 * How the record of a shared-memory share names its author.
 *
 * `prov:wasAttributedTo <did:dkg:agent:…>` is written only for an author this
 * node knows: its own agent, the signer of the share's envelope, or the signer
 * of the asset's author seal. A name that came without such a proof is kept
 * beside it as `dkg:claimedAuthor`, so readers can still show it, and can tell
 * the two apart.
 *
 * A sync carries the record of a share without its envelope or its seal. So the
 * names in a synced record are claims here ({@link receivedShareAuthorRows}).
 * On the wire both forms keep the one name every version reads
 * ({@link servedShareAuthorPredicate}); each receiver judges for itself.
 *
 * Rows stored before this distinction carry no mark. No decision rests on
 * either form: who may replace a share, and who may read its private part, goes
 * by the publisher peer id and the asset's UAL.
 */

import { toAgentDid } from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';

export const SHARE_AUTHOR_PREDICATE = 'http://www.w3.org/ns/prov#wasAttributedTo';
export const SHARE_CLAIMED_AUTHOR_PREDICATE = 'http://dkg.io/ontology/claimedAuthor';

const SHARED_MEMORY_META_SUFFIX = '/_shared_memory_meta';

export interface ShareAuthorNames {
  /** An author this node knows. */
  readonly agentAddress?: string;
  /** An author the share names without a proof this node could check. */
  readonly claimedAgentAddress?: string;
  /** The publisher's peer id as an RDF literal. */
  readonly publisherLiteral: string;
}

/** The rows that name the author of the share `subject`; the publisher's peer id where there is no name at all. */
export function shareAuthorRows(subject: string, names: ShareAuthorNames, graph: string): Quad[] {
  const { agentAddress, claimedAgentAddress, publisherLiteral } = names;
  const rows: Quad[] = [];
  if (agentAddress) rows.push({ subject, predicate: SHARE_AUTHOR_PREDICATE, object: toAgentDid(agentAddress), graph });
  if (claimedAgentAddress) {
    rows.push({ subject, predicate: SHARE_CLAIMED_AUTHOR_PREDICATE, object: toAgentDid(claimedAgentAddress), graph });
  }
  if (rows.length === 0) {
    rows.push({ subject, predicate: SHARE_AUTHOR_PREDICATE, object: publisherLiteral, graph });
  }
  return rows;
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
