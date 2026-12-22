// SPDX-License-Identifier: Apache-2.0
import { rememberBounded } from '../bounded-map.js';

export interface Registration { readonly block?: number; readonly revision: number; readonly inventory?: Readonly<{ count: number; block: number }> }
interface Entry { registration: Registration; owner?: string; offered: boolean }

/** Unresolved observations may rotate out. Selected obligations stay with
 * their graph until completion, removal, or a change of binding. */
export class VmRegistrationHints {
  private readonly hints = new Map<string, Entry>();
  private readonly selected = new Map<string, Entry>();
  private readonly reverseOffers = new Map<string, number>();
  private readonly visited = new Map<string, number>();
  private generation = 0;
  private revision = 0;

  constructor(private readonly batch: number) {}

  observe(id: string, block?: number, owner?: string): void {
    const prior = this.selected.get(id) ?? this.hints.get(id);
    const latest = Math.max(prior?.registration.block ?? -1, block ?? -1);
    const registration = Object.freeze({
      block: latest < 0 ? undefined : latest, revision: ++this.revision,
      inventory: prior?.registration.inventory,
    });
    const entry = { registration, owner: owner ?? prior?.owner, offered: false };
    if (entry.owner) {
      this.hints.delete(id);
      this.selected.set(id, entry);
    } else {
      rememberBounded(this.hints, id, entry, 512);
      this.generation++;
    }
  }

  retain(bindings: ReadonlyMap<string, string>, live: readonly string[]): void {
    const selected = new Set(live);
    for (const key of this.reverseOffers.keys()) if (!selected.has(key)) this.reverseOffers.delete(key);
    for (const [id, { owner }] of this.selected) {
      if (owner && (!selected.has(owner) || (bindings.has(owner) && bindings.get(owner) !== id))) this.selected.delete(id);
    }
  }

  /** A reverse hint may request a proof, but cannot claim an inventory or consume a name lookup. */
  candidate(id: string, key: string): Registration | undefined {
    const hint = (this.selected.get(id) ?? this.hints.get(id))?.registration;
    if (!hint || this.reverseOffers.get(key) === hint.revision) return;
    this.reverseOffers.set(key, hint.revision);
    return hint;
  }

  match(id: string, owner?: string): boolean {
    const entry = this.selected.get(id) ?? this.hints.get(id);
    if (!entry) return false;
    if (owner) {
      this.hints.delete(id);
      this.selected.set(id, entry);
      entry.owner = owner;
    }
    if (entry.offered) return false;
    entry.offered = true;
    return true;
  }

  discoveryBlock(): number | undefined {
    let block: number | undefined;
    for (const hint of this.hints.values()) {
      if (hint.offered) continue;
      const observed = hint.registration.block;
      if (observed !== undefined) block = Math.max(block ?? 0, observed);
    }
    return block;
  }

  discover(keys: readonly string[]): string[] {
    if (![...this.hints.values()].some(hint => !hint.offered)) return [];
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

  private entry(id: bigint): Entry | undefined {
    return this.selected.get(String(id)) ?? this.hints.get(String(id));
  }

  lookup(id: bigint): Registration | undefined { return this.entry(id)?.registration; }

  recordCount(id: bigint, observed: Registration | undefined, count: number, block: number | undefined): void {
    const entry = this.entry(id);
    if (!observed || !entry || block === undefined || !Number.isSafeInteger(count) || count < 0) return;
    const current = entry.registration;
    // Keep the earliest block for the same count. Advancing it at every
    // poll could keep a disputed observation perpetually unconfirmed.
    if (current.inventory?.count === count) return;
    if (current.revision !== observed.revision && current.inventory && current.inventory.count > count) return;
    entry.registration = Object.freeze({ ...current, inventory: Object.freeze({ count, block }) });
  }

  reoffer(id: bigint, observed: Registration): void {
    const entry = this.entry(id);
    if (!entry || entry.registration.revision !== observed.revision) return;
    this.observe(String(id), observed.block, entry.owner);
  }

  acknowledge(id: bigint, observed: Registration | undefined): void {
    if (!observed || this.lookup(id)?.revision !== observed.revision) return;
    this.selected.delete(String(id));
    this.hints.delete(String(id));
  }

  /** The event cursor survives same-instance shutdown. Reoffer every unfinished registration. */
  restart(): void {
    this.visited.clear();
    this.reverseOffers.clear();
    for (const hint of this.hints.values()) hint.offered = false;
    for (const entry of this.selected.values()) entry.offered = false;
  }
}
