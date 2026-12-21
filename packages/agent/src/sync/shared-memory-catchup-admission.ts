// SPDX-License-Identifier: Apache-2.0

import type { Rfc64SwmRecoveryRuntimeAuthorityV1 } from '../rfc64/swm-recovery-plan-v1.js';

/** Compatibility surface for hosts that predate the selected recovery lane. */
export interface SharedMemoryCatchupAuthority {
  resolveRfc64SwmRecoveryRuntimeAuthorityV1?(id: string):
    Pick<Rfc64SwmRecoveryRuntimeAuthorityV1, 'lane' | 'active'> | undefined;
  canUseLegacySharedMemorySyncForContextGraphV1?(id: string): Promise<boolean>;
}

/** An absent authority resolver gives no evidence of selection. */
export function selectedCatchupState(
  agent: SharedMemoryCatchupAuthority,
  id: string,
): 'selected' | 'pending' | 'inactive' | undefined {
  if (!agent.resolveRfc64SwmRecoveryRuntimeAuthorityV1) return undefined;
  const authority = agent.resolveRfc64SwmRecoveryRuntimeAuthorityV1(id);
  if (authority?.lane !== 'selected-public') return 'inactive';
  return authority.active === true ? 'selected' : 'pending';
}

/** Decide afresh on each request, including after a refused recovery lease. */
export async function admitSharedMemoryCatchup(
  agent: SharedMemoryCatchupAuthority,
  id: string,
): Promise<'selected' | 'legacy' | 'pending' | 'inactive' | undefined> {
  const state = selectedCatchupState(agent, id);
  if (state === undefined || state === 'selected' || !agent.canUseLegacySharedMemorySyncForContextGraphV1) return state;
  const allowed = await agent.canUseLegacySharedMemorySyncForContextGraphV1(id);
  // The selected authority can commit while the private member proof is in flight.
  const current = selectedCatchupState(agent, id);
  return current !== 'selected' && allowed === true ? 'legacy' : current;
}
