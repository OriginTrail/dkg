// SPDX-License-Identifier: Apache-2.0
/** Successful cleanup replays of an unchanged boundary need no new lease for a minute. */
export class Rfc64AppliedHeadReplayBudgetV1 {
  readonly #completed = new Map<string, { revision: string; until: number }>();
  constructor(private readonly now: () => number = () => Date.now()) {}
  suppressed(head: string, revision: string): boolean {
    const last = this.#completed.get(head);
    return last?.revision === revision && this.now() < last.until;
  }
  complete(head: string, revision: string): void {
    this.#completed.delete(head);
    if (this.#completed.size >= 1_024) this.#completed.delete(this.#completed.keys().next().value!);
    this.#completed.set(head, { revision, until: this.now() + 60_000 });
  }
}
