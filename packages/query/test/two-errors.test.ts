import { afterEach, expect, it } from 'vitest';
import { OxigraphStore, sparqlEngineOf } from '@origintrail-official/dkg-storage';

const store = new OxigraphStore();
afterEach(() => { expect(sparqlEngineOf(store)).toBe('oxigraph'); });

it('fails on both stores, and after it on Blazegraph only', async () => {
  expect(await store.countQuads()).toBe(2);
});
