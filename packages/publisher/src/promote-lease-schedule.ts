import { asGraphWriteRevisionSource, type TripleStore } from '@origintrail-official/dkg-storage';
import type { PromoteJob } from './async-promote-queue-types.js';

// A queue's hint belongs to its store and graph. Alternate wrappers rely on
// all-writer generation changes. Local coverage may skip scans only during the bounded idle window.
type Hint = { revision: number; next: number };
const storeHints = new WeakMap<TripleStore, Map<string, Hint>>();

export class PromoteLeaseSchedule {
  private readonly hints: Map<string, Hint>;
  private readonly revisions;
  private idleUntil = 0;
  private observedExpiry = 0;

  constructor(store: TripleStore, private readonly graph: string) {
    this.hints = storeHints.get(store) ?? new Map<string, Hint>();
    storeHints.set(store, this.hints);
    this.revisions = asGraphWriteRevisionSource(store);
  }

  private revision(): number | undefined {
    if (this.revisions?.writeRevisionCoverage !== 'all-writers') return;
    const revision = this.revisions.getWriteRevision(this.graph);
    return revision.stable ? revision.generation : undefined;
  }

  wake(): void {
    this.idleUntil = 0;
    this.observedExpiry = 0;
  }

  noteIdle(now: number, jobs: PromoteJob[]): void {
    this.idleUntil = jobs.reduce((deadline, { attempt: { nextRetryAt } }) =>
      nextRetryAt !== undefined && nextRetryAt > now ? Math.min(deadline, nextRetryAt) : deadline, now + 1_000);
  }

  #needsRecovery(now: number, idle: boolean) {
    if (this.revisions?.writeRevisionCoverage !== 'all-writers') return !idle || now >= this.observedExpiry;
    const hint = this.hints.get(this.graph);
    return !hint || now >= hint.next || hint.revision !== this.revision();
  }

  plan(now: number, scheduled: boolean) {
    const idle = scheduled && now < this.idleUntil && now < this.observedExpiry;
    return { idle, checkRunning: this.#needsRecovery(now, idle) };
  }

  /** Only an unchanged, stable all-writers snapshot can skip the next recovery read. */
  beginRead() {
    this.hints.delete(this.graph);
    const revision = this.revision();
    return (next: number, changed: boolean) => {
      this.observedExpiry = next;
      if (revision !== undefined && !changed && this.revision() === revision) {
        if (this.hints.size >= 512) this.hints.delete(this.hints.keys().next().value!);
        this.hints.set(this.graph, { revision, next });
      }
    };
  }
}
