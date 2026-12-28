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
/** The spy that is in place, with the agents whose rounds it replaces. They end together. */
let installed: { readonly dispatch: OwnedRound; readonly rounds: WeakMap<object, OwnedRound> } | undefined;

/** Replace the graph-owned rounds of this agent. Other agents keep theirs, and `vi.restoreAllMocks` ends it. */
export function stubOwnedRounds(agent: object, round: OwnedRound): void {
  const spy = vi.spyOn(ownedRound, 'runGraphOwnedDurableRecovery');
  // Restored or reset since, the spy says nothing of the earlier agents any more: they are back on the real rounds.
  if (installed === undefined || spy.getMockImplementation() !== installed.dispatch) {
    const rounds = new WeakMap<object, OwnedRound>();
    installed = { rounds, dispatch: async request => (rounds.get(request.host.owner) ?? run)(request) };
    spy.mockImplementation(installed.dispatch);
  }
  installed.rounds.set(agent, round);
}
