// daemon/context-graph-catchup-lane-activation.ts
//
// The start of a catch-up job for a public graph that is not registered on
// chain: the selection that activates the graph's selected shared-memory lane
// is made for the job itself, beside its first steps. A subscribe also puts
// that selection into the node's scheduled batch, which can take longer than
// the job waits for the lane.

import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { selectedCatchupState } from '../shared-memory-catchup-admission.js';

/**
 * Select the graph now when its lane is accepted but not active yet. No
 * catch-up holds a lease of an inactive lane, so none loses one. The job does
 * not wait for the selection, and nothing of its outcome reaches the job: when
 * it fails, the graph goes back into the scheduled batch.
 *
 * Only for the accepted settings of a public graph without a registration:
 * they are in memory, so the selection asks neither the chain nor a peer. A host
 * that cannot tell keeps to the scheduled batch.
 */
export function activateCatchupLane(agent: DKGAgent, contextGraphId: string, report?: (ms: number) => void): void {
  const isPending = () => selectedCatchupState(agent, contextGraphId) === 'pending'
    && agent.hasAcceptedRfc64PublicUnregisteredAuthorityV1?.(contextGraphId) === true;
  void (async () => {
    if (!isPending()) return;
    const started = performance.now();
    try {
      await agent.reconcileRfc64CatalogResponsibilityV1(contextGraphId);
    } catch {
      if (isPending()) agent.scheduleRfc64CatalogResponsibilityReconciliationV1?.(contextGraphId);
    } finally {
      report?.(Math.round(performance.now() - started));
    }
  })().catch(() => undefined);
}
