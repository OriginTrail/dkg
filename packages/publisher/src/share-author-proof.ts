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
 *    which is asked once, and only where the envelope is validly signed. Where
 *    the contract does not confirm the seal, the share is taken all the same,
 *    as one of the agent that signed it.
 *
 * The recorded author is the agent that signed the envelope, or without one the
 * author the seal proves. Where neither signature holds, the name is kept as a
 * claim (`share-author-record.ts`).
 */

import {
  knowledgeAssetAgentAddressesEqual,
  type GraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { acceptIncomingPublicQuads } from './incoming-public-copy.js';
import { computeFlatKCRootV10 } from './merkle.js';
import {
  sharedMemoryShareSigner,
  verifySharedMemoryAuthorSeal,
  type SharedMemoryAuthorSealVerdict,
  type SharedMemoryShareDelivery,
  type StoredSharedMemoryShare,
} from './shared-memory-author-seal.js';

/**
 * What the chain says about a seal of an author whose key does not recover from
 * it: the author's contract confirms it, the contract does not, or there is no
 * contract at the address as far as the chain can tell now.
 */
export type ContractAuthorSealAnswer = 'confirmed' | 'unconfirmed' | 'no-contract';
export type ContractAuthorSealOracle = (
  author: string, digest: string, signature: string,
) => Promise<ContractAuthorSealAnswer>;

export interface ShareAuthorInput {
  readonly share: StoredSharedMemoryShare;
  readonly scope: Pick<GraphKnowledgeAssetScope, 'ual' | 'assertionVersion' | 'agentAddress'>;
  /** The public content as parsed from the message. */
  readonly quads: readonly Quad[];
  readonly delivery: SharedMemoryShareDelivery;
  /** Whether the graph has a roster, against which the envelope was verified. */
  readonly rostered: boolean;
  /** Whether the envelope's signature was verified already. */
  readonly envelopeVerified: boolean;
  readonly contractAuthorSeal?: ContractAuthorSealOracle;
  readonly logInfo?: (message: string) => void;
}

export type ShareAuthorVerdict =
  | {
      readonly accepted: true;
      /** The agent that signed the envelope, when it did. */
      readonly signer?: string;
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
      merkleRoot: computeFlatKCRootV10(
        acceptIncomingPublicQuads([...quads]).map((quad) => ({ ...quad, graph: '' })),
        privateMerkleRoot ? [privateMerkleRoot] : [],
      ),
    });
  } catch (error) {
    return { kind: 'rejected', reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Judge one share. One signature check for a share its author signed; the seal is looked at only otherwise. */
export async function proveShareAuthor(input: ShareAuthorInput): Promise<ShareAuthorVerdict> {
  const { share, scope, delivery, rostered, envelopeVerified } = input;
  const signer = checksummed(envelopeVerified
    ? delivery.envelope?.agentAddress
    : sharedMemoryShareSigner(delivery, share.contextGraphId));
  if (signer !== undefined && (rostered || knowledgeAssetAgentAddressesEqual(signer, scope.agentAddress))) {
    return { accepted: true, signer, agentAddress: signer };
  }
  const author = ethers.getAddress(scope.agentAddress);
  const seal = judgeSeal(input);
  if (seal.kind === 'verified') return { accepted: true, signer, agentAddress: signer ?? author };

  if (!share.subGraphName) {
    return signer === undefined
      ? { accepted: true, claimedAgentAddress: checksummed(delivery.envelope?.agentAddress) ?? author }
      : { accepted: true, signer, agentAddress: signer };
  }
  const toAsk = seal.kind === 'rejected' ? seal.contractSeal : undefined;
  if (signer === undefined || toAsk === undefined || input.contractAuthorSeal === undefined) {
    return { accepted: false, retryable: false };
  }
  const answer = await input.contractAuthorSeal(author, toAsk.digest, toAsk.signature);
  if (answer !== 'no-contract') {
    if (answer === 'unconfirmed') {
      input.logInfo?.(`the contract ${author} does not confirm the seal of ${scope.ual}; recorded as a share of ${signer}`);
    }
    return { accepted: true, signer, agentAddress: signer };
  }
  // A chain that cannot be reached looks the same as an address without a contract, so the sender may offer it again.
  return { accepted: false, retryable: true };
}

/** The parts of a chain adapter the oracle asks. */
export interface ContractAuthorSealChain {
  hasContractCode?(address: string): Promise<boolean>;
  verifyContractSignature?(address: string, digest: string, signature: string): Promise<boolean>;
}

/** Shares per minute for which the chain is asked; the others count as not answered. */
export const CONTRACT_AUTHOR_SEALS_PER_MINUTE = 30;

/** Ask `chain` about contract-wallet seals, at most {@link CONTRACT_AUTHOR_SEALS_PER_MINUTE} times a minute. */
export function contractAuthorSealOracle(
  chain: ContractAuthorSealChain, now: () => number = Date.now,
): ContractAuthorSealOracle {
  let minute = -1;
  let asked = 0;
  return async (author, digest, signature) => {
    const current = Math.floor(now() / 60_000);
    if (current !== minute) [minute, asked] = [current, 0];
    if (asked >= CONTRACT_AUTHOR_SEALS_PER_MINUTE) return 'no-contract';
    asked += 1;
    try {
      if (!await chain.hasContractCode?.(author)) return 'no-contract';
      return await chain.verifyContractSignature?.(author, digest, signature) ? 'confirmed' : 'unconfirmed';
    } catch {
      return 'no-contract';
    }
  };
}
