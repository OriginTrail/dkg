// SPDX-License-Identifier: Apache-2.0
import type { ResolvedDKGAgentConfig } from './dkg-agent-types.js';

/** What one change of the sync scope did: the graphs that the node syncs only since, and those that it syncs no longer. */
export interface SyncScopeChange {
  readonly joined: readonly string[];
  readonly left: readonly string[];
}

/** The graphs that the node syncs, for whoever asks for single ones and has to hear of every change. */
export interface SyncScope {
  has(contextGraphId: string): boolean;
  /** Tells `follower` of each change from now on, once `has` answers accordingly. */
  follow(follower: (change: SyncScopeChange) => void): void;
}

/** Owns the agent's copy of its config. What the node syncs is kept here and changes only here. */
export class AgentConfigOwner {
  private readonly own: Omit<ResolvedDKGAgentConfig, 'syncContextGraphs'> & { syncContextGraphs?: readonly string[] };
  /** The graphs that the node syncs. The config's list is a copy of them, for whoever reads the config. */
  private scope: Set<string>;
  private readonly followers: Array<(change: SyncScopeChange) => void> = [];

  /** The same graphs, without a way to change them. */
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
    this.syncScopeChanged({ joined: [contextGraphId], left: [] });
    return true;
  }

  /** The node syncs this graph no longer. `false` when it did not. */
  removeSyncContextGraph(contextGraphId: string): boolean {
    if (!this.scope.delete(contextGraphId)) return false;
    this.syncScopeChanged({ joined: [], left: [contextGraphId] });
    return true;
  }

  /** The node syncs these graphs and no others from now on. Takes its own copy of the ids. */
  replaceSyncContextGraphs(contextGraphIds: Iterable<string>): void {
    const before = this.scope;
    this.scope = new Set(contextGraphIds);
    this.syncScopeChanged({
      joined: [...this.scope].filter((contextGraphId) => !before.has(contextGraphId)),
      left: [...before].filter((contextGraphId) => !this.scope.has(contextGraphId)),
    });
  }

  private syncScopeChanged(change: SyncScopeChange): void {
    this.own.syncContextGraphs = [...this.scope];
    // The same graphs in another order are no change of the scope.
    if (change.joined.length === 0 && change.left.length === 0) return;
    for (const follower of this.followers) follower(change);
  }
}
