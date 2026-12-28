import type { OperationContext } from '@origintrail-official/dkg-core';
import type { DKGAgent } from '../../src/dkg-agent.js';
import { DKGAgentBase } from '../../src/dkg-agent-base.js';
import type { DurableRecoveryHost } from '../../src/durable-recovery-host.js';

/** What a request of this agent's recovery owner is bound to. */
export function ownedRecoveryBinding(agent: object, ctx: OperationContext) {
  const host: DurableRecoveryHost = (DKGAgentBase as any).createDurableRecoveryCapabilities(agent);
  return { host, authority: host.resolveOrdinaryAuthority(ctx, {}) };
}

/** Replace the graph-owned rounds of this agent, and of no other one. */
export function stubOwnedRounds(agent: object, runGraphOwnedRound: DKGAgent['runGraphOwnedRound']): void {
  Object.assign(agent, { runGraphOwnedRound });
}
