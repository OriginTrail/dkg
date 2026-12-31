// SPDX-License-Identifier: Apache-2.0
import type { TripleStore } from '@origintrail-official/dkg-storage';

type Call = (...args: unknown[]) => unknown;

/** The names of all methods that this store has, also from the classes above its own. */
function methodsOf(store: object): Set<string> {
  const names = new Set<string>();
  for (let level: unknown = store; level && level !== Object.prototype; level = Object.getPrototypeOf(level)) {
    for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(level))) {
      if (name !== 'constructor' && typeof value === 'function') names.add(name);
    }
  }
  return names;
}

/**
 * Counts the calls that this store has not answered yet. The in-memory store answers at once and a server takes a while,
 * so a test looks here before it moves its own clock, or before it says that the node has come to rest.
 */
export function openStoreCalls(store: TripleStore): () => number {
  let open = 0;
  const done = () => { open -= 1; };
  const calls = store as unknown as Record<string, Call>;
  for (const name of methodsOf(store)) {
    // A method that a test replaces on the class later on is still the one that answers.
    const own = Object.hasOwn(store, name) ? calls[name] : undefined;
    calls[name] = (...args) => {
      const answer = (own ?? (Object.getPrototypeOf(store) as Record<string, Call>)[name]!).apply(store, args);
      if (!(answer instanceof Promise)) return answer;
      open += 1;
      // The caller gets this promise, so a call that fails unheard still shows.
      return answer.finally(done);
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
