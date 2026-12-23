import { findReceiptEvent } from '../_bootstrap/contracts.js';
import { ethers } from 'ethers';

/** Decode the tracked PublishingConviction event, ignoring unrelated receipt logs. */
export function agentsClearedEvent(iface: ethers.Interface, logs: readonly { topics: readonly string[]; data: string }[]) {
  const args = findReceiptEvent(iface, 'AgentsCleared', logs);
  if (!args) return null;
  return { accountId: args.accountId as bigint, owner: args.owner as string, count: args.cleared as bigint };
}
