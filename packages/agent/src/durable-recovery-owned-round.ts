// SPDX-License-Identifier: Apache-2.0
import type { OperationContext } from '@origintrail-official/dkg-core';
import type { DurableRecoveryHost } from './durable-recovery-host.js';
import type { DurableRecoveryAuthority } from './durable-recovery-authority.js';
import type { DurableRecoverySchedulingOptions, WorkStartedOptions } from './durable-recovery-types.js';
import type { GraphOwnedRecoveryInput } from './sync/requester/graph-owned-recovery.js';
import type { DurableRecoveryRoundOutcome } from './sync/durable-recovery-round.js';
import type { DurableSyncAdmissionBoundary } from './sync/requester/admission-boundary.js';
import { createIncompleteDurableSyncResult } from './sync/durable-progress.js';
import { getSyncBackpressureBusyError } from './sync/backpressure.js';
import { runAdmittedGraphOwnedDurableGraph } from './durable-recovery-graph.js';
import { createDurableGraphScheduler, reportDurableDeferral, DURABLE_RECOVERY_HARD_TIMEOUT_MS } from './durable-recovery-scheduling.js';

/** One owner, one graph and one required round decision. Multi-graph fanout has no owner state. */
export interface GraphOwnedDurableRecoveryRequest {
  readonly host: DurableRecoveryHost;
  readonly authority: DurableRecoveryAuthority;
  readonly ctx: OperationContext;
  readonly remotePeerId: string;
  readonly contextGraphId: string;
  readonly recovery: GraphOwnedRecoveryInput;
  /** The owner's boundary for this one round: it says how far admission let it go, also when it throws. */
  readonly admission: DurableSyncAdmissionBoundary;
  readonly options?: DurableRecoverySchedulingOptions;
}
/** A round before the agent has bound it to its capabilities and its ordinary authority (`runGraphOwnedRound`). */
export type GraphOwnedRoundRequest = Omit<GraphOwnedDurableRecoveryRequest, 'host' | 'authority'>;
/** What a caller of the agent's `runGraphOwnedDurableRecoveryRound` gives. The agent adds the rest, for this one round. */
export type AgentGraphOwnedRecoveryRequest = Omit<GraphOwnedRoundRequest, 'admission' | 'options'> & {
  readonly options?: DurableRecoverySchedulingOptions & WorkStartedOptions;
};

export async function runGraphOwnedDurableRecovery(request: GraphOwnedDurableRecoveryRequest): Promise<DurableRecoveryRoundOutcome> {
  const { host, authority, ctx, remotePeerId, contextGraphId, recovery, admission, options } = request;
  const scheduler = createDurableGraphScheduler({ host, ctx, remotePeerId, admission, options,
    exactRecovery: false, extendedRecovery: options?.settlementSliceTimeoutMs !== undefined,
    maximumTimeoutMs: DURABLE_RECOVERY_HARD_TIMEOUT_MS });
  const { operation } = scheduler;
  const notStarted = (deferredBackpressure = 0): DurableRecoveryRoundOutcome => ({
    result: { ...createIncompleteDurableSyncResult(), deferredBackpressure }, decision: { strategy: 'not-started' },
  });
  try {
    if (operation.signal?.aborted) return notStarted();
    // Mutable owner continuation is never shared by single-flight coalescing.
    // The same physical graph lock and capacity admission as ordinary sync still apply.
    return await scheduler.runGraph(contextGraphId, () => runAdmittedGraphOwnedDurableGraph({
      host, authority, ctx, remotePeerId, contextGraphId, recovery, options: scheduler.graphOptions,
    }));
  } catch (error) {
    if (operation.signal?.aborted) return notStarted();
    const busy = getSyncBackpressureBusyError(error);
    if (!busy) throw error;
    // Nothing inside a round asks for admission again: a refusal is the round's own, before any work.
    admission.defer();
    reportDurableDeferral(host, ctx, contextGraphId, busy);
    return notStarted(1);
  } finally { operation.dispose(); }
}
