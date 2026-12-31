// SPDX-License-Identifier: Apache-2.0

/**
 * Whose share is it: the author a received shared-memory share is recorded
 * under.
 *
 * A share names its author in the asset's UAL. Two signatures can prove that
 * name: the gossip envelope, signed by an agent of the sending node, and the
 * author's seal inside the message, which commits to exactly this content. The
 * two differ on a node with several agents, whose default agent signs the
 * envelopes, so either one is enough.
 *
 *  - In a graph with a roster, the envelope was verified against the roster
 *    before.
 *  - In a graph without one, a share into a named sub-graph is taken only when
 *    its author is proven. Into the root scope it is taken without a proof.
 *  - The seal of a contract-wallet author can be checked only on the chain,
 *    which is asked once, and only where the envelope is validly signed. The
 *    share is taken only when the contract confirms the seal. When the chain
 *    gives no answer, the sender may offer the share again.
 *
 * An author who states the share (`share-author-statement.ts`) has signed it as
 * well, whichever agent of the node signed the envelope around it. That is asked
 * only where another agent did. A share that a member's record brings has no
 * envelope: there the statement alone proves the author, or the share is refused.
 *
 * The recorded author is the agent that signed the envelope, or without one the
 * author the seal proves. Where neither signature holds, the name is kept as a
 * claim (`share-author-record.ts`).
 *
 * An author who signed the envelope goes on with the asset from any node: the
 * record of a share that another peer sent does not hold the next version back.
 * In the same version it gives way when it only claims its author, unless it came
 * with a sync and is the later one, or when it has the same content and the author
 * did not sign it.
 */

import {
  knowledgeAssetAgentAddressesEqual,
  type GraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import { canonicalizeRdfObjectTerm } from '@origintrail-official/dkg-rdf-utils';
import type { Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { computeFlatKCRootV10 } from './merkle.js';
import {
  sharedMemoryShareSigner,
  verifySharedMemoryAuthorSeal,
  type SharedMemoryAuthorSealVerdict,
  type SharedMemoryShareDelivery,
  type StoredSharedMemoryShare,
} from './shared-memory-author-seal.js';
import { statesReceivedShare, type StatedShare } from './share-author-statement.js';

/**
 * What the chain says about a seal of an author whose key does not recover from
 * it: the author's contract confirms it; it does not, or there is no contract
 * at the address; or the chain gave no answer.
 */
export type ContractAuthorSealAnswer = 'confirmed' | 'unconfirmed' | 'no-answer';
export type ContractAuthorSealOracle = (
  author: string, digest: string, signature: string, sender: string,
) => Promise<ContractAuthorSealAnswer>;

export interface ShareAuthorInput {
  readonly share: StoredSharedMemoryShare & StatedShare;
  readonly scope: Pick<GraphKnowledgeAssetScope, 'ual' | 'assertionVersion' | 'agentAddress'>;
  /** The public content as parsed from the message. */
  readonly quads: readonly Quad[];
  readonly delivery: SharedMemoryShareDelivery;
  /** Whether the graph has a roster, against which the envelope was verified. */
  readonly rostered: boolean;
  /** Whether the envelope's signature was verified already. */
  readonly envelopeVerified: boolean;
  /** The peer that published the share. */
  readonly sender: string;
  readonly contractAuthorSeal?: ContractAuthorSealOracle;
  /** The deployment this node's chain adapter names; without it no statement holds. */
  readonly deploymentId?: string;
  /** The share comes from a record of it: only the author's statement proves it. */
  readonly byStatementOnly?: boolean;
}

export type ShareAuthorVerdict =
  | {
      readonly accepted: true;
      /** The agent that signed the envelope, when it did. */
      readonly signer?: string;
      /** The asset's author signed the envelope, or the statement in the share. */
      readonly signedByAuthor?: boolean;
      /** Another agent signed the envelope, and the author the statement. */
      readonly provenByStatement?: boolean;
      /** Nobody signed the envelope, and the seal proves the author. */
      readonly provenBySeal?: boolean;
      readonly agentAddress?: string;
      readonly claimedAgentAddress?: string;
    }
  | { readonly accepted: false; readonly retryable: boolean };

function checksummed(address: string | undefined): string | undefined {
  return address !== undefined && ethers.isAddress(address) ? ethers.getAddress(address) : undefined;
}

function judgeSeal({ share, scope, quads }: ShareAuthorInput): SharedMemoryAuthorSealVerdict {
  if (!share.authorSeal?.length) return { kind: 'absent' };
  try {
    const privateMerkleRoot = share.privateMerkleRoot?.length ? share.privateMerkleRoot : undefined;
    return verifySharedMemoryAuthorSeal(share, {
      contextGraphId: share.contextGraphId,
      ...(share.subGraphName ? { subGraphName: share.subGraphName } : {}),
      kaUal: scope.ual,
      assertionVersion: scope.assertionVersion,
      publicTripleCount: share.publicTripleCount ?? 0,
      privateTripleCount: share.privateTripleCount ?? 0,
      ...(privateMerkleRoot ? { privateMerkleRoot } : {}),
      // The root is over the terms as a store returns them.
      merkleRoot: computeFlatKCRootV10(
        quads.map((quad) => ({ ...quad, object: canonicalizeRdfObjectTerm(quad.object), graph: '' })),
        privateMerkleRoot ? [privateMerkleRoot] : [],
      ),
    });
  } catch (error) {
    return { kind: 'rejected', reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Judge one share. One signature check for a share whose author signed the
 * envelope, and one more for the statement in another agent's; the seal is
 * looked at only where these do not settle it.
 */
export async function proveShareAuthor(input: ShareAuthorInput): Promise<ShareAuthorVerdict> {
  const { share, scope, delivery, rostered, envelopeVerified, sender } = input;
  if (input.byStatementOnly) {
    if (!statesReceivedShare(input.deploymentId, share, scope, input.quads)) return { accepted: false, retryable: false };
    const author = ethers.getAddress(scope.agentAddress);
    return { accepted: true, signer: author, signedByAuthor: true, agentAddress: author };
  }
  const signer = checksummed(envelopeVerified
    ? delivery.envelope?.agentAddress
    : sharedMemoryShareSigner(delivery, share.contextGraphId));
  const signsAsAuthor = signer !== undefined && knowledgeAssetAgentAddressesEqual(signer, scope.agentAddress);
  const provenByStatement = signer !== undefined && !signsAsAuthor && statesReceivedShare(input.deploymentId, share, scope, input.quads);
  const signedByAuthor = signsAsAuthor || provenByStatement;
  if (signer !== undefined && (rostered || !share.subGraphName || signedByAuthor)) {
    return { accepted: true, signer, signedByAuthor, provenByStatement, agentAddress: signer };
  }
  const author = ethers.getAddress(scope.agentAddress);
  const seal = judgeSeal(input);
  if (seal.kind === 'verified') return { accepted: true, signer, provenBySeal: signer === undefined, agentAddress: signer ?? author };

  if (!share.subGraphName) {
    return { accepted: true, claimedAgentAddress: checksummed(delivery.envelope?.agentAddress) ?? author };
  }
  const toAsk = seal.kind === 'rejected' ? seal.contractSeal : undefined;
  if (signer === undefined || toAsk === undefined || input.contractAuthorSeal === undefined) {
    return { accepted: false, retryable: false };
  }
  const answer = await input.contractAuthorSeal(author, toAsk.digest, toAsk.signature, sender);
  return answer === 'confirmed'
    ? { accepted: true, signer, agentAddress: signer }
    : { accepted: false, retryable: answer === 'no-answer' };
}

/** The parts of a chain adapter the oracle asks. With `strict`, a chain that does not answer throws. */
export interface ContractAuthorSealChain {
  hasContractCode?(address: string, options: { strict: true }): Promise<boolean>;
  verifyContractSignature?(address: string, digest: string, signature: string, options: { strict: true }): Promise<boolean>;
}

/** Shares per minute for which the chain is asked, in all and for one sender; the others count as not answered. */
export const CONTRACT_AUTHOR_SEALS_PER_MINUTE = 30;
export const CONTRACT_AUTHOR_SEALS_PER_SENDER = 10;

/** Ask `chain` about contract-wallet seals, at most {@link CONTRACT_AUTHOR_SEALS_PER_MINUTE} times a minute. */
export function contractAuthorSealOracle(
  chain: ContractAuthorSealChain, now: () => number = Date.now,
): ContractAuthorSealOracle {
  let minute = -1;
  let asked = 0;
  const askedBy = new Map<string, number>();
  return async (author, digest, signature, sender) => {
    const current = Math.floor(now() / 60_000);
    if (current !== minute) {
      [minute, asked] = [current, 0];
      askedBy.clear();
    }
    const bySender = askedBy.get(sender) ?? 0;
    if (asked >= CONTRACT_AUTHOR_SEALS_PER_MINUTE || bySender >= CONTRACT_AUTHOR_SEALS_PER_SENDER) return 'no-answer';
    asked += 1;
    askedBy.set(sender, bySender + 1);
    if (!chain.hasContractCode || !chain.verifyContractSignature) return 'no-answer';
    try {
      const confirmed = await chain.hasContractCode(author, { strict: true })
        && await chain.verifyContractSignature(author, digest, signature, { strict: true });
      return confirmed ? 'confirmed' : 'unconfirmed';
    } catch {
      return 'no-answer';
    }
  };
}
