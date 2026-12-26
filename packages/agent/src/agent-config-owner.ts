// SPDX-License-Identifier: Apache-2.0
import type { ResolvedDKGAgentConfig } from './dkg-agent-types.js';
import type { DurableRecoveryProgress } from './sync/durable-recovery-progress.js';

/** Owns the agent's copy of its config. What the node syncs is kept in it and changes only here, together with what durable recovery knows. */
export class AgentConfigOwner {
  private readonly own: Omit<ResolvedDKGAgentConfig, 'syncContextGraphs'> & { syncContextGraphs?: readonly string[] };

  constructor(config: ResolvedDKGAgentConfig, private readonly recovery: Pick<DurableRecoveryProgress, 'syncScopeChanged'>) {
    this.own = { ...config };
    this.replaceSyncContextGraphs(config.syncContextGraphs ?? []);
  }

  /** The current config, as everyone else sees it: they only read what the node syncs. */
  get view(): ResolvedDKGAgentConfig { return this.own; }

  /** Takes its own copy of the ids. */
  replaceSyncContextGraphs(contextGraphIds: Iterable<string>): void {
    const scope: ReadonlySet<string> = new Set(contextGraphIds);
    this.own.syncContextGraphs = [...scope];
    this.recovery.syncScopeChanged(scope);
  }
}
