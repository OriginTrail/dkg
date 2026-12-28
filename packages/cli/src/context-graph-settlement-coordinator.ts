// SPDX-License-Identifier: Apache-2.0
import type { PrivateEmptyVmRepeatOutcome } from './context-graph-empty-vm-repeat.js';

interface RunningSettlement {
  readonly callerAgentAddress: string;
  readonly settlement: Promise<PrivateEmptyVmRepeatOutcome>;
}
type Join<T> = { readonly joined: true; readonly value: T } | { readonly joined: false };

/** Owns registration and cleanup; callers decide whether a running proof can answer their request. */
export class ContextGraphSettlementCoordinator {
  readonly #running = new Map<string, RunningSettlement>();
  /** When each graph's last attempt ended, whoever made it. */
  readonly #endedAt = new Map<string, number>();
  /** Whether an attempt for the graph runs now. */
  running(contextGraphId: string): boolean { return this.#running.has(contextGraphId); }
  /** Whether no attempt for the graph runs, and none ended within the last `ms`. */
  quietFor(contextGraphId: string, ms: number): boolean {
    return !this.running(contextGraphId) && Date.now() - (this.#endedAt.get(contextGraphId) ?? -Infinity) >= ms;
  }
  async run<T>(input: {
    contextGraphId: string;
    callerAgentAddress: string;
    attempt: () => Promise<T>;
    project: (value: T) => PrivateEmptyVmRepeatOutcome;
    failed?: () => PrivateEmptyVmRepeatOutcome;
    join: (running: RunningSettlement) => Promise<Join<T>>;
  }): Promise<T> {
    for (let current = this.#running.get(input.contextGraphId); current; current = this.#running.get(input.contextGraphId)) {
      const result = await input.join(current);
      if (result.joined) return result.value;
    }
    // Publish ownership before user work runs, including synchronous throws and reentrant callers.
    const attempt = Promise.resolve().then(input.attempt);
    const settlement = attempt.then(input.project, input.failed);
    // Catch-up callers consume the attempt directly; its projected rejection still needs a handler.
    void settlement.catch(() => undefined);
    const entry = { callerAgentAddress: input.callerAgentAddress, settlement };
    this.#running.set(input.contextGraphId, entry);
    try { return await attempt; }
    finally {
      this.#endedAt.set(input.contextGraphId, Date.now());
      if (this.#running.get(input.contextGraphId) === entry) this.#running.delete(input.contextGraphId);
    }
  }
}
const owners = new WeakMap<object, ContextGraphSettlementCoordinator>();
export function settlementsFor(agent: object): ContextGraphSettlementCoordinator {
  let owner = owners.get(agent);
  if (!owner) { owner = new ContextGraphSettlementCoordinator(); owners.set(agent, owner); }
  return owner;
}
