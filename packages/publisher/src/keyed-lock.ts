import { AsyncLocalStorage } from 'node:async_hooks';

// This context can only forbid re-entry. It never grants lock ownership.
// A callback can run on an adapter task outside the submitting call tree,
// so capture its dependencies when creating the write-ahead hook.
interface HeldKeys {
  locks: Writers;
  keys: readonly string[];
  active: boolean;
}
const held = new AsyncLocalStorage<readonly HeldKeys[]>();
const awaitingCallback = new AsyncLocalStorage<readonly HeldKeys[]>();

async function trackKeys<T>(locks: Writers, keys: readonly string[], run: () => Promise<T>) {
  const entry = { locks, keys, active: true };
  try { return await held.run([...(held.getStore() ?? []), entry], run); }
  finally { entry.active = false; }
}

export function guardWriteAheadCallback() {
  const waiting = [...(awaitingCallback.getStore() ?? []), ...(held.getStore() ?? [])];
  return <T>(run: () => T): T => awaitingCallback.run(waiting, run);
}

/**
 * Gate-based multi-key lock — the single canonical implementation of this concurrency
 * idiom in the publisher package. The `withWriteLocks` methods in `dkg-publisher.ts`
 * (publish/`share`/CAS) and `workspace-handler.ts` (workspace writes) and the
 * agents/_meta retention path all delegate here, each supplying its own lock `Map`, so
 * there is ONE implementation to audit rather than per-module copies.
 *
 * Algorithm: sort + dedupe the keys, snapshot the predecessor gate per key, install
 * ONE shared gate for every key SYNCHRONOUSLY (before any `await`, so there is no
 * partial-hold-and-wait → deadlock-free even for overlapping / cyclic key sets),
 * await the predecessors, run `fn` while holding all keys, then release the gate and
 * evict the keys it still owns (skipping any a later call has since overwritten).
 * Two calls sharing ANY key serialize; calls over disjoint key sets run concurrently.
 *
 * The caller supplies the lock `Map` (per-instance or module-level) so the lock
 * domain is explicit. Entries self-evict once a key's chain drains, so the map stays
 * bounded. The gate is resolve-only (never rejects), so a failing `fn` propagates to
 * its own caller without poisoning successors.
 */
export async function withKeyedLocks<T>(
  lockMap: Map<string, Promise<void>>,
  keys: string[],
  fn: () => Promise<T>,
): Promise<T> {
  const uniqueKeys = [...new Set(keys)].sort();
  // A pinned callback cannot wait behind another publication. Its peer
  // may already be waiting for us. Pins also outlive the scope admission
  // gate, so a clear must account for those dependencies explicitly.
  if (awaitingCallback.getStore()?.some(entry => entry.active && entry.locks === lockMap
    && uniqueKeys.some(key => entry.keys.includes(key) || lockMap.has(key)
      || (key.startsWith('swm-clear:') && activePins.get(lockMap)?.get(key.slice('swm-clear:'.length))?.size)))) {
    throw Object.assign(new Error('Write-ahead callback cannot wait for a publication lock'), {
      code: 'PUBLISH_CALLBACK_LOCK_CONFLICT',
    });
  }
  const predecessor = Promise.all(uniqueKeys.map((k) => lockMap.get(k) ?? Promise.resolve()));
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  for (const k of uniqueKeys) lockMap.set(k, gate);
  await predecessor;
  try {
    return await trackKeys(lockMap, uniqueKeys, fn);
  } finally {
    release();
    for (const k of uniqueKeys) {
      if (lockMap.get(k) === gate) lockMap.delete(k);
    }
  }
}

/** Acquire all keys immediately or leave the map untouched; never queue a callback.
 * Availability inspection and the canonical helper's gate installation are synchronous.
 */
export async function tryWithKeyedLocks<T>(
  lockMap: Map<string, Promise<void>>,
  keys: string[],
  fn: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  if (keys.some(key => lockMap.has(key))) return { acquired: false };
  const value = await withKeyedLocks(lockMap, keys, fn);
  return { acquired: true, value };
}

/**
 * The per-KA SWM write-lock key.
 *
 * EVERY path that writes a shared-working-memory per-KA layer graph must
 * serialize on this exact key, against the SAME lock map (the agent owns it and
 * injects it into SharedMemoryHandler). Live gossip already does; the public
 * catch-up materializer must too, or this interleaving destroys data:
 *
 *   1. catch-up observes the KA's assertion graph is absent
 *   2. gossip acquires its lock and commits a newer, richer graph
 *   3. catch-up replaces that graph with its older verified snapshot
 *
 * Deriving the key in ONE exported function is what makes drift impossible —
 * two hand-rolled copies of this string format would fail silently, as an
 * unequal key does not error, it just stops serializing.
 *
 * The UAL segment is lowercased: UAL address segments appear in both
 * checksummed and lowercase forms depending on the source (chain read vs head
 * subject), and a case mismatch would under-merge the lock. Over-merging two
 * distinct KAs into one key would merely coarsen serialization; under-merging
 * recreates the race. Lowercase is therefore the safe direction.
 */
export function swmKaWriteLockKey(
  contextGraphId: string,
  subGraphName: string | undefined,
  kaUal: string,
): string {
  const lockNamespace = subGraphName
    ? `${contextGraphId}\0${subGraphName}`
    : contextGraphId;
  return `${lockNamespace}\0ka\0${kaUal.toLowerCase()}`;
}

// Re-entry requires the capability passed to this exact staging or cleanup
// call. Hooks and other asynchronous descendants do not inherit it.
type Writers = Map<string, Promise<void>>;
const owners = new Map<symbol, { locks: Writers; key: string; tail: Promise<void> }>();

export function withPinnedSwmLock<T>(locks: Writers, key: string, submit: (owner: symbol) => Promise<T>) {
  return withKeyedLocks(locks, [key], async () => {
    const owner = Symbol('pinned SWM writer');
    const lane = { locks, key, tail: Promise.resolve() };
    owners.set(owner, lane);
    try { return await submit(owner); }
    finally {
      owners.delete(owner);
      // A quorum can complete before a local ACK has finished persisting.
      // Drain admitted writes before releasing the KA to another publisher.
      await lane.tail;
    }
  });
}

export function withSwmPublishStepLock<T>(
  locks: Writers, key: string, owner: symbol | undefined, step: () => Promise<T>,
) {
  const lane = owner && owners.get(owner);
  if (lane?.locks !== locks || lane.key !== key) return withKeyedLocks(locks, [key], step);
  const result = lane.tail.then(step);
  // The caller gets the original error. A failed step cannot poison later cleanup.
  lane.tail = result.then(() => {}, () => {});
  return result;
}

// Admission and destructive cleanup share a short gate. Separate assets in
// one scope may submit concurrently. A clear waits for all admitted pins,
// including their remaining ACK writes, and queues new pins behind itself.
const activePins = new WeakMap<Writers, Map<string, Set<Promise<void>>>>();

export async function withPinnedSwmScope<T>(locks: Writers, scope: string, publish: () => Promise<T>) {
  let release!: () => void;
  const finished = new Promise<void>(resolve => { release = resolve; });
  let scopes = activePins.get(locks);
  if (!scopes) activePins.set(locks, scopes = new Map());
  const pins = await withKeyedLocks(locks, ['swm-clear:' + scope], async () => {
    let pending = scopes.get(scope);
    if (!pending) scopes.set(scope, pending = new Set());
    pending.add(finished);
    return pending;
  });
  // Cleanup waits on this scope even after the admission gate was released.
  try { return await trackKeys(locks, ['swm-clear:' + scope], publish); }
  finally {
    pins.delete(finished);
    if (!pins.size) scopes.delete(scope);
    release();
  }
}

export async function withSwmScopeClear(locks: Writers, scope: string, clear: () => Promise<void>) {
  const key = 'swm-clear:' + scope;
  if (held.getStore()?.some(entry => entry.active && entry.locks === locks && entry.keys.includes(key))) {
    throw Object.assign(new Error('SWM cleanup cannot wait for its own pin'), { code: 'PUBLISH_CALLBACK_LOCK_CONFLICT' });
  }
  return withKeyedLocks(locks, [key], async () => {
    await Promise.all(activePins.get(locks)?.get(scope) ?? []);
    await clear();
  });
}
