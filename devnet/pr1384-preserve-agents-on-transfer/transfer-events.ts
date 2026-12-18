import { ethers } from 'ethers';

/** Decode the tracked PublishingConviction event, ignoring unrelated receipt logs. */
export function agentsClearedEvent(iface: ethers.Interface, logs: readonly { topics: readonly string[]; data: string }[]) {
  const topic = iface.getEvent('AgentsCleared')!.topicHash;
  const event = logs.find(log => log.topics[0] === topic);
  if (!event) return null;
  const args = iface.decodeEventLog('AgentsCleared', event.data, event.topics);
  return { accountId: args.accountId as bigint, owner: args.owner as string, count: args.cleared as bigint };
}
