// SPDX-License-Identifier: Apache-2.0
import { Contract, type JsonRpcProvider } from 'ethers';
import { loadAbi } from './evm-adapter-abi.js';

export interface PublishAttribution {
  signerWallet: string;
  signerNodeIdentityId: string | null;
  publisherNodeIdentityId: string;
  pcaAccountId: string;
  pcaPrimaryNode: string | null;
  allocationNode: string | null;
  allocationStatus: 'designated' | 'undesignated' | 'changed-this-epoch' | 'unknown';
  publisherDiffersFromPrimary: boolean | null;
}

/** Known when the transaction was sent, not part of its receipt's events. */
export interface AttributionInput {
  signerWallet: string;
  publisherNodeIdentityId: bigint;
  blockHash: string;
}

type Evidence = {
  signerIdentity: bigint | null;
  account: { primary: bigint; createdEpoch: number; changedEpoch: number } | null;
};

/** Read the Hub and its bindings as of the receipt block. An endpoint on a
 * different fork cannot supply either fact. These reads never decide funding. */
export async function attributionEvidence(
  provider: JsonRpcProvider, hubAddress: string, receipt: { blockNumber: number; blockHash: string },
  signer: string, accountId: bigint,
): Promise<Evidence> {
  const at = { blockTag: receipt.blockNumber };
  const hub = new Contract(hubAddress, loadAbi('Hub'), provider);
  const read = async (contract: string, method: string, arg: bigint | string) => {
    const address = await hub.getFunction('getContractAddress').staticCall(contract, at);
    return new Contract(address, loadAbi(contract), provider).getFunction(method).staticCall(arg, at);
  };
  const [signerIdentity, account] = await Promise.all([
    read('IdentityStorage', 'getIdentityId', signer).then(id => BigInt(id)).catch(() => null),
    read('DKGPublishingConvictionNFT', 'accounts', accountId).then(row => {
      // accounts() returns an all-zero tuple for a missing account.
      if (BigInt(row[0]) === 0n) return null;
      return { primary: BigInt(row[9]), createdEpoch: Number(row[1]), changedEpoch: Number(row[10]) };
    }).catch(() => null),
  ]);
  const block = await provider.getBlock(receipt.blockNumber);
  if (block?.hash !== receipt.blockHash) throw new Error('Publish block changed while reading attribution');
  return { signerIdentity, account };
}

/** The claim is supplied by the publisher. Committed allocation follows the
 * PCA schedule, independent of both that claim and the transaction signer. */
export function publishAttribution(
  signerWallet: string, claim: bigint, cost: { accountId: bigint; epoch: number }, evidence: Evidence | null,
): PublishAttribution {
  const account = evidence?.account;
  const primary = account?.primary;
  // Creation seeds the current epoch too. A later change moves future epochs
  // only, and the account tuple no longer contains the previous designation.
  const moved = account && account.changedEpoch === cost.epoch && account.createdEpoch < cost.epoch;
  return {
    signerWallet,
    signerNodeIdentityId: evidence?.signerIdentity?.toString() ?? null,
    publisherNodeIdentityId: claim.toString(),
    pcaAccountId: cost.accountId.toString(),
    pcaPrimaryNode: primary?.toString() ?? null,
    allocationNode: primary && !moved ? primary.toString() : null,
    allocationStatus: primary === undefined ? 'unknown' : moved ? 'changed-this-epoch' : primary ? 'designated' : 'undesignated',
    publisherDiffersFromPrimary: primary === undefined ? null : claim !== primary,
  };
}
