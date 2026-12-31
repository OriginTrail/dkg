// SPDX-License-Identifier: Apache-2.0
import { Contract, Interface, type JsonRpcProvider } from 'ethers';
import { loadAbi } from './evm-adapter-abi.js';
import { requestDomain } from './marketplace.js';

/** A block-tagged eth_call cannot see a storage address activated and
 * replaced in the same block. These logs only suggest candidates. The
 * gateway checks every candidate against the original request digest. */
async function storageDomainChanges(provider: JsonRpcProvider, address: string, block: number) {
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
  return [...candidates];
}

/** Historical state at height N includes the entire block. Try the end,
 * the opening state, and finally intermediate rotations. An unavailable
 * height need not prevent another block from providing the same binding. */
export async function* storageDomainHistory(
  blocks: readonly number[], hub: string, chainId: bigint,
  read: (probe: (rpc: JsonRpcProvider) => Promise<string[]>) => Promise<string[]>,
) {
  const heights = new Set<number>();
  const seen = new Set<string>();
  const failures: Error[] = [];
  async function* probe(kind: string, height: number, lookup: (rpc: JsonRpcProvider) => Promise<string[]>) {
    let addresses: string[];
    try {
      addresses = await read(lookup);
    } catch (cause) {
      failures.push(new Error(`${kind} at block ${height}`, { cause }));
      return;
    }
    for (const address of addresses) {
      const domain = requestDomain(chainId, address);
      if (seen.has(domain.verifyingContract)) continue;
      seen.add(domain.verifyingContract);
      yield domain;
    }
  }
  for (const block of new Set(blocks)) {
    for (const height of [block, block - 1]) {
      if (height < 0 || heights.has(height)) continue;
      heights.add(height);
      yield* probe('Hub storage binding', height, async provider => {
        const registry = new Contract(hub, loadAbi('Hub'), provider);
        return [await registry.getFunction('getContractAddress').staticCall('QueryInferenceStorage', { blockTag: height })];
      });
    }
    yield* probe('Hub rotation logs', block, provider => storageDomainChanges(provider, hub, block));
  }
  // The reader stops early as soon as every original digest is verified.
  // Exhaustion with a failed probe is different from a complete, empty history.
  if (failures.length) throw new AggregateError(failures,
    `Incomplete historical signing domain search: ${failures.map(f => f.message).join(', ')}`);
}
