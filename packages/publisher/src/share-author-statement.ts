// SPDX-License-Identifier: Apache-2.0

/**
 * The author's statement about a shared-memory share.
 *
 * A share is recorded with its content's digest, its time, its publisher and
 * its access settings. A sync carries that record, but not the envelope of the
 * share, so a record alone does not show whose it is. The statement does: the
 * author named in the asset's UAL signs the terms of the share (EIP-191) before
 * it goes out. The signature travels as a field of the share and as one row of
 * its record, which every version keeps and passes on in a sync.
 *
 *  - The signed text is never sent. Whoever checks a statement builds the text
 *    from the record, or from the share it received, so a statement holds only
 *    for exactly that share.
 *  - The digest in it is that of the content's common text ({@link statedPublicDigest}), whichever store a node uses.
 *    A record can have the digest of another text, so the row names the stated one wherever the texts can differ.
 *  - A stored row proves nothing by itself: the signature is checked at each use.
 *  - A share without a statement is as good as before. An author whose key the
 *    node can't use in time, and a contract wallet, state nothing.
 */

import { createGraphKnowledgeAssetScope, type GraphKnowledgeAssetScope, type WorkspacePublishRequestMsg } from '@origintrail-official/dkg-core';
import { canonicalizeRdfObjectTerm } from '@origintrail-official/dkg-rdf-utils';
import type { Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { workspaceOperationSubject } from './workspace-metadata-subjects.js';
import { workspacePublicQuadsDigest } from './workspace-snapshot-store.js';

const STATEMENT_KIND = 'dkg-share-statement/1';
/**
 * The signature as an EIP-2098 compact one, in base64url, and after a space the stated digest where the record can have
 * another one. A record of a share can hold several after a sync.
 */
export const SHARE_STATEMENT_PREDICATE = 'http://dkg.io/ontology/authorSig';
const STATEMENT_BYTES = 64;
const STATEMENT_ROW = /^"([A-Za-z0-9_-]{86})(?: (sha256:[0-9a-f]{64}))?"$/u;
/** Without letters outside ASCII and without escapes: such a literal has the same text from every store. */
const ONE_TEXT = /^[ -[\]-~]*$/u;
/** Rows of one record that are looked at: the author's own, and what other nodes may have added. */
export const MAX_STATEMENTS_PER_SHARE = 4;
const MAX_REMEMBERED_SIGNERS = 4_096;

type PublicRow = Pick<Quad, 'subject' | 'predicate' | 'object'>;

/** The digest of public content as a statement has it: the same for the rows of every store. */
export const statedPublicDigest = (quads: readonly PublicRow[]): string => (
  workspacePublicQuadsDigest(quads.map((quad) => ({ ...quad, object: canonicalizeRdfObjectTerm(quad.object) }) as Quad)));

/** What the author states about one share. */
export interface ShareStatementTerms {
  readonly contextGraphId: string;
  readonly subGraphName?: string;
  /** The asset, whose UAL names the author. */
  readonly kaUal: string;
  readonly assertionVersion: string | number | bigint;
  /** By {@link statedPublicDigest}. */
  readonly publicDigest: string;
  readonly publicTripleCount: number;
  readonly privateMerkleRoot?: Uint8Array | string;
  readonly privateTripleCount: number;
  readonly timestampMs: number;
  readonly publisherPeerId: string;
  readonly shareOperationId: string;
  readonly accessPolicy: 'public' | 'ownerOnly' | 'allowList';
  readonly allowedPeers: readonly string[];
}

/** Signs the terms as the asset's author, or gives nothing. Never throws. */
export type ShareStatementSigner = (terms: ShareStatementTerms) => Promise<Uint8Array | undefined>;

/** The text that the author signs. `deploymentId` names the chain and the contracts the graph lives on. */
export function shareStatementText(deploymentId: string, terms: ShareStatementTerms): string {
  const scope = createGraphKnowledgeAssetScope(terms.kaUal, terms.assertionVersion);
  const root = terms.privateMerkleRoot;
  return `${STATEMENT_KIND}\n${JSON.stringify([
    deploymentId,
    terms.contextGraphId,
    terms.subGraphName ?? null,
    scope.ual,
    scope.assertionVersion,
    terms.publicDigest,
    terms.publicTripleCount,
    root?.length ? ethers.hexlify(root).toLowerCase() : null,
    terms.privateTripleCount,
    terms.timestampMs,
    terms.publisherPeerId,
    terms.shareOperationId,
    terms.accessPolicy,
    [...terms.allowedPeers].sort(),
  ])}`;
}

/** The author that the asset's UAL names, in lower case. */
export function shareStatementAuthor(terms: Pick<ShareStatementTerms, 'kaUal' | 'assertionVersion'>): string {
  return createGraphKnowledgeAssetScope(terms.kaUal, terms.assertionVersion).agentAddress.toLowerCase();
}

/** The compact form of an EIP-191 signature. */
export function compactShareStatement(signature: string): Uint8Array {
  return ethers.getBytes(ethers.Signature.from(signature).compactSerialized);
}

/** Recovered signers by text and signature: it takes over a millisecond, and a share is looked at more than once. */
const rememberedSigners = new Map<string, string>();

function signerOf(text: string, statement: Uint8Array): string {
  const digest = ethers.hashMessage(text);
  const key = `${digest}${Buffer.from(statement).toString('base64url')}`;
  let signer = rememberedSigners.get(key);
  if (signer === undefined) {
    try {
      signer = ethers.recoverAddress(digest, ethers.hexlify(statement)).toLowerCase();
    } catch {
      signer = '';
    }
    if (rememberedSigners.size >= MAX_REMEMBERED_SIGNERS) rememberedSigners.delete(rememberedSigners.keys().next().value!);
    rememberedSigners.set(key, signer);
  }
  return signer;
}

/** Whether `statement` is the author's signature over exactly these terms. */
export function isShareStatementOf(
  deploymentId: string | undefined, terms: ShareStatementTerms, statement: Uint8Array | undefined,
): boolean {
  if (!deploymentId || statement?.length !== STATEMENT_BYTES) return false;
  try {
    return signerOf(shareStatementText(deploymentId, terms), statement) === shareStatementAuthor(terms);
  } catch {
    return false; // Terms that no share can have.
  }
}

/** The fields of a received share message that its statement covers, beside the content. */
export type StatedShare = Pick<WorkspacePublishRequestMsg,
  'contextGraphId' | 'subGraphName' | 'privateMerkleRoot' | 'privateTripleCount' | 'timestampMs' | 'publisherPeerId' | 'shareOperationId'
  | 'accessPolicy' | 'allowedPeers' | 'authorStatement'>;

/** Whether the author states exactly the share that a message brings. */
export function statesReceivedShare(
  deploymentId: string | undefined, share: StatedShare, scope: Pick<GraphKnowledgeAssetScope, 'ual' | 'assertionVersion'>, quads: readonly Quad[],
): boolean {
  if (!deploymentId || share.authorStatement?.length !== STATEMENT_BYTES || !share.accessPolicy) return false;
  return isShareStatementOf(deploymentId, {
    contextGraphId: share.contextGraphId,
    subGraphName: share.subGraphName || undefined,
    kaUal: scope.ual,
    assertionVersion: scope.assertionVersion,
    publicDigest: statedPublicDigest(quads),
    publicTripleCount: quads.length,
    privateMerkleRoot: share.privateMerkleRoot,
    privateTripleCount: share.privateTripleCount ?? 0,
    timestampMs: Number(share.timestampMs),
    publisherPeerId: share.publisherPeerId,
    shareOperationId: share.shareOperationId.trim(),
    accessPolicy: share.accessPolicy,
    allowedPeers: share.allowedPeers ?? [],
  }, share.authorStatement);
}

/** The row that keeps a share's statement in its record, unchecked; none for a share without one. `quads` is its public content. */
export function shareStatementRows(
  contextGraphId: string, shareOperationId: string, statement: Uint8Array | undefined, graph: string, quads: readonly PublicRow[],
): Quad[] {
  if (statement?.length !== STATEMENT_BYTES) return [];
  // Also where the record has this very digest: a later sync can give it that of another store's text.
  const named = quads.some(({ object }) => object.startsWith('"') && (!ONE_TEXT.test(object) || canonicalizeRdfObjectTerm(object) !== object));
  return [{
    subject: workspaceOperationSubject(contextGraphId, shareOperationId),
    predicate: SHARE_STATEMENT_PREDICATE,
    object: `"${Buffer.from(statement).toString('base64url')}${named ? ` ${statedPublicDigest(quads)}` : ''}"`,
    graph,
  }];
}

/** The statement in the object of such a row, or nothing when it has another form. */
export function readShareStatement(object: string): Uint8Array | undefined {
  const encoded = STATEMENT_ROW.exec(object)?.[1];
  return encoded === undefined ? undefined : new Uint8Array(Buffer.from(encoded, 'base64url'));
}

/** The stated digest as such a row names it, or nothing where it is the record's own. */
export function readStatedDigest(object: string): string | undefined {
  return STATEMENT_ROW.exec(object)?.[2];
}
