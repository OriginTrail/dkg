// SPDX-License-Identifier: Apache-2.0

import type { DKGAgent } from '@origintrail-official/dkg-agent';

type Authority = NonNullable<ReturnType<DKGAgent['resolveRfc64SwmRecoveryRuntimeAuthorityV1']>>;

/** Compatibility surface for hosts that predate the selected recovery lane. */
export interface SharedMemoryCatchupAuthority {
  resolveRfc64SwmRecoveryRuntimeAuthorityV1?(id: string):
    Pick<Authority, 'lane' | 'active'> | undefined;
  canUseLegacySharedMemorySyncForContextGraphV1?(id: string): Promise<boolean>;
}

type SelectedState = 'selected' | 'pending' | 'inactive';

/** A host with no resolver delegates admission to the selected lease.
 * A resolver that found no authority has instead declined this lane. */
export function selectedCatchupState(
  agent: SharedMemoryCatchupAuthority,
  id: string,
): SelectedState {
  if (typeof agent.resolveRfc64SwmRecoveryRuntimeAuthorityV1 !== 'function') return 'selected';
  const authority = agent.resolveRfc64SwmRecoveryRuntimeAuthorityV1(id);
  if (authority?.lane !== 'selected-public') return 'inactive';
  return authority.active === true ? 'selected' : 'pending';
}

/** Permission is provisional. Start the legacy request synchronously after
 * checking current authority, including on fallback from a refused lease. */
export async function tryDispatchLegacyCatchup<T>(
  agent: SharedMemoryCatchupAuthority, id: string, dispatch: () => Promise<T>, closed?: () => boolean,
): Promise<{ kind: 'dispatched'; value: T } | { kind: 'skipped' | 'preempted' }> {
  if (selectedCatchupState(agent, id) === 'selected') return { kind: 'preempted' };
  if (typeof agent.canUseLegacySharedMemorySyncForContextGraphV1 !== 'function'
    || await agent.canUseLegacySharedMemorySyncForContextGraphV1(id) !== true) return { kind: 'skipped' };
  if (selectedCatchupState(agent, id) === 'selected') return { kind: 'preempted' };
  if (closed?.()) return { kind: 'skipped' };
  return { kind: 'dispatched', value: await dispatch() };
}
