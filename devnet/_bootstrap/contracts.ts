import { ethers } from 'ethers';
import { createRequire } from 'node:module';

const load = createRequire(import.meta.url);
export const ABI_FILES = {
  Hub: 'Hub',
  DKGKnowledgeAssets: 'DKGKnowledgeAssets',
  DKGPublishingConvictionNFT: 'DKGPublishingConvictionNFT',
  Token: 'Token',
  EpochStorageV8: 'EpochStorage',
  Chronos: 'Chronos',
  RandomSamplingStorage: 'RandomSamplingStorage',
  StakingV10: 'StakingV10',
  ParametersStorage: 'ParametersStorage',
  IdentityStorage: 'IdentityStorage',
  ProfileStorage: 'ProfileStorage',
  ContextGraphs: 'ContextGraphs',
  ContextGraphWaiverStorage: 'ContextGraphWaiverStorage',
  PublishingConviction: 'PublishingConviction',
  PublishingConvictionStorage: 'PublishingConvictionStorage',
  ContextGraphStorage: 'ContextGraphStorage',
} as const;
export type TrackedContractName = keyof typeof ABI_FILES;

/** Read the same tracked ABI JSON as the local contracts. No deployment or RPC needed. */
export function contractInterface(name: TrackedContractName): ethers.Interface {
  const basename = ABI_FILES[name];
  const abi: ethers.JsonFragment[] = load(`../../packages/evm-module/abi/${basename}.json`);
  return new ethers.Interface(abi);
}

export type ReceiptLogs = readonly { topics: readonly string[]; data: string }[];

/** Decode only the named event, retaining receipt order and multiplicity. */
export function* receiptEvents(iface: ethers.Interface, name: string, logs: ReceiptLogs) {
  const event = iface.getEvent(name);
  if (!event) throw new Error(`Unknown receipt event ${name}`);
  for (const log of logs) {
    if (log.topics[0] !== event.topicHash) continue;
    let decoded: ethers.Result;
    try { decoded = iface.decodeEventLog(event, log.data, log.topics); }
    catch { continue; }
    if (!ethers.checkResultErrors(decoded).length) yield decoded;
  }
}

export function findReceiptEvent(iface: ethers.Interface, name: string, logs: ReceiptLogs): ethers.Result | null {
  for (const args of receiptEvents(iface, name, logs)) return args;
  return null;
}
