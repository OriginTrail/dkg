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

type ReceiptLogs = readonly { topics: readonly string[]; data: string }[];

/** Decode only the named event, retaining receipt order and multiplicity. */
export function* receiptEvents(iface: ethers.Interface, name: string, logs: ReceiptLogs) {
  const event = iface.getEvent(name);
  if (!event) throw new Error(`Unknown receipt event ${name}`);
  for (const log of logs) {
    if (log.topics[0] === event.topicHash) yield iface.decodeEventLog(event, log.data, log.topics);
  }
}

export function findReceiptEvent(iface: ethers.Interface, name: string, logs: ReceiptLogs): ethers.Result | null {
  for (const args of receiptEvents(iface, name, logs)) return args;
  return null;
}
