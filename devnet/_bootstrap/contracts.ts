import { ethers } from 'ethers';
import { createRequire } from 'node:module';

const load = createRequire(import.meta.url);
export const CONTRACTS = {
  Hub: { source: 'configured' },
  DKGKnowledgeAssets: { source: 'asset' },
  DKGPublishingConvictionNFT: { source: 'hub' },
  Token: { source: 'hub' },
  EpochStorageV8: { source: 'hub', abi: 'EpochStorage' },
  Chronos: { source: 'hub' },
  RandomSamplingStorage: { source: 'hub' },
  StakingV10: { source: 'hub' },
  ParametersStorage: { source: 'hub' },
  IdentityStorage: { source: 'hub' },
  ProfileStorage: { source: 'hub' },
  ContextGraphs: { source: 'hub', optional: true },
  ContextGraphWaiverStorage: { source: 'hub', optional: true },
  PublishingConviction: { source: 'hub', optional: true },
  PublishingConvictionStorage: { source: 'hub', optional: true },
  ContextGraphStorage: { source: 'facade' },
} as const;
export type TrackedContractName = keyof typeof CONTRACTS;
export type HubContractName = {
  [K in TrackedContractName]: typeof CONTRACTS[K]['source'] extends 'facade' ? never : K
}[TrackedContractName];

/** Read the same tracked ABI JSON as the local contracts. No deployment or RPC needed. */
export function contractInterface(name: TrackedContractName): ethers.Interface {
  const entry = CONTRACTS[name];
  const basename = 'abi' in entry ? entry.abi : name;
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
