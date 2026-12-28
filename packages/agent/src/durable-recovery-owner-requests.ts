// SPDX-License-Identifier: Apache-2.0
import type { OperationContext } from '@origintrail-official/dkg-core';
import type { DurableRecoveryHost } from './durable-recovery-host.js';
import type { DurableRecoveryRunnerDependencies } from './sync/durable-recovery-runner.js';
import { runGraphOwnedDurableRecovery } from './durable-recovery-owned-round.js';
import { DURABLE_RECOVERY_HARD_TIMEOUT_MS } from './durable-recovery-scheduling.js';
import { runExactRecovery } from './exact-recovery-execution.js';
import { FOREGROUND_CATCHUP_SYNC_PRIORITY } from './sync/catchup-policy.js';
import { exactRecoveryActionOutcome } from './sync/durable-recovery-action.js';
import { createUalOnlyExactAssetSelection } from './sync/exact-assets.js';
import { exactAssetFetchSessionPolicy } from './sync/requester/exact-durable-fetch.js';

/** A recovery owner stops starting new assets after this scheduling quantum. */
const DURABLE_RECOVERY_SETTLEMENT_SLICE_TIMEOUT_MS = 120_000;

/**
 * The requests that the owner of a graph's durable recovery makes of a peer: a round of the graph, and an exact
 * request for the assets that a round found missing. The capabilities, the ordinary authority and the node's stop
 * signal are read for each request, so that none runs with those of an earlier one.
 */
export function createGraphOwnedRecoveryRequests(owner: {
  readonly ctx: OperationContext;
  readonly contextGraphId: string;
  capabilities(): DurableRecoveryHost;
  stopSignal(): AbortSignal | undefined;
}): Required<Pick<DurableRecoveryRunnerDependencies, 'executeSlice' | 'executeExactSlice'>> {
  const { ctx, contextGraphId } = owner;
  const bind = () => {
    const host = owner.capabilities();
    return { host, authority: host.resolveOrdinaryAuthority(ctx, {}), ctx, contextGraphId };
  };
  return {
    executeSlice: async (remotePeerId, recovery, admission) => runGraphOwnedDurableRecovery({
      ...bind(), remotePeerId, recovery, admission,
      options: { stopOnBackoffWorthyFailure: true, totalTimeoutMs: DURABLE_RECOVERY_HARD_TIMEOUT_MS,
        settlementSliceTimeoutMs: DURABLE_RECOVERY_SETTLEMENT_SLICE_TIMEOUT_MS,
        signal: owner.stopSignal(), priority: FOREGROUND_CATCHUP_SYNC_PRIORITY, source: 'vm-recovery' },
    }),
    executeExactSlice: async (remotePeerId, assetUals, admission) => {
      const exact = await runExactRecovery({
        ...bind(), remotePeerId, admission,
        policy: exactAssetFetchSessionPolicy(createUalOnlyExactAssetSelection(assetUals)),
        options: { signal: owner.stopSignal(), totalTimeoutMs: DURABLE_RECOVERY_HARD_TIMEOUT_MS },
      });
      return exactRecoveryActionOutcome(exact.result, exact.disposition === 'found');
    },
  };
}
