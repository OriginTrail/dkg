// SPDX-License-Identifier: Apache-2.0
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { admitContextGraphReadCaller } from '@origintrail-official/dkg-agent/dist/context-graph-read-authority.js';

import { authenticatedAgentAddress, verifyToken, type AllowedHttpAuthentication } from '../auth.js';

/** Recheck the accepted credential, including query-string SSE bearers, at write time. */
export function streamCredentialGuard(
  auth: AllowedHttpAuthentication, tokens: Set<string>,
  agent: DKGAgent, operators: readonly string[],
) {
  const { acceptedToken } = auth;
  const caller = authenticatedAgentAddress(auth)?.toLowerCase();
  if (acceptedToken !== undefined) return () => verifyToken(acceptedToken, tokens)
    && agent.resolveAgentByToken(acceptedToken)?.toLowerCase() === caller;
  if (auth.principal.kind === 'agent') {
    const { agentAddress } = auth.principal;
    return () => operators.some(address => address.toLowerCase() === caller)
      || agent.getLocalAgentMode(agentAddress) !== undefined;
  }
  return () => auth.mode === 'disabled';
}

export function graphStreamGuard(agent: DKGAgent, callerAgentAddress?: string) {
  return async (id: string, signal?: AbortSignal, layers?: readonly string[]) => {
    try {
      if (layers?.includes('swm')) return await agent.canReadPeerPromotions(id, callerAgentAddress, signal);
      const decision = await agent.resolveContextGraphReadAuthority(id, { callerAgentAddress, signal });
      const { outcome } = admitContextGraphReadCaller(decision, callerAgentAddress);
      return outcome === 'unavailable' ? 'retry' as const : outcome === 'admitted';
    } catch {
      return 'retry' as const;
    }
  };
}
