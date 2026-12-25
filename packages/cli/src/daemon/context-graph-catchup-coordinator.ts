/** A repeat owns its timer and running admission; the coordinator owns its lifetime. */
export interface CatchupReadinessSequence {
  /** The subscribe call's admission read the graph as a public one. */
  readonly admittedPublic?: boolean;
  cancel(): void;
  expedite(): void;
}

/** One daemon lifetime owns every background catch-up trigger, independent of minted jobs. */
export class ContextGraphCatchupCoordinator {
  readonly #sequences = new Map<string, CatchupReadinessSequence>();
  readonly #stops: Array<() => void> = [];
  #disposed = false;

  retainTrigger(stop: () => void): void {
    if (this.#disposed) stop();
    else this.#stops.push(stop);
  }

  install(contextGraphId: string, sequence: CatchupReadinessSequence): boolean {
    if (this.#disposed) { sequence.cancel(); return false; }
    this.#sequences.get(contextGraphId)?.cancel();
    this.#sequences.set(contextGraphId, sequence);
    return true;
  }

  forget(contextGraphId: string, sequence: CatchupReadinessSequence): void {
    if (this.#sequences.get(contextGraphId) === sequence) this.#sequences.delete(contextGraphId);
  }

  catchingUp(contextGraphId: string): boolean { return this.#sequences.has(contextGraphId); }
  admittedPublic(contextGraphId: string): boolean { return this.#sequences.get(contextGraphId)?.admittedPublic === true; }
  hurry(contextGraphId: string): void { this.#sequences.get(contextGraphId)?.expedite(); }

  cancelReadinessRepeats(): void {
    for (const sequence of this.#sequences.values()) sequence.cancel();
    this.#sequences.clear();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    const failures: unknown[] = [];
    for (const stop of this.#stops.splice(0).reverse()) {
      try { stop(); } catch (error) { failures.push(error); }
    }
    this.cancelReadinessRepeats();
    if (failures.length > 0) throw new AggregateError(failures, 'Background catch-up teardown failed');
  }
}
