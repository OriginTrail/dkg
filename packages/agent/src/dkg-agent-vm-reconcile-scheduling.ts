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
    for (const [localCgId, sub] of this.subscribedContextGraphs) {
      if (!sub.subscribed && !sub.coreHosted) continue;
      // AGENTS and ONTOLOGY are off-chain bootstrap/control graphs. Their
      // durable subscription rows intentionally have no numeric V10 binding;
      // treating them as unbound VM targets launches a full historical
      // name-hash scan on every sweep even though they can never reconcile
      // against ContextGraphStorage.
      if (VM_RECONCILE_SYSTEM_CONTEXT_GRAPH_IDS.has(localCgId)) continue;
      const binding = this.contextGraphBindingState.currentBindingFor(
        localCgId,
        sub,
      );
      const hasBindingCandidate = binding !== undefined;
      // A graph created on this node remains SWM-only until registration (or
      // authoritative registration recovery) installs its numeric binding.
      // The unbound VM lane exists for pre-subscribed remote PUBLIC graphs;
      // admitting local-origin graphs here races create -> register and turns
      // an explicitly off-chain graph into a historical reverse-name scan.
      if (
        this.localContextGraphProvenance.hasLocalCreate(localCgId)
        && !hasBindingCandidate
      ) continue;
      // Registration owns the binding transition. Avoid queueing a competing
      // cold resolver while its preparatory transaction may be awaiting a
      // delayed receipt; the registration completion path or next sweep will
      // make the newly authoritative target visible.
      if (this.contextGraphRegistrationsInFlight?.has(localCgId)) continue;
      // An accepted owner-signed unregistered authority is terminal evidence
      // that this subscription has no finalized VM inventory. Do not turn the
      // periodic safety net into a fresh historical name-hash crawl each tick.
      if (
        binding?.bindingKind !== 'authoritative'
        && this.hasAcceptedRfc64UnregisteredAuthorityV1(localCgId)
      ) {
        continue;
      }
      // A runtime open extends syncContextGraphs but cannot change operator selection.
      if (purpose === 'sweep' && isProcessLocalSubscription(sub)
        && !Object.hasOwn(this.config.rfc64CatalogExecutionPlan.selectedAuthority, localCgId)) {
        liveOnly.push(localCgId);
        continue;
      }
      if (hasBindingCandidate) bound.add(localCgId);
      else if (sub.subscribed) unbound.push(localCgId);
    }
    for (const localCgId of this.rfc64SelectedVmReconcileTargetIds()) {
      if (VM_RECONCILE_SYSTEM_CONTEXT_GRAPH_IDS.has(localCgId)) continue;
      const sub = this.subscribedContextGraphs.get(localCgId);
      const binding = sub === undefined
        ? undefined
        : this.contextGraphBindingState.currentBindingFor(localCgId, sub);
      if (
        binding?.bindingKind !== 'authoritative'
        && this.hasAcceptedRfc64UnregisteredAuthorityV1(localCgId)
      ) continue;
      if (
        this.localContextGraphProvenance.hasLocalCreate(localCgId)
        && (sub === undefined
          || !this.contextGraphBindingState.hasBindingCandidate(localCgId, sub))
      ) continue;
      if (this.contextGraphRegistrationsInFlight?.has(localCgId)) continue;
      bound.add(localCgId);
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

  protected prepareVmReconcileSweep(this: DKGAgent) {
    if (this.started && !this.vmReconcileRuntimeReady) return;
    const lifecycleGeneration = this.workLifetime.generation;
    const lifecycleSignal = this.workLifetime?.signal;
    const isLifecycleCurrent = () => !this.vmReconcileRotationClosed
      && !lifecycleSignal?.aborted
      && this.workLifetime.generation === lifecycleGeneration;
    const scheduling = this.vmReconcileScheduling;
    if (!isLifecycleCurrent() || !this.vmReconcileEnabled() || !scheduling) return;
    const { liveOnly, bound, unbound } = this.selectVmReconcileTargets('sweep');
    if (liveOnly.length > 0) {
      const due = new Set(this.vmRefreshQueue.dueContextGraphIds());
      for (const id of liveOnly) scheduling.revisitLiveOnly(id, due.has(id) && !this.vmRefreshWorkers.has(id));
    }
    return { scheduling, isLifecycleCurrent, lifecycleSignal, bound, unbound };
  }

  /** Timer-only admission turn; physical workers never serialize later ticks. */
  protected scheduleVmReconcileSweep(this: DKGAgent): void {
    const sweep = this.prepareVmReconcileSweep();
    if (!sweep) return;
    sweep.scheduling.scheduleSweep(sweep.bound, sweep.unbound, sweep.isLifecycleCurrent);
  }

  /** Complete one finite selected rotation and its bounded discovery allowance. */
  async runVmReconcileSweep(this: DKGAgent): Promise<void> {
    const sweep = this.prepareVmReconcileSweep();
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
