// SPDX-License-Identifier: Apache-2.0

/** Focused VM-reconcile candidate selection and sweep orchestration mixin. */

import { vmTimerAdmission, vmRotation, type VmSweepTarget } from './internal/vm-reconcile-targets.js';
import { isProcessLocalSubscription } from './context-graph-subscription-policy.js';
import { DKGAgentBase } from './dkg-agent-base.js';
import type { DKGAgent } from './dkg-agent.js';
import { SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';

const VM_RECONCILE_SYSTEM_CONTEXT_GRAPH_IDS = new Set<string>(
  Object.values(SYSTEM_CONTEXT_GRAPHS),
);

export class VmReconcileSchedulingMethods extends DKGAgentBase {
  protected classifyVmReconcileTarget(this: DKGAgent, id: string, catalog: boolean): VmSweepTarget | undefined {
    const sub = this.subscribedContextGraphs.get(id);
    if (!sub?.subscribed && !sub?.coreHosted && !catalog) return;
    if (VM_RECONCILE_SYSTEM_CONTEXT_GRAPH_IDS.has(id) || this.contextGraphRegistrationsInFlight?.has(id)) return;
    const binding = sub && this.contextGraphBindingState.currentBindingFor(id, sub);
    // Unbound local creations and accepted off-chain authorities have no VM inventory.
    if (!binding && this.localContextGraphProvenance.hasLocalCreate(id)) return;
    if (binding?.bindingKind !== 'authoritative' && this.hasAcceptedRfc64UnregisteredAuthorityV1(id)) return;
    const bound = catalog || !!binding;
    if (!bound && !sub?.subscribed) return;
    const liveOnly = !catalog && isProcessLocalSubscription(sub)
      && !Object.hasOwn(this.config.rfc64CatalogExecutionPlan.selectedAuthority, id);
    if (!liveOnly) return { id, mode: 'periodic', kind: bound ? 'bound' : 'unbound' };
    if (binding?.bindingKind === 'authoritative') return { id, mode: 'live', kind: 'authoritative', onChainId: binding.onChainId };
    return binding ? { id, mode: 'live', kind: 'reverse', onChainId: binding.onChainId } : { id, mode: 'live', kind: 'unbound' };
  }

  isLiveOnlyVmTarget(this: DKGAgent, id: string): boolean {
    // Catalog-only selections never represent a process-local subscription.
    return this.classifyVmReconcileTarget(id, false)?.mode === 'live';
  }

  protected selectVmReconcileTargets(this: DKGAgent) {
    const selected: VmSweepTarget[] = [];
    // The catalog selector omits active subscriptions and appends catalog-only
    // intent in deterministic order. Evaluate the shared admission rules once.
    const catalog = new Set(this.rfc64SelectedVmReconcileTargetIds());
    const ids = new Set([...this.subscribedContextGraphs.keys()].filter(id => !catalog.has(id)));
    for (const id of catalog) ids.add(id);
    for (const localCgId of ids) {
      const target = this.classifyVmReconcileTarget(localCgId, catalog.has(localCgId));
      if (target) selected.push(target);
    }
    return selected;
  }

  /** Whether a graph is selected for VM reconciliation, including unbound subscriptions.
   * This query performs no admission, chain reads, or lifecycle transition.
   */
  isVmReconcileTargetSelected(this: DKGAgent, contextGraphId: string): boolean {
    return this.classifyVmReconcileTarget(contextGraphId, this.isRfc64SelectedVmReconcileTargetAllowed(contextGraphId)) !== undefined;
  }

  protected prepareVmReconcileSweep(this: DKGAgent) {
    if (this.started && !this.vmReconcileRuntimeReady) return;
    const lifecycleGeneration = this.workLifetime.generation;
    const lifecycleSignal = this.workLifetime?.signal;
    const isLifecycleCurrent = () => !this.vmReconcileRotationClosed
      && !lifecycleSignal?.aborted
      && this.workLifetime.generation === lifecycleGeneration;
    const scheduling = this.vmReconcileScheduling;
    if (!isLifecycleCurrent() || !this.vmReconcileEnabled() || !scheduling) return;
    return { scheduling, isLifecycleCurrent, lifecycleSignal, selected: this.selectVmReconcileTargets() };
  }

  /** Timer-only admission turn; physical workers never serialize later ticks. */
  protected scheduleVmReconcileSweep(this: DKGAgent): void {
    const sweep = this.prepareVmReconcileSweep();
    if (!sweep) return;
    const due = new Set(this.vmRefreshQueue.dueContextGraphIds());
    for (const id of this.vmRegistrationHints?.resume(this.subscribedContextGraphs, this.contextGraphBindingState, key => this.isLiveOnlyVmTarget(key)) ?? []) due.add(id);
    sweep.scheduling.timerTick(vmTimerAdmission({ selected: sweep.selected, registrations: this.vmRegistrationHints,
      isLifecycleCurrent: sweep.isLifecycleCurrent }), due, id => this.vmRefreshWorkers.has(id));
  }

  /** Complete one finite selected rotation and its bounded discovery allowance. */
  async runVmReconcileSweep(this: DKGAgent): Promise<void> {
    const sweep = this.prepareVmReconcileSweep();
    if (!sweep) return;
    const { bound, unbound } = vmRotation(sweep.selected);
    await sweep.scheduling.completeSweep(
      bound,
      unbound,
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
