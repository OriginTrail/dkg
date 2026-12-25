// SPDX-License-Identifier: Apache-2.0
/**
 * What a node's log says about its older catch-up of a graph's shares. Each
 * pass writes such lines: for every share it copies, and at its end. The text
 * is the product's own; older-catch-up.test.ts holds it against the source.
 */
export function olderCatchUpLines(log: string, contextGraphId: string): string[] {
  return log.split('\n').filter((line) => line.includes(`SWM sync for "${contextGraphId}": `));
}
