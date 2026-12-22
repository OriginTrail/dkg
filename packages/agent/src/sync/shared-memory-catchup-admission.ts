// SPDX-License-Identifier: Apache-2.0

import type { Rfc64SwmRecoveryRuntimeAuthorityV1 } from '../rfc64/swm-recovery-plan-v1.js';

/** Compatibility surface for hosts that predate the selected recovery lane. */
export interface SharedMemoryCatchupAuthority {
  resolveRfc64SwmRecoveryRuntimeAuthorityV1?(id: string):
    Pick<Rfc64SwmRecoveryRuntimeAuthorityV1, 'lane' | 'active'> | undefined;
  canUseLegacySharedMemorySyncForContextGraphV1?(id: string): Promise<boolean>;
}

type SelectedState = 'selected' | 'pending' | 'inactive' | 'lease-only';

/** A host with no resolver delegates admission to the selected lease. */
export function mayRequestSelectedCatchup(state: SelectedState | 'legacy'): boolean {
  return state === 'selected' || state === 'lease-only';
}

export function selectedCatchupState(
  agent: SharedMemoryCatchupAuthority,
  id: string,
): SelectedState {
  if (!agent.resolveRfc64SwmRecoveryRuntimeAuthorityV1) return 'lease-only';
  const authority = agent.resolveRfc64SwmRecoveryRuntimeAuthorityV1(id);
  if (authority?.lane !== 'selected-public') return 'inactive';
  return authority.active === true ? 'selected' : 'pending';
}

/** Decide afresh on each request, including after a refused recovery lease. */
export async function admitSharedMemoryCatchup(
  agent: SharedMemoryCatchupAuthority,
  id: string,
): Promise<SelectedState | 'legacy'> {
  const state = selectedCatchupState(agent, id);
  if (mayRequestSelectedCatchup(state) || !agent.canUseLegacySharedMemorySyncForContextGraphV1) return state;
  const allowed = await agent.canUseLegacySharedMemorySyncForContextGraphV1(id);
  // The selected authority can commit while the private member proof is in flight.
  const current = selectedCatchupState(agent, id);
  return !mayRequestSelectedCatchup(current) && allowed === true ? 'legacy' : current;
}
