// SPDX-License-Identifier: Apache-2.0

import type { DKGAgent } from '@origintrail-official/dkg-agent';
import type { DashboardDB } from '@origintrail-official/dkg-node-ui';
import { settlePrivateEmptyVmAfterJoinMetadata } from './context-graph-empty-vm-readiness.js';

/**
 * Once after subscriptions are restored, recover the crash window between confirmed
 * join metadata and a committed readiness proof. One graph at a time uses the ordinary
 * 30-second settlement and its bounded repeat schedule; startup never waits on RPCs.
 * Selection is only a hint: the proof rechecks membership, privacy and subscription
 * before committing, and the captured node lifetime prevents work after shutdown.
 */
export async function recoverApprovedMemberReadinessAtStartup(input: {
  agent: DKGAgent;
  dashboard: DashboardDB;
  log: (message: string) => void;
}): Promise<void> {
  const { agent, dashboard, log } = input;
  const stopSignal = agent.node.stopSignal;
  for (const { contextGraphId, agentAddress } of agent.getPendingApprovedMemberReadiness()) {
    if (stopSignal?.aborted) return;
    try {
      await settlePrivateEmptyVmAfterJoinMetadata(agent, dashboard, contextGraphId, agentAddress);
    } catch (error) {
      log(`[warn] Startup readiness proof for "${contextGraphId}" failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
