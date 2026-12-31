/**
 * The same as the first case of `works.control.mjs`, for the sources of the storage package. Its own tests load those, and
 * all others what is built from them. One process can't load both.
 */
import { expect, it } from 'vitest';
import { OxigraphStore, sparqlEngineOf } from '../../../../packages/storage/src/index.ts';

it('opens the store that was asked for from the sources, too', async () => {
  const store = new OxigraphStore();
  try {
    expect(sparqlEngineOf(store)).toBe(process.env.BLAZEGRAPH_TESTS_STORE);
    expect(await store.countQuads()).toBe(0);
  } finally { await store.close(); }
});
