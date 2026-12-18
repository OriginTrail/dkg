import { ethers } from 'ethers';
import { createRequire } from 'node:module';

const load = createRequire(import.meta.url);
export type TrackedContractName = 'ContextGraphWaiverStorage' | 'ParametersStorage' | 'ContextGraphs' |
  'ContextGraphStorage' | 'Token' | 'IdentityStorage' | 'DKGPublishingConvictionNFT' |
  'PublishingConviction' | 'PublishingConvictionStorage' | 'DKGKnowledgeAssets' | 'Hub' | 'RandomSamplingStorage';

/** Read the same tracked ABI JSON as the local contracts. No deployment or RPC needed. */
export function contractInterface(name: TrackedContractName): ethers.Interface {
  const abi: ethers.JsonFragment[] = load(`../../packages/evm-module/abi/${name}.json`);
  return new ethers.Interface(abi);
}

export function findReceiptEvent(
  iface: ethers.Interface, name: string, logs: readonly { topics: readonly string[]; data: string }[],
) {
  const event = iface.getEvent(name);
  if (!event) throw new Error(`Unknown receipt event ${name}`);
  const log = logs.find(entry => entry.topics[0] === event.topicHash);
  return log ? iface.decodeEventLog(event, log.data, log.topics) : null;
}
