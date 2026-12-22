import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { PromoteJob, PromoteRecoverySummary } from './async-promote-queue-types.js';

import { readWorkerSnapshot } from './promote-worker-snapshot.js';
import { countLeaseRecovery } from './async-promote-recovery-policy.js';

export interface RecoveryWork {
  observe(job: PromoteJob): void;
  recover(job: PromoteJob, now: number): Promise<keyof PromoteRecoverySummary | 'pending'>;
}

// Different wrappers can share the graph mutex and the underlying FIFO store.
// Only the last observer can skip recovery. Eviction costs one narrow read and
// retains neither the queue nor the store for an inactive graph.
const lastObserver = new Map<string, symbol>();
const workers = new WeakMap<TripleStore, Map<string, PromoteLeaseSchedule>>();

// Accessed under the same graph lock as claims. A failed scan or uncertain
// write must leave the next worker on the running-only recovery path.
export class PromoteLeaseSchedule {
  static for(store: TripleStore, graph: string): PromoteLeaseSchedule {
    let graphs = workers.get(store);
    if (!graphs) { graphs = new Map(); workers.set(store, graphs); }
    let schedule = graphs.get(graph);
    if (!schedule) { schedule = new PromoteLeaseSchedule(store, graph); graphs.set(graph, schedule); }
    return schedule;
  }

  readonly #identity = Symbol();
  #next = 0;

  private constructor(private readonly store: TripleStore, private readonly graph: string) {}

  due(now: number): boolean { return lastObserver.get(this.graph) !== this.#identity || now >= this.#next; }
  invalidate(): void { lastObserver.delete(this.graph); this.#next = 0; }

  include(job: PromoteJob): void {
    if (lastObserver.get(this.graph) !== this.#identity) this.invalidate();
    if (job.state === 'running') this.#next = Math.min(this.#next, job.lease?.expiresAt ?? 0);
  }

  async claimSnapshot(now: number, work: RecoveryWork) {
    if (this.due(now)) await this.recoverRunning(now, work);
    return (await this.#scan('active', now, work)).snapshot;
  }

  async recoverRunning(now: number, work: RecoveryWork): Promise<PromoteRecoverySummary> {
    return (await this.#scan('running', now, work)).summary;
  }

  async #scan(scope: 'active' | 'running', now: number, work: RecoveryWork) {
    this.invalidate();
    const read = async () => {
      const snapshot = await readWorkerSnapshot(this.store, this.graph, scope);
      for (const job of snapshot.jobs) work.observe(job);
      return snapshot;
    };
    const before = await read();
    const { next, changed, summary } = await this.#reconcile(now, before.recoverable, work);
    const snapshot = changed && scope === 'active' ? await read() : before;
    this.#next = next;
    if (lastObserver.size >= 512) lastObserver.delete(lastObserver.keys().next().value!);
    lastObserver.set(this.graph, this.#identity);
    return { snapshot, summary };
  }

  async #reconcile(now: number, running: PromoteJob[], work: RecoveryWork) {
    const summary: PromoteRecoverySummary = { reclaimed: 0, abandoned: 0 };

    let next = Infinity;
    let changed = false;
    for (const job of running) {
      const expiresAt = job.lease?.expiresAt ?? 0;
      if (expiresAt > now) { next = Math.min(next, expiresAt); continue; }
      const result = await work.recover(job, now);
      if (result === 'pending') { next = 0; continue; }
      countLeaseRecovery(summary, result);
      changed = true;
    }
    return { next, summary, changed };
  }
}
