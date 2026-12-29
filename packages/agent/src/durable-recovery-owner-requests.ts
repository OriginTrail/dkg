// SPDX-License-Identifier: Apache-2.0
import type { OperationContext } from '@origintrail-official/dkg-core';
import type { DurableRecoveryHost } from './durable-recovery-host.js';
import type { DurableRecoveryRunnerDependencies } from './sync/durable-recovery-runner.js';
import type { GraphOwnedRoundRequest } from './durable-recovery-owned-round.js';
import type { DurableRecoveryRoundOutcome } from './sync/durable-recovery-round.js';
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
 * request for the assets that a round found missing. The node's stop signal is read for each request, and so are the
 * capabilities and the ordinary authority: for a round by the agent, which runs it, and for an exact request here.
 */
export function createGraphOwnedRecoveryRequests(owner: {
  readonly ctx: OperationContext;
  readonly contextGraphId: string;
  runRound(request: GraphOwnedRoundRequest): Promise<DurableRecoveryRoundOutcome>;
  capabilities(): DurableRecoveryHost;
  stopSignal(): AbortSignal | undefined;
}): Required<Pick<DurableRecoveryRunnerDependencies, 'executeSlice' | 'executeExactSlice'>> {
  const { ctx, contextGraphId } = owner;
  return {
    executeSlice: async (remotePeerId, recovery, admission) => owner.runRound({
      ctx, contextGraphId, remotePeerId, recovery, admission,
      options: { stopOnBackoffWorthyFailure: true, totalTimeoutMs: DURABLE_RECOVERY_HARD_TIMEOUT_MS,
        settlementSliceTimeoutMs: DURABLE_RECOVERY_SETTLEMENT_SLICE_TIMEOUT_MS,
        signal: owner.stopSignal(), priority: FOREGROUND_CATCHUP_SYNC_PRIORITY, source: 'vm-recovery' },
    }),
    executeExactSlice: async (remotePeerId, assetUals, admission) => {
      const host = owner.capabilities();
      const exact = await runExactRecovery({
        host, authority: host.resolveOrdinaryAuthority(ctx, {}), ctx, contextGraphId, remotePeerId, admission,
        policy: exactAssetFetchSessionPolicy(createUalOnlyExactAssetSelection(assetUals)),
        options: { signal: owner.stopSignal(), totalTimeoutMs: DURABLE_RECOVERY_HARD_TIMEOUT_MS },
      });
      return exactRecoveryActionOutcome(exact.result, exact.disposition === 'found');
    },
  };
}
