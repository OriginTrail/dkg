import { vi } from 'vitest';
import type { OperationContext } from '@origintrail-official/dkg-core';
import { DKGAgentBase } from '../../src/dkg-agent-base.js';
import type { DurableRecoveryHost } from '../../src/durable-recovery-host.js';
import * as ownedRound from '../../src/durable-recovery-owned-round.js';

type OwnedRound = typeof ownedRound.runGraphOwnedDurableRecovery;

/** What a request of this agent's recovery owner is bound to. */
export function ownedRecoveryBinding(agent: object, ctx: OperationContext) {
  const host: DurableRecoveryHost = (DKGAgentBase as any).createDurableRecoveryCapabilities(agent);
  return { host, authority: host.resolveOrdinaryAuthority(ctx, {}) };
}

const run = ownedRound.runGraphOwnedDurableRecovery;
const stubs = new WeakMap<object, OwnedRound>();

/** Replace the graph-owned rounds of this agent. Other agents keep theirs, and `vi.restoreAllMocks` ends it. */
export function stubOwnedRounds(agent: object, round: OwnedRound): void {
  stubs.set(agent, round);
  vi.spyOn(ownedRound, 'runGraphOwnedDurableRecovery')
    .mockImplementation(async request => (stubs.get(request.host.owner) ?? run)(request));
}
