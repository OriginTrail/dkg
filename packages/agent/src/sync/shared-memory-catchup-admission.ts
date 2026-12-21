// SPDX-License-Identifier: Apache-2.0

/** Compatibility surface for hosts that predate the selected recovery lane. */
export interface SharedMemoryCatchupAuthority {
  resolveRfc64SwmRecoveryRuntimeAuthorityV1?(id: string): {
    readonly lane: string | null;
    readonly active: boolean;
  } | undefined;
  canUseLegacySharedMemorySyncForContextGraphV1?(id: string): Promise<boolean>;
}

/** Without a resolver the selected operation must still acquire its recovery lease. */
export function selectedCatchupState(
  agent: SharedMemoryCatchupAuthority,
  id: string,
): 'selected' | 'pending' | 'inactive' {
  if (!agent.resolveRfc64SwmRecoveryRuntimeAuthorityV1) return 'selected';
  const authority = agent.resolveRfc64SwmRecoveryRuntimeAuthorityV1(id);
  if (authority?.lane !== 'selected-public') return 'inactive';
  return authority.active === true ? 'selected' : 'pending';
}

/** Decide afresh on each request, including after a refused recovery lease. */
export async function admitSharedMemoryCatchup(
  agent: SharedMemoryCatchupAuthority,
  id: string,
): Promise<'selected' | 'legacy' | 'pending' | 'inactive'> {
  const state = selectedCatchupState(agent, id);
  if (state === 'selected' || !agent.canUseLegacySharedMemorySyncForContextGraphV1) return state;
  const allowed = await agent.canUseLegacySharedMemorySyncForContextGraphV1(id);
  // The selected authority can commit while the private member proof is in flight.
  const current = selectedCatchupState(agent, id);
  return current !== 'selected' && allowed === true ? 'legacy' : current;
}
