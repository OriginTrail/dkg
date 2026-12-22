// SPDX-License-Identifier: Apache-2.0
import { rememberBounded } from '../bounded-map.js';

export interface Registration { readonly block?: number; matched: boolean; minimumCount?: number }

/** Events are hints, never authority. Only the VM resolver may bind a subscriber. */
export class VmRegistrationHints {
  private readonly hints = new Map<string, Registration>();
  private readonly visited = new Map<string, number>();
  private generation = 0;

  constructor(private readonly batch: number) {}

  observe(id: string, block?: number): void {
    const previous = this.hints.get(id);
    const latest = Math.max(previous?.block ?? -1, block ?? -1);
    rememberBounded(this.hints, id, { block: latest < 0 ? undefined : latest, matched: false, minimumCount: previous?.minimumCount }, 512);
    this.generation++;
  }

  match(id: string): boolean {
    const hint = this.hints.get(id);
    if (!hint || hint.matched) return false;
    hint.matched = true;
    return true;
  }

  discover(keys: readonly string[]): string[] {
    if (![...this.hints.values()].some(hint => !hint.matched)) return [];
    const selected = new Set(keys);
    for (const key of this.visited.keys()) if (!selected.has(key)) this.visited.delete(key);
    // New events make earlier candidates eligible again, behind everyone
    // already waiting. Map insertion order rotates without restarting at key 0.
    const next = keys.filter(key => !this.visited.has(key)).slice(0, this.batch);
    for (const [key, seen] of this.visited) {
      if (next.length >= this.batch || seen === this.generation) break;
      next.push(key);
    }
    for (const key of next) {
      this.visited.delete(key);
      this.visited.set(key, this.generation);
    }
    return next;
  }

  lookup(id: bigint): Registration | undefined { return this.hints.get(String(id)); }

  acknowledge(id: bigint, observed: Registration | undefined): void {
    if (observed && this.lookup(id) === observed) this.hints.delete(String(id));
  }

  /** The event cursor survives same-instance shutdown. Reoffer every unfinished registration. */
  restart(): void {
    this.visited.clear();
    for (const hint of this.hints.values()) hint.matched = false;
  }
}
