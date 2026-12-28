// SPDX-License-Identifier: Apache-2.0
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { withWorker } from './catchup-worker.js';
const { createCatchupRunner } = await import('../../src/catchup-runner.js');
const { DKGAgent: RealDKGAgent, skippedDurableSync } = await import('@origintrail-official/dkg-agent');

export function bridgeAgent(overrides: Record<string, unknown> = {}, canDispatch?: (id: string) => boolean | Promise<boolean>) {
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
  // Simulate the bundled agent's check at the dispatch boundary.
  if (canDispatch) {
    const peer = agent.syncFromPeerDetailed;
    const graph = overrides.syncDurableRecoveryContextGraph as (id: string, options: unknown) => Promise<unknown>;
    Object.assign(agent, {
      syncFromPeerDetailed: async (id: string, graphs: string[], ...args: unknown[]) =>
        await canDispatch(graphs[0]!) ? peer(id, graphs, ...args) : skippedDurableSync('catalog-authoritative'),
      syncDurableRecoveryContextGraph: async (id: string, options: unknown) =>
        await canDispatch(id) ? graph(id, options) : { result: skippedDurableSync('catalog-authoritative') },
    });
  }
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
