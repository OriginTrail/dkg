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
 * signed ({@link shareGivesWayToItsAuthor}). A claim that came with a sync can
 * be the author's own later share, so there the time decides ({@link isSignedLater}).
 */

import { toAgentDid } from '@origintrail-official/dkg-core';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { workspaceOperationSubject } from './workspace-metadata-subjects.js';

export const SHARE_AUTHOR_PREDICATE = 'http://www.w3.org/ns/prov#wasAttributedTo';
export const SHARE_CLAIMED_AUTHOR_PREDICATE = 'http://dkg.io/ontology/claimedAuthor';
/**
 * What proved the author of a share that came here itself, not with a sync, and that its author did not sign: `"seal"`
 * when the asset's seal alone did, `"none"` when nothing did. Each node notes it for itself: a synced record has no such row.
 */
const SHARE_AUTHOR_PROOF_PREDICATE = 'http://dkg.io/ontology/authorProof';
export type ShareAuthorProof = 'seal' | 'none';

/** A synced copy whose time lies further ahead of this node's clock states a time that cannot be true. */
export const SHARE_TIME_LEAD_LIMIT_MS = 10 * 60_000;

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

/** The row beside {@link shareAuthorRow} for a share whose author only the seal proves, or nothing. */
export function shareAuthorProofRow(contextGraphId: string, shareOperationId: string, proof: ShareAuthorProof, graph: string): Quad {
  return { subject: workspaceOperationSubject(contextGraphId, shareOperationId), predicate: SHARE_AUTHOR_PROOF_PREDICATE, object: `"${proof}"`, graph };
}

/**
 * Synced shared-memory metadata, with the authors it names as claims, and without what the serving node says about
 * their proof. A peer id (a literal) stays as it is.
 */
export function receivedShareAuthorRows(rows: readonly Quad[]): Quad[] {
  return rows.flatMap((row) => {
    if (!row.graph.endsWith(SHARED_MEMORY_META_SUFFIX)) return [row];
    if (row.predicate === SHARE_AUTHOR_PROOF_PREDICATE) return [];
    return [row.predicate === SHARE_AUTHOR_PREDICATE && !row.object.startsWith('"') ? { ...row, predicate: SHARE_CLAIMED_AUTHOR_PREDICATE } : row];
  });
}

/** The author signed the stored share after all, so what else proved it, or that nothing did, no longer counts. */
export async function dropShareAuthorProof(
  store: Pick<TripleStore, 'query' | 'deleteByPattern'>, metaGraph: string, contextGraphId: string, shareOperationId: string,
): Promise<void> {
  const row = { graph: metaGraph, subject: workspaceOperationSubject(contextGraphId, shareOperationId), predicate: SHARE_AUTHOR_PROOF_PREDICATE };
  const noted = await store.query(`ASK { GRAPH <${row.graph}> { <${row.subject}> <${row.predicate}> ?proof } }`, { source: 'publisher.swm.shareAuthorProof' });
  if (noted.type === 'boolean' && noted.value) await store.deleteByPattern(row);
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
 * Whether a share signed at `signedAt` was made after the stored one that these operation records describe. The stored
 * one is as old as the earliest time in its records, as when a sync chooses between two shares of one version. A time
 * that cannot be true counts for nothing, unless the signed share states one too: then its author's clock is ahead.
 */
export function isSignedLater(signedAt: Date, stored: readonly { readonly publishedAt?: string }[], now = Date.now()): boolean {
  const storedAt = Math.min(...stored.map(({ publishedAt }) => Number(publishedAt ?? Number.NaN)));
  const limit = now + SHARE_TIME_LEAD_LIMIT_MS;
  return signedAt.getTime() > storedAt || (storedAt > limit && signedAt.getTime() <= limit);
}

/**
 * Whether the share that these operation records describe gives way to one of the
 * same version that its author signed. With other content it does when its author
 * is only claimed, and either the signed one was made later or nothing proved the
 * claim when the share came here itself. An older signed share that arrives late
 * so never takes the place of the later one that a sync brought. With the same
 * content it does unless the author signed it too, so that two nodes of one
 * author never take turns.
 */
export async function shareGivesWayToItsAuthor(
  store: Pick<TripleStore, 'query'>, metaGraph: string, contextGraphId: string,
  shareOperationIds: readonly string[], author: string, { sameContent, signedLater }: { readonly sameContent: boolean; readonly signedLater: boolean },
): Promise<boolean> {
  const operations = shareOperationIds.map((id) => `<${workspaceOperationSubject(contextGraphId, id)}>`);
  const result = await store.query(
    `SELECT ?operation ?name ?value WHERE { GRAPH <${metaGraph}> { VALUES ?operation { ${operations.join(' ')} } `
      + `?operation ?name ?value . FILTER(?name IN (<${SHARE_AUTHOR_PREDICATE}>, <${SHARE_CLAIMED_AUTHOR_PREDICATE}>, <${SHARE_AUTHOR_PROOF_PREDICATE}>)) } }`,
    { source: 'publisher.swm.shareAuthorNames' },
  );
  if (result.type !== 'bindings') return false;
  const names = result.bindings.filter((row) => row['name'] !== SHARE_AUTHOR_PROOF_PREDICATE);
  const proofs = result.bindings.filter((row) => !names.includes(row));
  if (!sameContent) {
    return names.length > 0 && names.every((row) => row['name'] === SHARE_CLAIMED_AUTHOR_PREDICATE)
      && (signedLater || proofs.some((row) => row['value'] === '"none"'));
  }
  const bySeal = new Set(proofs.map((row) => row['operation']));
  return !names.some((row) => (
    row['name'] === SHARE_AUTHOR_PREDICATE && row['value'] === toAgentDid(author) && !bySeal.has(row['operation'])
  ));
}
