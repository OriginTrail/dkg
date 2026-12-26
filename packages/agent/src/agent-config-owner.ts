// SPDX-License-Identifier: Apache-2.0
import type { ResolvedDKGAgentConfig } from './dkg-agent-types.js';
import type { DurableRecoveryProgress } from './sync/durable-recovery-progress.js';

/** Owns the agent's copy of its config. What the node syncs is kept in it and changes only here, each time together with what durable recovery knows. */
export class AgentConfigOwner {
  private readonly own: Omit<ResolvedDKGAgentConfig, 'syncContextGraphs'> & { syncContextGraphs?: readonly string[] };

  constructor(config: ResolvedDKGAgentConfig, private readonly recovery: Pick<DurableRecoveryProgress, 'syncScopeChanged'>) {
    this.own = { ...config };
    this.replaceSyncContextGraphs(config.syncContextGraphs ?? []);
  }

  /** The current config, as everyone else sees it: they only read what the node syncs. */
  get view(): ResolvedDKGAgentConfig { return this.own; }

  /** The node syncs this graph from now on. `false` when it already did. */
  addSyncContextGraph(contextGraphId: string): boolean {
    const scope = new Set(this.own.syncContextGraphs);
    if (scope.has(contextGraphId)) return false;
    this.commitSyncScope(scope.add(contextGraphId));
    return true;
  }

  /** The node syncs this graph no longer. `false` when it did not. */
  removeSyncContextGraph(contextGraphId: string): boolean {
    const scope = new Set(this.own.syncContextGraphs);
    if (!scope.delete(contextGraphId)) return false;
    this.commitSyncScope(scope);
    return true;
  }

  /** The node syncs these graphs and no others from now on. Takes its own copy of the ids. */
  replaceSyncContextGraphs(contextGraphIds: Iterable<string>): void {
    this.commitSyncScope(new Set(contextGraphIds));
  }

  private commitSyncScope(scope: ReadonlySet<string>): void {
    this.own.syncContextGraphs = [...scope];
    this.recovery.syncScopeChanged(scope);
  }
}
