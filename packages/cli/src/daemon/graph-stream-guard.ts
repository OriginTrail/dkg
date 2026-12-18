// SPDX-License-Identifier: Apache-2.0
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { admitContextGraphReadCaller } from '@origintrail-official/dkg-agent/dist/context-graph-read-authority.js';

export function graphStreamGuard(agent: DKGAgent, callerAgentAddress?: string) {
  return async (id: string, signal?: AbortSignal) => {
    const decision = await agent.resolveContextGraphReadAuthority(id, { callerAgentAddress, signal });
    return admitContextGraphReadCaller(decision, callerAgentAddress).outcome === 'admitted';
  };
}
