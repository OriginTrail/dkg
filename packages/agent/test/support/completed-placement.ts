// SPDX-License-Identifier: Apache-2.0
/** Adapt fixture side effects to a successful admission while retaining thrown failures. */
export function completedPlacement<Args extends unknown[]>(attempt: (...args: Args) => Promise<unknown>) {
  return async (...args: Args) => { await attempt(...args); return 'repaired' as const; };
}
