// SPDX-License-Identifier: Apache-2.0
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { withWorker } from './catchup-worker.js';
const { createCatchupRunner } = await import('../../src/catchup-runner.js');
const { DKGAgent: RealDKGAgent } = await import('@origintrail-official/dkg-agent');

export function bridgeAgent(overrides: Record<string, unknown> = {}) {
  const calls: Record<string, unknown[][]> = { durable: [], shared: [], selectedShared: [] };
  let resolutionCalls = 0;
  const agent = {
    isPrivateContextGraph: async () => false,
    resolveSyncPeerWithProvenance: async () => {
      resolutionCalls += 1;
      return { peerId: 'peer-hint', provenance: 'bootstrap-hint' };
    },
    ensurePeerConnected: async () => {},
    primeCatchupConnections: async () => {},
    selectCatchupPeers: (peers: Array<{ toString(): string }>) => peers,
    listAdmittedConnectedPeers: RealDKGAgent.prototype.listAdmittedConnectedPeers,
    ensurePeerAdmittedForRecovery: async () => true,
    node: { libp2p: { getConnections: () => [] } },
    syncFromPeerDetailed: async (...args: unknown[]) => {
      calls.durable.push(args);
      return {};
    },
    syncSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
      calls.shared.push(args);
      return {};
    },
    syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
      calls.selectedShared.push(args);
      return { kind: 'selected-shared-memory', shared: {}, scopeComplete: true };
    },
    ...overrides,
  };
  return {
    agent: agent as unknown as DKGAgent,
    calls,
    resolutionCalls: () => resolutionCalls,
  };
}

/** Drive one `invoke` through the real bridge and return what it posted back. */
export async function invokeThroughBridge(agent: DKGAgent, method: string, args: unknown[]) {
  const { worker } = withWorker(() => createCatchupRunner(agent));
  return worker.invoke(1, method, args);
}
