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
export function mayRequestSelectedCatchup(state: SelectedState): boolean {
  return state === 'selected' || state === 'lease-only';
}

export function selectedCatchupState(
  agent: SharedMemoryCatchupAuthority,
  id: string,
): SelectedState {
  if (typeof agent.resolveRfc64SwmRecoveryRuntimeAuthorityV1 !== 'function') return 'lease-only';
  const authority = agent.resolveRfc64SwmRecoveryRuntimeAuthorityV1(id);
  if (authority?.lane !== 'selected-public') return 'inactive';
  return authority.active === true ? 'selected' : 'pending';
}

async function legacyPermission(agent: SharedMemoryCatchupAuthority, id: string): Promise<boolean> {
  if (mayRequestSelectedCatchup(selectedCatchupState(agent, id))) return false;
  return typeof agent.canUseLegacySharedMemorySyncForContextGraphV1 === 'function'
    && await agent.canUseLegacySharedMemorySyncForContextGraphV1(id) === true;
}

/** Permission is provisional. Start the legacy request synchronously after
 * checking current authority, including on fallback from a refused lease. */
export async function tryDispatchLegacyCatchup<T>(
  agent: SharedMemoryCatchupAuthority, id: string, dispatch: () => Promise<T>,
): Promise<{ kind: 'dispatched'; value: T } | { kind: 'skipped' }> {
  if (!await legacyPermission(agent, id)) return { kind: 'skipped' };
  if (mayRequestSelectedCatchup(selectedCatchupState(agent, id))) return { kind: 'skipped' };
  return { kind: 'dispatched', value: await dispatch() };
}
