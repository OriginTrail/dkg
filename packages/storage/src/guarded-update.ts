// SPDX-License-Identifier: Apache-2.0
import { findTripleStoreCapability, tryUpdateWithTouchedGraphs, type TripleStore } from './triple-store.js';

type GuardedResult = { kind: 'committed' } | { kind: 'unavailable' }
  | { kind: 'conflict' } | { kind: 'unconfirmed'; cause?: unknown };

/** Issue the conditional MODIFY once. Only the postcondition ASK may be
 * retried when the backend cannot guarantee immediate read-after-write. */
export async function executeGuardedModify(
  store: TripleStore, plan: { update: string; writtenGraphs: string[] }, check: string,
): Promise<GuardedResult> {
  const { update, writtenGraphs } = plan;
  if (!await tryUpdateWithTouchedGraphs(store, update, writtenGraphs, { writtenGraphs })) return { kind: 'unavailable' };
  const owner = findTripleStoreCapability(store, (value): value is TripleStore =>
    (value as TripleStore)?.atomicSparqlModify === true);
  for (const delay of [0, 100, 300, 700, 1000]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    try {
      const result = await store.query(check);
      if (result.type !== 'boolean') return { kind: 'unconfirmed' };
      if (result.value) return { kind: 'committed' };
      if (owner?.atomicSparqlReadback) return { kind: 'conflict' };
    } catch (cause) {
      return { kind: 'unconfirmed', cause };
    }
  }
  return { kind: 'unconfirmed' };
}
