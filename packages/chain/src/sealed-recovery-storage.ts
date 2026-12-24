// SPDX-License-Identifier: Apache-2.0
import { isHistoricalStateUnavailable } from './evm-adapter-base.js';
import { toQuantity, Contract, Interface, isError, ZeroAddress, getAddress, type JsonRpcProvider, type TransactionReceipt } from 'ethers';
import { hubRotationDecoder } from './chain-index/hub-rotation-log.js';
import { loadAbi } from './evm-adapter-abi.js';

// Bypass ethers' short-lived request cache on both sides of a number-pinned
// read. A reorg must invalidate the whole set of evidence from this endpoint.
export async function canonicalBlock(provider: JsonRpcProvider, height: number, expected: string) {
  const header = await provider.send('eth_getBlockByNumber', [toQuantity(height), false]);
  return header?.number === toQuantity(height) && header.hash === expected;
}

async function nonceAt(provider: JsonRpcProvider, address: string, height: number) {
  const value = await provider.send('eth_getTransactionCount', [address, toQuantity(height)]);
  if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)) throw new Error('Invalid account nonce');
  return BigInt(value);
}

/** An unminted token at a replacement registry cannot release an old signed create. */
export async function sealedCreateStorage(
  provider: JsonRpcProvider, blockTag: number, lifecycle: string | undefined, registered: () => Promise<Contract>,
): Promise<Contract | undefined> {
  if (!lifecycle || getAddress(lifecycle) === ZeroAddress) return;
  const deployment = new Contract(lifecycle, ['function knowledgeAssetsStorage() view returns (address)'], provider);
  const address = await deployment.knowledgeAssetsStorage({ blockTag });
  const storage = await registered();
  return getAddress(address) === getAddress(await storage.getAddress()) ? storage : undefined;
}

const decoder = hubRotationDecoder(new Interface(loadAbi('Hub')));

/** initialize() copies the Hub pointer into the lifecycle and has no dedicated
 * event. Registration can lead initialization by many blocks. A receipt only
 * counts if the lifecycle binding spans it without ambiguous reinitialization. */
async function stableStorage(
  provider: JsonRpcProvider, hubAddress: string, lifecycle: string, height: number, hash: string, index?: number,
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
    if (index === undefined || log.transactionIndex === index || ++changes > 1) return;
    // If the Hub returned to this address the lifecycle could have switched
    // away and back inside the block. Block-edge reads alone cannot prove it.
    if (event.contractAddress === address.toLowerCase()) return;
  }
  return address;
}

/** Only needed to RELEASE a sealed job by absence. Locate the block which
 * spent its sender nonce on this endpoint. Empty replacement storage at the
 * finality anchor cannot establish absence in the deployment that was used. */
export async function storageAtSpentNonce(
  provider: JsonRpcProvider, hub: string, params: { address: string; lifecycleAddress?: string; signedNonce?: number },
  anchor: number, accountNonce: number, storage: string,
): Promise<boolean> {
  const { lifecycleAddress, signedNonce } = params;
  if (!lifecycleAddress || signedNonce === undefined || !Number.isSafeInteger(signedNonce)
    || signedNonce < 0 || accountNonce <= signedNonce || anchor < 1) return false;
  const spent = async (height: number) => await provider.getTransactionCount(params.address, height) > signedNonce;
  let high = anchor;
  let low = high - 1;
  // Most interrupted broadcasts are recent. Widen only as far as necessary.
  while (await spent(low)) {
    if (low === 0) return false;
    high = low;
    low = Math.max(0, anchor - 2 * (anchor - low));
  }
  while (high - low > 1) {
    const mid = low + Math.floor((high - low) / 2);
    if (await spent(mid)) high = mid;
    else low = mid;
  }
  const block = await provider.getBlock(high);
  if (!block?.hash || block.number !== high) return false;
  // Search results can be stale. Re-read the actual transition from the node.
  const [before, after] = await Promise.all([
    nonceAt(provider, params.address, low), nonceAt(provider, params.address, high),
  ]);
  if (before > signedNonce || after <= signedNonce || after > accountNonce) return false;
  return await stableStorage(provider, hub, lifecycleAddress, high, block.hash) === getAddress(storage)
    && await canonicalBlock(provider, high, block.hash);
}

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
    .catch(error => {
      if (isHistoricalStateUnavailable(error)) return undefined;
      if (isError(error, 'BAD_DATA') && error.value === '0x') return undefined;
      throw error;
    });
  if (!address || !await canonicalBlock(provider, receipt.blockNumber, receipt.blockHash)) return;
  return new Contract(address, loadAbi('DKGKnowledgeAssets'), provider);
}

/** Never splice histories across endpoints. Missing archive state retries the entire proof. */
export async function sealedUpdateHistory(provider: JsonRpcProvider, hub: string, receipt: TransactionReceipt,
  lifecycle: string, emitter: string, kaId: bigint) {
  const storage = await storageAtReceipt(provider, hub, receipt, lifecycle);
  if (!storage || getAddress(await storage.getAddress()) !== getAddress(emitter)) return null;
  try {
    const roots = await storage.getMerkleRoots(kaId, { blockTag: receipt.blockNumber });
    const before = await storage.getMerkleRoots(kaId, { blockTag: receipt.blockNumber - 1 });
    if (!await canonicalBlock(provider, receipt.blockNumber, receipt.blockHash)) return null;
    return { roots, preBlockCount: before.length };
  } catch (error) {
    if (isHistoricalStateUnavailable(error) || (isError(error, 'BAD_DATA') && error.value === '0x')) return null;
    throw error;
  }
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
  } catch (error) {
    if (isHistoricalStateUnavailable(error) || (isError(error, 'BAD_DATA') && error.value === '0x')) return null;
    throw error;
  }
}
