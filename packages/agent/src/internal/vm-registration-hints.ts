// SPDX-License-Identifier: Apache-2.0
import type { ContextGraphSub } from '../dkg-agent-types.js';
import { isContextGraphSubscriptionStoredAgain } from '../context-graph-subscription-policy.js';
import type { ContextGraphBindingState } from '../context-graph-binding-state.js';

interface LiveTargets {
  liveOnly: readonly string[];
  liveBindings: ReadonlyMap<string, string>;
  candidates: ReadonlyMap<string, string>;
  discovery: readonly string[];
}
interface Request { key: string; discovery?: { block?: number } }
type Target = { kind: 'bound' | 'reverse'; key: string; id: string };

/** The same revision can reach both the event handler and the timer.
 * Direct, heightless nudges retain their legacy one-argument dispatch. */
export function registrationRequest(hints: VmRegistrationHints | undefined, target: Target,
  event?: { block?: number }): Request | undefined {
  const { kind, id, key } = target;
  if (kind === 'bound') {
    if (event || hints?.match(id, key)) return { key };
    return;
  }
  const hint = hints?.candidate(id, key);
  if (hints && !hint) return;
  if (event && event.block === undefined) return { key };
  return { key, discovery: { block: hint?.block ?? event?.block } };
}
import { rememberBounded } from '../bounded-map.js';

interface ObservedAsset { readonly blockHash?: string; readonly kaId?: bigint }
export interface Registration extends ObservedAsset {
  readonly replay?: { height: number; hash: string }; readonly block?: number; readonly revision: number; readonly inventory?: Readonly<{ count: number; block: number }> }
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

  private readonly unfinished = new Map<string, { row: ContextGraphSub; id: string }>();
  private readonly legacyScan = new Map<string, number>();

  constructor(private readonly batch: number) {}

  progress(key: string, row: ContextGraphSub, id: string, pending: boolean): void {
    if (pending) this.unfinished.set(key, { row, id });
    else this.unfinished.delete(key);
  }

  resume(rows: ReadonlyMap<string, ContextGraphSub>, bindings: ContextGraphBindingState, live: (key: string) => boolean): string[] {
    const keys: string[] = [];
    for (const [key, { row, id }] of this.unfinished) {
      const current = rows.get(key);
      if (isContextGraphSubscriptionStoredAgain(row, current) && bindings.currentBindingFor(key, current)?.onChainId === id && live(key)) keys.push(key);
      else this.unfinished.delete(key);
    }
    return keys;
  }

  scanEnd(id: bigint, count: number): number {
    return Math.min(this.legacyScan.get(String(id)) ?? count, count);
  }

  scanned(id: bigint, hint: Registration, floor: number): void {
    if (this.lookup(id)?.revision !== hint.revision) return;
    if (floor) this.legacyScan.set(String(id), floor);
    else this.legacyScan.delete(String(id));
  }

  observe(id: string, block?: number, owner?: string, asset?: ObservedAsset): void {
    const prior = this.selected.get(id) ?? this.hints.get(id);
    this.legacyScan.delete(id);
    const latest = Math.max(prior?.registration.block ?? -1, block ?? -1);
    const older = block !== undefined && block < latest;
    const replay = older && asset?.blockHash && asset.kaId !== undefined && prior?.registration.kaId === asset.kaId
      ? { height: block, hash: asset.blockHash } : undefined;
    const registration = Object.freeze({
      replay: replay ?? (older || block === undefined ? prior?.registration.replay : undefined),
      block: latest < 0 ? undefined : latest, revision: ++this.revision,
      inventory: prior?.registration.inventory,
      ...((prior?.registration.block ?? -1) > (block ?? -1)
        ? { kaId: prior?.registration.kaId, blockHash: prior?.registration.blockHash }
        : { kaId: asset?.kaId, blockHash: asset?.blockHash }),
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

  offer(targets: LiveTargets): Request[] {
    this.retain(targets.liveBindings, targets.liveOnly);
    const work: Request[] = [];
    for (const [kind, entries] of [['bound', targets.liveBindings], ['reverse', targets.candidates]] as const) {
      for (const [key, id] of entries) {
        const request = registrationRequest(this, { kind, key, id });
        if (request) work.push(request);
      }
    }
    const block = this.discoveryBlock();
    for (const key of this.discover(targets.discovery)) work.push({ key, discovery: { block } });
    return work;
  }

  retain(bindings: ReadonlyMap<string, string>, live: readonly string[]): void {
    const selected = new Set(live);
    for (const id of this.legacyScan.keys()) if (!this.selected.has(id) && !this.hints.has(id)) this.legacyScan.delete(id);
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
    entry.offered = false;
    this.generation++;
  }

  acknowledge(id: bigint, observed: Registration | undefined): void {
    if (!observed || this.lookup(id)?.revision !== observed.revision) return;
    this.legacyScan.delete(String(id));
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
