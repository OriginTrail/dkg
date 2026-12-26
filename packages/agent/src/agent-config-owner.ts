// SPDX-License-Identifier: Apache-2.0
import type { ResolvedDKGAgentConfig } from './dkg-agent-types.js';
import type { SyncScope, SyncScopeFollower } from './sync/durable-recovery-progress.js';

/** Owns the agent's copy of its config. What the node syncs is kept here and changes only here. */
export class AgentConfigOwner {
  private readonly own: Omit<ResolvedDKGAgentConfig, 'syncContextGraphs'> & { syncContextGraphs?: readonly string[] };
  /** The graphs that the node syncs. The config's list is a copy of them, for whoever reads the config. */
  private scope: Set<string>;
  private readonly followers: SyncScopeFollower[] = [];

  /** The same graphs, for whoever asks for single ones and has to hear of every change. */
  readonly syncScope: SyncScope = {
    has: (contextGraphId) => this.scope.has(contextGraphId),
    follow: (follower) => { this.followers.push(follower); },
  };

  constructor(config: ResolvedDKGAgentConfig) {
    this.scope = new Set(config.syncContextGraphs);
    this.own = { ...config, syncContextGraphs: [...this.scope] };
  }

  /** The current config, as everyone else sees it: they only read what the node syncs. */
  get view(): ResolvedDKGAgentConfig { return this.own; }

  /** The node syncs this graph from now on. `false` when it already did. */
  addSyncContextGraph(contextGraphId: string): boolean {
    if (this.scope.has(contextGraphId)) return false;
    this.scope.add(contextGraphId);
    this.syncScopeChanged([contextGraphId], []);
    return true;
  }

  /** The node syncs this graph no longer. `false` when it did not. */
  removeSyncContextGraph(contextGraphId: string): boolean {
    if (!this.scope.delete(contextGraphId)) return false;
    this.syncScopeChanged([], [contextGraphId]);
    return true;
  }

  /** The node syncs these graphs and no others from now on. Takes its own copy of the ids. */
  replaceSyncContextGraphs(contextGraphIds: Iterable<string>): void {
    const before = this.scope;
    this.scope = new Set(contextGraphIds);
    this.syncScopeChanged(
      [...this.scope].filter((contextGraphId) => !before.has(contextGraphId)),
      [...before].filter((contextGraphId) => !this.scope.has(contextGraphId)),
    );
  }

  private syncScopeChanged(joined: readonly string[], left: readonly string[]): void {
    this.own.syncContextGraphs = [...this.scope];
    for (const follower of this.followers) {
      // First those that joined: one that left may take the place of the oldest that a follower remembers from outside.
      for (const contextGraphId of joined) follower.joined(contextGraphId);
      for (const contextGraphId of left) follower.left(contextGraphId);
    }
  }
}
