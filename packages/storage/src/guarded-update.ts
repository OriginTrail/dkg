// SPDX-License-Identifier: Apache-2.0
import { atomicModifyOwner, tryUpdateWithTouchedGraphs, type TripleStore } from './triple-store.js';

type GuardedResult = { kind: 'committed' } | { kind: 'unavailable' }
  | { kind: 'conflict' } | { kind: 'unconfirmed'; cause?: unknown };

/** Issue the conditional MODIFY once. Only the postcondition ASK may be
 * retried when the backend cannot guarantee immediate read-after-write. */
export async function executeGuardedModify(
  store: TripleStore, plan: { update: string; writtenGraphs: string[] }, check: string,
): Promise<GuardedResult> {
  const owner = atomicModifyOwner(store);
  if (!owner) return { kind: 'unavailable' };
  const { update, writtenGraphs } = plan;
  if (!await tryUpdateWithTouchedGraphs(store, update, writtenGraphs, { writtenGraphs })) return { kind: 'unavailable' };
  for (const delay of [0, 100, 300, 700, 1000]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    try {
      const result = await store.query(check);
      if (result.type !== 'boolean') return { kind: 'unconfirmed' };
      if (result.value) {
        // A local ASK can see the mutation before the next durable snapshot.
        await store.flush?.();
        return { kind: 'committed' };
      }
      if (owner.atomicSparqlReadback) return { kind: 'conflict' };
    } catch (cause) {
      return { kind: 'unconfirmed', cause };
    }
  }
  return { kind: 'unconfirmed' };
}
