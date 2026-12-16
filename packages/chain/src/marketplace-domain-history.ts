// SPDX-License-Identifier: Apache-2.0
import { Interface, type JsonRpcProvider } from 'ethers';
import { loadAbi } from './evm-adapter-abi.js';
import { requestDomain } from './marketplace.js';

/** A block-tagged eth_call cannot see a storage address activated and
 * replaced in the same block. These logs only suggest candidates. The
 * gateway checks every candidate against the original request digest. */
export async function storageDomainChanges(provider: JsonRpcProvider, address: string, block: number, chainId: bigint) {
  const hub = new Interface(loadAbi('Hub'));
  const events = ['NewContract', 'ContractChanged', 'ContractRemoved'];
  const logs = await provider.getLogs({
    address, fromBlock: block, toBlock: block, topics: [events.map(name => hub.getEvent(name)!.topicHash)],
  });
  const candidates = new Set<string>();
  for (const log of logs) {
    const event = hub.parseLog(log);
    if (event?.args[0] === 'QueryInferenceStorage') candidates.add(event.args[1]);
  }
  return [...candidates].map(storage => requestDomain(chainId, storage));
}
