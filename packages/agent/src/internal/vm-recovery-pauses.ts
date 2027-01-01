// SPDX-License-Identifier: Apache-2.0
const MAX_PAUSED_ORDINALS = 256;

/** Only completed misses can be scoped. In-flight and overflow gates still cover every older asset. */
export function pausedRecoveryOrdinal(
  pauses: ReadonlyMap<number, number> | undefined, fresh: ReadonlySet<number>, now: number,
): (ordinal: number) => boolean {
  return ordinal => !fresh.has(ordinal) && (!pauses || (pauses.get(ordinal) ?? -Infinity) > now);
}

/** Do not move an earlier slice's expiry forward. Fall back to a graph gate at the bound. */
export function extendRecoveryPauses(
  prior: ReadonlyMap<number, number> | undefined, failed: readonly { target: { ordinal: number } }[],
  now: number, interval: number,
): ReadonlyMap<number, number> | undefined {
  const slots = new Map<number, number>();
  for (const [ordinal, until] of prior ?? []) if (until > now) slots.set(ordinal, until);
  for (const { target } of failed) {
    slots.set(target.ordinal, now + interval);
    if (slots.size > MAX_PAUSED_ORDINALS) return undefined;
  }
  return slots;
}
