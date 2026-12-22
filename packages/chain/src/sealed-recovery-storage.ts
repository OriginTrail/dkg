// SPDX-License-Identifier: Apache-2.0
import { Contract, Interface, ZeroAddress, getAddress, type JsonRpcProvider, type TransactionReceipt } from 'ethers';
import { loadAbi } from './evm-adapter-abi.js';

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

// A numbered Hub lookup observes the end of the block. If this block changed
// the registration, choose the last change before the receipt's transaction.
// A registration change in the same transaction is ambiguous without traces.
export async function storageAtReceipt(
  provider: JsonRpcProvider, hubAddress: string, receipt: TransactionReceipt,
  registered: (height: number) => Promise<Contract>,
): Promise<Contract | undefined> {
  const hub = new Interface(loadAbi('Hub'));
  const topics = ['NewAssetStorage', 'AssetStorageChanged', 'AssetStorageRemoved']
    .map(name => hub.getEvent(name)!.topicHash);
  const logs = await provider.getLogs({ address: hubAddress, blockHash: receipt.blockHash, topics: [topics] });
  let changed = false;
  let address: string | undefined;
  for (const log of logs.sort((a, b) => a.index - b.index)) {
    if (log.removed || log.blockHash !== receipt.blockHash || getAddress(log.address) !== getAddress(hubAddress)) return;
    const event = hub.parseLog(log);
    if (!event || event.args[0] !== 'DKGKnowledgeAssets') continue;
    changed = true;
    if (log.transactionIndex === receipt.index) return;
    if (log.transactionIndex < receipt.index) {
      address = event.name === 'AssetStorageRemoved' ? ZeroAddress : event.args[1];
    }
  }
  if (!changed) return registered(receipt.blockNumber);
  if (address === undefined) return receipt.blockNumber > 0 ? registered(receipt.blockNumber - 1) : undefined;
  if (address !== ZeroAddress) return new Contract(address, loadAbi('DKGKnowledgeAssets'), provider);
}
