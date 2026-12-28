// SPDX-License-Identifier: Apache-2.0

/** Focused VM-reconcile candidate selection and sweep orchestration mixin. */

import { DKGAgentBase } from './dkg-agent-base.js';
import type { DKGAgent } from './dkg-agent.js';
import { settleUnconfirmedPublishes } from './late-publish-record.js';
import { repairSampledCatalog } from './sampled-catalog-repair.js';
import { vmReconcileAwaitedGraphsFor } from './internal/vm-reconcile-awaited-graphs.js';
import { vmReconcilePausesFor } from './internal/vm-reconcile-pauses.js';
import { SYSTEM_CONTEXT_GRAPHS, createOperationContext } from '@origintrail-official/dkg-core';

const VM_RECONCILE_SYSTEM_CONTEXT_GRAPH_IDS = new Set<string>(
  Object.values(SYSTEM_CONTEXT_GRAPHS),
);

export class VmReconcileSchedulingMethods extends DKGAgentBase {
  protected selectVmReconcileTargets(this: DKGAgent) {
    const bound = new Set<string>();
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
      bound: [...bound],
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
    return { scheduling, isLifecycleCurrent, lifecycleSignal, ...this.selectVmReconcileTargets() };
  }

  /** Timer-only admission turn; physical workers never serialize later ticks. */
  protected scheduleVmReconcileSweep(this: DKGAgent): void {
    const sweep = this.prepareVmReconcileSweep();
    if (!sweep) return;
    sweep.scheduling.scheduleSweep(sweep.bound, sweep.unbound, sweep.isLifecycleCurrent);
    // #2976 — a publish of this node whose transaction outlived its wait.
    void this.workLifetime.track(settleUnconfirmedPublishes(this, sweep.lifecycleSignal));
    // #4505 — a private graph's catalog that this Core's last proof lacked.
    void this.workLifetime.track(repairSampledCatalog(this, sweep.lifecycleSignal));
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
   * The same at the subscribe itself. The catch-up can take half a minute, as it
   * reads the chain too, and most of it doesn't matter to the assets. A pass goes
   * on when the catch-up confirms the graph's row, so it need not wait for that.
   */
  requestVmReconcilePassAtSubscribe(this: DKGAgent, contextGraphId: string): boolean {
    vmReconcileAwaitedGraphsFor(this).subscribed(contextGraphId, this.reconcileCursors?.has(contextGraphId) === false);
    return this.requestVmReconcilePass(contextGraphId, (scheduling) => scheduling.triggerLive(contextGraphId));
  }

  /**
   * Ask once for a pass of a graph the user has just subscribed this node to.
   * The assets already published in it set off no chain event any more, so
   * without this they arrive only when the periodic sweep reaches the graph.
   * Call it after the subscription's catch-up: a pass that began before it can
   * have found the graph not ready, or been stopped by what the catch-up stored.
   * Not for subscriptions restored at a node's start (see
   * VM_RECONCILE_STARTUP_MAX_DELAY_MS).
   *
   * Only for a graph with a known on-chain id that the sweep would take too;
   * looking a name up on chain stays with the sweep. The pass goes through the
   * bounded queue and makes the same checks as any other. Never throws. False
   * when no pass was queued: the graph then waits for the sweep.
   *
   * Until its assets are here, for two minutes from this call at most, the graph's
   * passes may read the chain with requests nothing else needs (see the awaited graphs).
   */
  requestVmReconcilePassAfterSubscribe(this: DKGAgent, contextGraphId: string): boolean {
    const awaited = vmReconcileAwaitedGraphsFor(this);
    // The pass at the subscribe can have asked before a peer was ready. That must not hold this one back for a minute.
    // Once per graph, and each peer's own pause stays: one that said it is busy is still left alone.
    if (awaited.firstCatchupOver(contextGraphId)) {
      this.vmReconcileRotationPolicy.forgetGraph(contextGraphId);
      this.clearVmReconcileActiveFetchCooldown(contextGraphId);
      this.vmReconcileScheduling?.releaseLiveHold(contextGraphId);
    }
    awaited.subscribed(contextGraphId);
    return this.requestVmReconcilePass(contextGraphId, (scheduling) => scheduling.triggerLive(contextGraphId));
  }

  /**
   * #4550 — a new asset of the graph is due. That is no news of the graph: the
   * pass may take the asset count that the node knows, and fetches nothing older.
   * Never throws, as a timer asks. When no pass is queued, the asset waits for the
   * next chain event of its graph or for the sweep.
   */
  requestVmReconcilePassForNewAsset(this: DKGAgent, contextGraphId: string): boolean {
    return this.requestVmReconcilePass(contextGraphId, (scheduling) => scheduling.continueLive(contextGraphId, 'new-asset'));
  }

  /** Only for a graph with a known on-chain id that the sweep would take too. */
  protected requestVmReconcilePass(
    this: DKGAgent,
    contextGraphId: string,
    ask: (scheduling: NonNullable<DKGAgent['vmReconcileScheduling']>) => boolean,
  ): boolean {
    try {
      const sweep = this.prepareVmReconcileSweep();
      return sweep !== undefined && sweep.bound.includes(contextGraphId) && ask(sweep.scheduling);
    } catch (err) {
      this.log.warn(
        createOperationContext('system'),
        `VM reconcile for "${contextGraphId}" waits for the periodic sweep: `
          + `${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * #2858 — ask for a pass of the graphs with a due refresh target, at most as
   * many as there are free refresh workers; the passes start the workers. Asked
   * when a retry or a delayed target falls due; when a worker ends, for a graph
   * past its per-run bound or one that found every worker taken; and when the
   * pass of a graph with a due target fails, as it may have started no worker.
   * Never throws: the queue asks from a timer. A graph whose pass is not granted
   * (its last one failed, or the queue is full) is left to the sweep, and the
   * next due graph is asked for instead. A graph whose passes a snapshot has
   * paused takes no turn either: its pass runs once the snapshot ends.
   */
  triggerDueVmRefreshPasses(this: DKGAgent): void {
    if (this.vmReconcileRotationClosed) return;
    try {
      let free = DKGAgentBase.VM_REFRESH_MAX_WORKERS - this.vmRefreshWorkers.size;
      const due = free > 0 ? this.vmRefreshQueue.dueContextGraphIds() : [];
      if (due.length === 0) return;
      const { bound, unbound } = this.selectVmReconcileTargets();
      const selected = new Set([...bound, ...unbound]);
      for (const localCgId of due) {
        if (free <= 0) break;
        if (this.vmRefreshWorkers.has(localCgId)) continue;
        if (!selected.has(localCgId)) {
          // The graph left VM reconciliation; no pass will work its targets.
          this.vmRefreshQueue.clearContextGraph(localCgId);
          continue;
        }
        if (this.vmReconcileScheduling?.triggerLive(localCgId)
          && !vmReconcilePausesFor(this).isPaused(localCgId)) free -= 1;
      }
    } catch (err) {
      this.log.warn(
        createOperationContext('system'),
        'VM refresh: due targets wait for the periodic sweep: '
          + `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * The walk settles an asset that has a confirmed copy, and does not come back to it. `roots` are what the chain has
   * named for the asset: read while it was open, or by the event of an update, which can go by before the copy is
   * confirmed. When the copy has another one, it goes to the refresh that the event would start, at once: the walk has
   * just looked at the copy, so a staged version gets no further time to be promoted. Without roots nothing is read.
   *
   * The refresh reads the chain's latest version itself, so an older root costs that read and never replaces a
   * newer copy. Whatever fails here is left to the event.
   */
  async refreshVmCopyBehindChain(
    this: DKGAgent,
    localCgId: string,
    onChainCgId: bigint,
    asset: { readonly ual: string; readonly kaId: bigint; readonly roots: readonly string[] },
    isTargetCurrent: () => boolean = () => this.isVmReconcileTargetSelected(localCgId),
  ): Promise<void> {
    const { ual, kaId, roots } = asset;
    if (roots.length === 0) return;
    const ctx = createOperationContext('system');
    try {
      const local = await this.readVmRefreshLocalState(localCgId, ual);
      const merkleRoot = local.kind === 'confirmed' ? roots.find(root => root !== local.merkleRoot) : undefined;
      if (merkleRoot === undefined || !isTargetCurrent()) return;
      const offered = this.vmRefreshQueue.offerLearned({ localCgId, ual, kaId, merkleRoot });
      this.log.info(ctx, `VM refresh: ${ual} in "${localCgId}" does not hold the chain's latest root; `
        + { recorded: 'refresh queued', held: 'its refresh is queued already', full: 'it waits for the event of its update' }[offered]);
      this.startVmRefreshWorker(localCgId, onChainCgId.toString(), isTargetCurrent, this.workLifetime?.signal);
    } catch (err) {
      this.log.info(ctx, `VM refresh: ${ual} in "${localCgId}" waits for the event of its update: `
        + `${err instanceof Error ? err.message : String(err)}`);
    }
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
