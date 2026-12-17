import { ethers } from 'ethers';
import { createRequire } from 'node:module';

const load = createRequire(import.meta.url);
export type TrackedContractName = 'ContextGraphWaiverStorage' | 'ParametersStorage' | 'ContextGraphs' |
  'ContextGraphStorage' | 'Token' | 'IdentityStorage' | 'DKGPublishingConvictionNFT' |
  'PublishingConviction' | 'PublishingConvictionStorage' | 'DKGKnowledgeAssets' | 'Hub';

/** Read the same tracked ABI JSON as the local contracts. No deployment or RPC needed. */
export function contractInterface(name: TrackedContractName): ethers.Interface {
  const abi: ethers.JsonFragment[] = load(`../../packages/evm-module/abi/${name}.json`);
  return new ethers.Interface(abi);
}

/** Decode the tracked PublishingConviction event, ignoring unrelated receipt logs. */
export function agentsClearedEvent(iface: ethers.Interface, logs: readonly { topics: readonly string[]; data: string }[]) {
  const topic = iface.getEvent('AgentsCleared')!.topicHash;
  const event = logs.find(log => log.topics[0] === topic);
  if (!event) return null;
  const args = iface.decodeEventLog('AgentsCleared', event.data, event.topics);
  return { accountId: args.accountId as bigint, owner: args.owner as string, count: args.cleared as bigint };
}

/** The bulk call can bubble up the storage contract's duplicate registration error. */
export function bulkRegistrationInterface(): ethers.Interface {
  const logic = contractInterface('PublishingConviction');
  const error = contractInterface('PublishingConvictionStorage').getError('AgentAlreadyRegistered');
  if (!error) throw new Error('Missing registration error in PublishingConvictionStorage');
  return new ethers.Interface([...logic.fragments, error]);
}
