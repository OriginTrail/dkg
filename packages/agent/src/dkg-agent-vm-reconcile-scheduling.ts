// SPDX-License-Identifier: Apache-2.0

/** Focused VM-reconcile candidate selection and sweep orchestration mixin. */

import { isProcessLocalSubscription } from './context-graph-subscription-policy.js';
import { DKGAgentBase } from './dkg-agent-base.js';
import type { DKGAgent } from './dkg-agent.js';
import { SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';

const VM_RECONCILE_SYSTEM_CONTEXT_GRAPH_IDS = new Set<string>(
  Object.values(SYSTEM_CONTEXT_GRAPHS),
);

export class VmReconcileSchedulingMethods extends DKGAgentBase {
  protected selectVmReconcileTargets(this: DKGAgent, purpose: 'live' | 'sweep' = 'live') {
    const bound = new Set<string>();
    const liveOnly: string[] = [];
    const unbound: string[] = [];
    // The catalog selector omits active subscriptions and appends catalog-only
    // intent in deterministic order. Evaluate the shared admission rules once.
    const catalog = new Set(this.rfc64SelectedVmReconcileTargetIds());
    const ids = new Set([...this.subscribedContextGraphs.keys()].filter(id => !catalog.has(id)));
    for (const id of catalog) ids.add(id);
    for (const localCgId of ids) {
      const sub = this.subscribedContextGraphs.get(localCgId);
      if (!sub?.subscribed && !sub?.coreHosted && !catalog.has(localCgId)) continue;
      if (VM_RECONCILE_SYSTEM_CONTEXT_GRAPH_IDS.has(localCgId)
        || this.contextGraphRegistrationsInFlight?.has(localCgId)) continue;
      const binding = sub && this.contextGraphBindingState.currentBindingFor(localCgId, sub);
      // Unbound local creations and accepted off-chain authorities have no VM inventory.
      if (!binding && this.localContextGraphProvenance.hasLocalCreate(localCgId)) continue;
      if (binding?.bindingKind !== 'authoritative' && this.hasAcceptedRfc64UnregisteredAuthorityV1(localCgId)) continue;
      if (catalog.has(localCgId)) bound.add(localCgId);
      else if (purpose === 'sweep' && sub && isProcessLocalSubscription(sub)
        && !Object.hasOwn(this.config.rfc64CatalogExecutionPlan.selectedAuthority, localCgId)) liveOnly.push(localCgId);
      else if (binding) bound.add(localCgId);
      else if (sub?.subscribed) unbound.push(localCgId);
    }
    return {
      liveOnly, bound: [...bound],
      unbound: unbound.filter(key => !bound.has(key)),
    };
  }

  /** Whether a graph is selected for VM reconciliation, including unbound subscriptions.
   * This query performs no admission, chain reads, or lifecycle transition.
   */
  isVmReconcileTargetSelected(this: DKGAgent, contextGraphId: string): boolean {
    const { bound, unbound } = this.selectVmReconcileTargets();
    return bound.includes(contextGraphId) || unbound.includes(contextGraphId);
  }

  protected prepareVmReconcileSweep(this: DKGAgent, purpose: 'sweep' | 'live') {
    if (this.started && !this.vmReconcileRuntimeReady) return;
    const lifecycleGeneration = this.workLifetime.generation;
    const lifecycleSignal = this.workLifetime?.signal;
    const isLifecycleCurrent = () => !this.vmReconcileRotationClosed
      && !lifecycleSignal?.aborted
      && this.workLifetime.generation === lifecycleGeneration;
    const scheduling = this.vmReconcileScheduling;
    if (!isLifecycleCurrent() || !this.vmReconcileEnabled() || !scheduling) return;
    const { liveOnly, bound, unbound } = this.selectVmReconcileTargets(purpose);
    if (liveOnly.length > 0) {
      const due = new Set(this.vmRefreshQueue.dueContextGraphIds());
      scheduling.revisitLiveOnly(liveOnly, due, id => this.vmRefreshWorkers.has(id));
    }
    return { scheduling, isLifecycleCurrent, lifecycleSignal, bound, unbound };
  }

  /** Timer-only admission turn; physical workers never serialize later ticks. */
  protected scheduleVmReconcileSweep(this: DKGAgent): void {
    const sweep = this.prepareVmReconcileSweep('sweep');
    if (!sweep) return;
    sweep.scheduling.scheduleSweep(sweep.bound, sweep.unbound, sweep.isLifecycleCurrent);
  }

  /** Complete one finite selected rotation and its bounded discovery allowance. */
  async runVmReconcileSweep(this: DKGAgent): Promise<void> {
    const sweep = this.prepareVmReconcileSweep('live');
    if (!sweep) return;
    await sweep.scheduling.completeSweep(
      sweep.bound,
      sweep.unbound,
      sweep.isLifecycleCurrent,
      sweep.lifecycleSignal,
    );
  }

  /**
   * The phonebook now resolves these graphs' curators. Re-rank their exact
   * recovery now: pre-network suppression sees only connected peers and cached
   * curators, so a resolvable but unconnected curator would otherwise wait out
   * an earlier negative backoff (up to ten minutes) before its first attempt.
   */
  scheduleVmRecoveryForResolvedCurators(
    this: DKGAgent,
    contextGraphIds: readonly string[],
  ): void {
    for (const contextGraphId of contextGraphIds) {
      if (!this.subscribedContextGraphs.has(contextGraphId)) continue;
      this.clearVmReconcileRotationStateForContextGraph(contextGraphId);
      this.clearVmReconcileActiveFetchCooldown(contextGraphId);
      this.vmReconcileCuratorPeersByCg.delete(contextGraphId);
      this.vmReconcileCuratorPageCursorByCg.delete(contextGraphId);
      this.vmReconcileScheduling?.releaseLiveHold(contextGraphId);
      this.vmReconcileScheduling?.triggerLive(contextGraphId);
    }
  }
}
