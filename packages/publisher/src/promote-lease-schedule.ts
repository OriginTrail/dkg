import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { PromoteJob } from './async-promote-queue-types.js';

const workers = new WeakMap<TripleStore, Map<string, PromoteLeaseSchedule>>();

// Accessed under the same graph lock as claims. A failed scan or uncertain
// write must leave the next worker on the running-only recovery path.
export class PromoteLeaseSchedule {
  static for(store: TripleStore, graph: string): PromoteLeaseSchedule {
    let graphs = workers.get(store);
    if (!graphs) { graphs = new Map(); workers.set(store, graphs); }
    let schedule = graphs.get(graph);
    if (!schedule) { schedule = new PromoteLeaseSchedule(); graphs.set(graph, schedule); }
    return schedule;
  }

  #next = 0;
  due(now: number): boolean { return now >= this.#next; }
  invalidate(): void { this.#next = 0; }
  include(job: PromoteJob): void {
    if (job.state === 'running') this.#next = Math.min(this.#next, job.lease?.expiresAt ?? 0);
  }
  async scan<T>(work: () => Promise<{ next: number; result: T }>): Promise<T> {
    this.invalidate();
    const { next, result } = await work();
    this.#next = next;
    return result;
  }
}
