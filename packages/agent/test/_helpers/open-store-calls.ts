// SPDX-License-Identifier: Apache-2.0
import type { TripleStore } from '@origintrail-official/dkg-storage';

const CALLS = [
  'query', 'insert', 'delete', 'deleteByPattern', 'deleteByPatternWithoutCount', 'deleteBySubjectPrefix', 'update',
  'replaceGraph', 'createGraph', 'dropGraph', 'hasGraph', 'listGraphs', 'countQuads',
];

/**
 * Counts the calls that this store has not answered yet. The in-memory store answers at once and a server takes a while,
 * so a test looks here before it moves its own clock, or before it says that the node has come to rest.
 */
export function openStoreCalls(store: TripleStore): () => number {
  let open = 0;
  const calls = store as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>;
  for (const name of CALLS) {
    const call = calls[name];
    if (typeof call !== 'function') continue;
    calls[name] = async (...args: unknown[]) => {
      open += 1;
      try { return await call.apply(store, args); } finally { open -= 1; }
    };
  }
  return () => open;
}

/** Waits until the store has had nothing to answer for a while: what goes on in the background has come to its end. */
export async function storeIsQuiet(open: () => number): Promise<void> {
  for (let quiet = 0; quiet < 3;) {
    await new Promise<void>((resolve) => { setTimeout(resolve, 20); });
    quiet = open() > 0 ? 0 : quiet + 1;
  }
}
