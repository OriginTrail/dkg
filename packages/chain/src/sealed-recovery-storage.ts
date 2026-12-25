// SPDX-License-Identifier: Apache-2.0
import { isHistoricalStateUnavailable } from './evm-adapter-base.js';
import { isRetryableRpcError } from './evm-adapter-rpc.js';
import { toQuantity, Contract, Interface, isError, ZeroAddress, getAddress, type JsonRpcProvider, type TransactionReceipt } from 'ethers';
import { hubRotationDecoder } from './chain-index/hub-rotation-log.js';
import { loadAbi } from './evm-adapter-abi.js';

// Bypass ethers' short-lived request cache on both sides of a number-pinned
// read. A reorg must invalidate the whole set of evidence from this endpoint.
export async function canonicalBlock(provider: JsonRpcProvider, height: number, expected: string) {
  const header = await provider.send('eth_getBlockByNumber', [toQuantity(height), false]);
  return header?.number === toQuantity(height) && header.hash === expected;
}

/**
 * A state read at an earlier block has no wrong answer, only an endpoint which cannot give one.
 * Whatever it says instead (its wordings differ, and many arrive as a failed call) is an empty
 * view: the next endpoint is asked. Aborts and transport failures keep their own handling.
 */
export function emptyView(error: unknown): null {
  if (isHistoricalStateUnavailable(error) || isError(error, 'BAD_DATA') || !isRetryableRpcError(error)) return null;
  throw error;
}

/**
 * The storages in which a signed create could have landed: the one its lifecycle contract writes to,
 * and the registered one where that differs. A token found in either keeps the job from being sent
 * again. Its absence from a replacement registry alone does not release it.
 */
export async function sealedCreateStorages(
  provider: JsonRpcProvider, blockTag: number, lifecycle: string, registered: () => Promise<Contract>,
): Promise<Contract[] | null> {
  if (getAddress(lifecycle) === ZeroAddress) return null;
  const deployment = new Contract(lifecycle, ['function knowledgeAssetsStorage() view returns (address)'], provider);
  try {
    const own = getAddress(await deployment.knowledgeAssetsStorage({ blockTag }));
    if (own === ZeroAddress) return null;
    const current = await registered();
    return getAddress(String(current.target)) === own
      ? [current] : [new Contract(own, loadAbi('DKGKnowledgeAssets'), provider), current];
  } catch (error) { return emptyView(error); }
}

/**
 * The transaction's hash is that of the transaction this node signed, and only a contract which the
 * storage trusts can make it emit. A receipt of the sealed lifecycle with an event from the registered
 * storage therefore names its own storage. No state of an earlier block is needed, which an endpoint
 * may keep for less than a minute.
 */
export function emittedBy(receipt: TransactionReceipt, lifecycle: string, storage: Contract | null | undefined): storage is Contract {
  if (!storage || !receipt.to || getAddress(receipt.to) !== getAddress(lifecycle)) return false;
  const address = String(storage.target).toLowerCase();
  return receipt.logs.some(log => log.address.toLowerCase() === address);
}

const decoder = hubRotationDecoder(new Interface(loadAbi('Hub')));

/** initialize() copies the Hub pointer into the lifecycle and has no dedicated
 * event. Registration can lead initialization by many blocks. A receipt only
 * counts if the lifecycle binding spans it without ambiguous reinitialization. */
async function stableStorage(
  provider: JsonRpcProvider, hubAddress: string, lifecycle: string, height: number, hash: string, index: number,
): Promise<string | undefined> {
  if (height < 1 || getAddress(lifecycle) === ZeroAddress) return;
  const deployment = new Contract(lifecycle, [
    'function knowledgeAssetsStorage() view returns (address)', 'function hub() view returns (address)',
  ], provider);
  // The active node configuration may now name a different Hub. Its logs
  // cannot rule out a round trip in the lifecycle's historical deployment.
  const [priorHub, receiptHub] = await Promise.all([
    deployment.hub({ blockTag: height - 1 }), deployment.hub({ blockTag: height }),
  ]);
  if (getAddress(priorHub) !== getAddress(hubAddress) || getAddress(receiptHub) !== getAddress(hubAddress)) return;
  const [before, after, logs] = await Promise.all([
    deployment.knowledgeAssetsStorage({ blockTag: height - 1 }),
    deployment.knowledgeAssetsStorage({ blockTag: height }),
    provider.getLogs({ address: hubAddress, blockHash: hash, topics: [decoder.topic0] }),
  ]);
  const address = getAddress(before);
  if (address === ZeroAddress || address !== getAddress(after)) return;
  let changes = 0;
  for (const log of logs) {
    if (log.removed || log.blockHash !== hash || log.blockNumber !== height
      || getAddress(log.address) !== getAddress(hubAddress)) return;
    const event = decoder.decode({ ...log, logIndex: log.index, topics: [...log.topics] });
    if (!event.assetStorage || event.contractName !== 'DKGKnowledgeAssets') continue;
    if (log.transactionIndex === index || ++changes > 1) return;
    // If the Hub returned to this address the lifecycle could have switched
    // away and back inside the block. Block-edge reads alone cannot prove it.
    if (event.contractAddress === address.toLowerCase()) return;
  }
  return address;
}

/** For a storage which was replaced since: read the binding at the receipt's own block. */
export async function storageAtReceipt(
  provider: JsonRpcProvider, hubAddress: string, receipt: TransactionReceipt,
  lifecycle: string | undefined,
): Promise<Contract | undefined> {
  if (!receipt.to || !lifecycle || getAddress(receipt.to) !== getAddress(lifecycle)) return;
  // A provider may know the receipt but lack its historical state or see a
  // different fork. Require the block and its parent on this provider.
  const canonical = async () => {
    const [block, parent] = await Promise.all([
      provider.getBlock(receipt.blockNumber), provider.getBlock(receipt.blockNumber - 1),
    ]);
    return block?.number === receipt.blockNumber && block.hash === receipt.blockHash
      && parent?.number === receipt.blockNumber - 1 && parent.hash === block.parentHash;
  };
  if (receipt.blockNumber < 1 || !await canonical()) return;
  const address = await stableStorage(provider, hubAddress, lifecycle, receipt.blockNumber, receipt.blockHash, receipt.index)
    .catch(emptyView);
  if (!address || !await canonicalBlock(provider, receipt.blockNumber, receipt.blockHash)) return;
  return new Contract(address, loadAbi('DKGKnowledgeAssets'), provider);
}

/** Never splice histories across endpoints. Missing older state retries the entire proof elsewhere. */
export async function sealedUpdateHistory(provider: JsonRpcProvider, hub: string, receipt: TransactionReceipt,
  lifecycle: string, emitter: string, kaId: bigint, registered: boolean) {
  const storage = registered ? new Contract(emitter, loadAbi('DKGKnowledgeAssets'), provider)
    : await storageAtReceipt(provider, hub, receipt, lifecycle);
  if (!storage || getAddress(String(storage.target)) !== getAddress(emitter)) return null;
  try {
    const roots = await storage.getMerkleRoots(kaId, { blockTag: receipt.blockNumber });
    const before = await storage.getMerkleRoots(kaId, { blockTag: receipt.blockNumber - 1 });
    if (!await canonicalBlock(provider, receipt.blockNumber, receipt.blockHash)) return null;
    return { roots, preBlockCount: before.length };
  } catch (error) { return emptyView(error); }
}

/** A repair uses the lifecycle selected by the job. Never consult or change live index state. */
export async function recoveryGraphId(provider: JsonRpcProvider, hub: string, lifecycle: string,
  kaId: bigint): Promise<bigint | null> {
  const block = await provider.getBlock('latest');
  if (!block?.hash || getAddress(lifecycle) === ZeroAddress) return null;
  const deployment = new Contract(lifecycle, [
    'function contextGraphStorage() view returns (address)', 'function hub() view returns (address)',
  ], provider);
  const options = { blockTag: block.number };
  try {
    if (getAddress(await deployment.hub(options)) !== getAddress(hub)) return null;
    const address = getAddress(await deployment.contextGraphStorage(options));
    if (address === ZeroAddress) return null;
    const graphs = new Contract(address, ['function kaToContextGraph(uint256) view returns (uint256)'], provider);
    const id = BigInt(await graphs.kaToContextGraph(kaId, options));
    return await canonicalBlock(provider, block.number, block.hash) ? id : null;
  } catch (error) { return emptyView(error); }
}
