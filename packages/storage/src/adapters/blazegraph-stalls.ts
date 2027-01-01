// SPDX-License-Identifier: Apache-2.0
import { findTripleStoreCapability } from '../triple-store.js';

const windows = new WeakMap<object, { start: number; last: number; first: string; multiple: boolean; reported: boolean }>();
const QUIET_MS = 90_000;
const SUSTAINED_MS = 120_000;

function getActiveWindow(store: object, now: number) {
  const active = windows.get(store);
  return active && now >= active.last && now - active.last <= QUIET_MS ? active : undefined;
}

/** Only admitted backend timeouts. Never log caller-supplied labels or queries. */
export function recordBlazegraphTimeout(store: object, source: string, now = Date.now()): void {
  const active = getActiveWindow(store, now);
  if (!active) {
    windows.set(store, { start: now, last: now, first: source, multiple: false, reported: false });
    return;
  }
  active.last = now;
  active.multiple ||= active.first !== source;
  if (!active.reported && active.multiple && now - active.start >= SUSTAINED_MS) {
    active.reported = true;
    console.warn('[Blazegraph] Store requests from multiple sources have timed out for at least two minutes. Check the named-graph health probe and journal before restarting.');
  }
}

/** Decorators expose their backing store through the normal capability chain. */
export function blazegraphStall(store: unknown, now = Date.now()): { since: number; lastTimeoutAt: number } | undefined {
  const adapter = findTripleStoreCapability(store, (value): value is object =>
    typeof value === 'object' && value !== null && windows.has(value));
  const active = adapter && getActiveWindow(adapter, now);
  if (!active?.reported) return undefined;
  return { since: active.start, lastTimeoutAt: active.last };
}
