// SPDX-License-Identifier: Apache-2.0
import { rememberBounded } from '../bounded-map.js';

interface Registration { block?: number; matched: boolean }

/** Events are hints, never authority. Only the VM resolver may bind a subscriber. */
export class VmRegistrationHints {
  private readonly hints = new Map<string, Registration>();
  private readonly visited = new Set<string>();

  constructor(private readonly batch: number) {}

  observe(id: string, block?: number): void {
    const previous = this.hints.get(id);
    const latest = Math.max(previous?.block ?? -1, block ?? -1);
    rememberBounded(this.hints, id, { block: latest < 0 ? undefined : latest, matched: false }, 512);
    this.visited.clear();
  }

  match(id: string): boolean {
    const hint = this.hints.get(id);
    if (!hint || hint.matched) return false;
    if (hint.block === undefined) this.hints.delete(id);
    else hint.matched = true;
    return true;
  }

  discover(keys: readonly string[]): string[] {
    if (![...this.hints.values()].some(hint => !hint.matched)) return [];
    const selected = new Set(keys);
    for (const key of this.visited) if (!selected.has(key)) this.visited.delete(key);
    const next = keys.filter(key => !this.visited.has(key)).slice(0, this.batch);
    for (const key of next) this.visited.add(key);
    return next;
  }

  async count(id: bigint, chain: {
    getContextGraphKCCount?(id: bigint): Promise<bigint>;
    getContextGraphKCCountAtBlock?(id: bigint, block: number): Promise<bigint>;
    getBlockNumber?(): Promise<number>;
  }): Promise<number> {
    const key = String(id);
    const hint = this.hints.get(key);
    let count: bigint;
    if (hint?.block !== undefined && chain.getContextGraphKCCountAtBlock) {
      // Pin the same inventory read at or beyond the observed event. A lagging
      // provider must fail this read instead of returning an older count.
      const head = await chain.getBlockNumber?.();
      count = await chain.getContextGraphKCCountAtBlock(id, Math.max(head ?? 0, hint.block));
    } else {
      const head = hint?.block === undefined ? undefined : await chain.getBlockNumber?.();
      count = await chain.getContextGraphKCCount!(id);
      if (hint?.block !== undefined && head !== undefined && head < hint.block) {
        throw new Error('VM inventory has not reached the observed registration block');
      }
    }
    if (hint && this.hints.get(key) === hint) this.hints.delete(key);
    return Number(count);
  }

  clear(): void { this.hints.clear(); this.visited.clear(); }
}
