// SPDX-License-Identifier: Apache-2.0
import { Contract, Interface, type JsonRpcProvider } from 'ethers';
import { loadAbi } from './evm-adapter-abi.js';
import { decodeContractResult, staticAggregate3 } from './evm-multicall-wire.js';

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

/** What lets one request read everything: Multicall3, and where this node knows both contracts. */
export interface AttributionShortcut {
  multicall3: Contract;
  identityStorage: string;
  convictionNft: string;
}

/** Read the Hub and its bindings as of the receipt block. An endpoint on a
 * different fork cannot supply either fact; one which has not reached the
 * block answers null. These reads never decide funding. */
export async function attributionEvidence(
  provider: JsonRpcProvider, hubAddress: string, receipt: { blockNumber: number; blockHash: string },
  signer: string, accountId: bigint, shortcut?: AttributionShortcut,
): Promise<Evidence | null> {
  const at = { blockTag: receipt.blockNumber };
  const hub = new Contract(hubAddress, loadAbi('Hub'), provider);
  const read = async (contract: string, method: string, arg: bigint | string): Promise<unknown> => {
    const address = await hub.getFunction('getContractAddress').staticCall(contract, at);
    return new Contract(address, loadAbi(contract), provider).getFunction(method).staticCall(arg, at);
  };
  const oneByOne = async (): Promise<Evidence> => {
    const [signerIdentity, account] = await Promise.all([
      read('IdentityStorage', 'getIdentityId', signer).then(toIdentity).catch(() => null),
      read('DKGPublishingConvictionNFT', 'accounts', accountId).then(toAccount).catch(() => null),
    ]);
    return { signerIdentity, account };
  };
  // The values and the block which proves whose they are, side by side.
  const proven = async <T>(values: Promise<T>): Promise<T | null> => {
    const header = provider.getBlock(receipt.blockNumber);
    header.catch(() => {}); // Reported below, once the values are in.
    const evidence = await values;
    const block = await header;
    if (!block) return null;
    if (block.hash !== receipt.blockHash) throw new Error('Publish block changed while reading attribution');
    return evidence;
  };
  if (shortcut) {
    const evidence = await proven(readTogether(provider, hub, receipt.blockNumber, signer, accountId, shortcut).catch(() => undefined));
    if (evidence !== undefined) return evidence;
  }
  return proven(oneByOne());
}

/** Both facts in one request, asked where this node knows the contracts. They count
 * only if the Hub of that block names the same two addresses; undefined otherwise. */
async function readTogether(
  provider: JsonRpcProvider, hub: Contract, blockNumber: number, signer: string, accountId: bigint,
  { multicall3, identityStorage, convictionNft }: AttributionShortcut,
): Promise<Evidence | undefined> {
  const ids = new Interface(loadAbi('IdentityStorage'));
  const accounts = new Interface(loadAbi('DKGPublishingConvictionNFT'));
  const addressOf = (name: string) => ({
    target: String(hub.target), callData: hub.interface.encodeFunctionData('getContractAddress', [name]),
  });
  const results = await staticAggregate3(multicall3.connect(provider) as Contract, [
    addressOf('IdentityStorage'), addressOf('DKGPublishingConvictionNFT'),
    { target: identityStorage, callData: ids.encodeFunctionData('getIdentityId', [signer]) },
    { target: convictionNft, callData: accounts.encodeFunctionData('accounts', [accountId]) },
  ], blockNumber);
  if (results.some(({ success }) => !success)) return undefined;
  const [idsAt, accountsAt, identity, account] = results.map(({ returnData }) => returnData);
  const names = (data: string, address: string) =>
    String(decodeContractResult(hub.interface, 'getContractAddress', data)).toLowerCase() === address.toLowerCase();
  if (!names(idsAt, identityStorage) || !names(accountsAt, convictionNft)) return undefined;
  return {
    signerIdentity: toIdentity(decodeContractResult(ids, 'getIdentityId', identity)),
    account: toAccount(decodeContractResult(accounts, 'accounts', account)),
  };
}

const toIdentity = (id: unknown): bigint => BigInt(id as bigint);

function toAccount(answer: unknown): Evidence['account'] {
  const row = answer as ReadonlyArray<bigint>;
  // accounts() returns an all-zero tuple for a missing account.
  if (BigInt(row[0]) === 0n) return null;
  return { primary: BigInt(row[9]), createdEpoch: Number(row[1]), changedEpoch: Number(row[10]) };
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
