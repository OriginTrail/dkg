/**
 * The same as the first case of `works.control.mjs`, for the sources of the storage package. Its own tests load those, and
 * all others what is built from them. One process can't load both.
 */
import { expect, it } from 'vitest';
import { OxigraphStore, OxigraphWorkerStore, sparqlEngineOf } from '../../../../packages/storage/src/index.ts';

it('opens the store that was asked for from the sources, too', async () => {
  for (const store of [new OxigraphStore(), new OxigraphWorkerStore()]) {
    try {
      expect(sparqlEngineOf(store)).toBe(process.env.BLAZEGRAPH_TESTS_STORE);
      expect(await store.countQuads()).toBe(0);
    } finally { await store.close(); }
    // Only the one in a worker refuses a call then, and tests rely on that.
    if (store instanceof OxigraphWorkerStore) await expect(store.countQuads()).rejects.toThrow('the store is closed');
  }
});
