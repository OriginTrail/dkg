import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { asset, CG, createRequesterHarness, servingPeer } from './_helpers/durable-recovery-store.js';
import { createGraphScopedDurableManifestPlan } from '../src/sync/durable-integrity.js';
import { checkHeldGraphScopedAssets, HELD_CHECK_IDLE_LIMIT_MS, readHeldGraphScopedAssets } from '../src/sync/requester/stored-graph-assets.js';

const assets = [1, 2, 3, 4, 5, 6].map(n => asset(n));
const { descriptors } = createGraphScopedDurableManifestPlan(assets.flatMap(({ meta }) => meta), CG)!;
let store: OxigraphStore;
beforeEach(async () => {
  store = new OxigraphStore();
  await createRequesterHarness(servingPeer(assets), { storage: { store } }).start().recover();
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

/** Answers every query of one kind with this. */
function answer(source: string, reply: () => Promise<never>) {
  const query = store.query.bind(store);
  return vi.spyOn(store, 'query').mockImplementation((sparql, options) => (options?.source === source ? reply() : query(sparql, options)));
}

it('leaves the rest for the next check after three reads in a row that failed', async () => {
  const reads = answer('agent.durableSync.heldAssetContent', async () => { throw new Error('store is busy'); });
  const check = await checkHeldGraphScopedAssets(store, { contextGraphId: CG, descriptors }, { limited: true });
  expect(check).toMatchObject({ contentReads: 0, unchecked: new Set(descriptors.map(({ ual }) => ual)) });
  expect(check.held.size).toBe(0);
  expect(reads.mock.calls.filter(([, options]) => options?.source === 'agent.durableSync.heldAssetContent')).toHaveLength(3);
  // A check that has to cover every asset fails instead.
  await expect(readHeldGraphScopedAssets(store, { contextGraphId: CG, descriptors })).rejects.toThrow('store is busy');
});

it('has no result when the metadata cannot be read in time', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  answer('agent.durableSync.heldAssets', () => new Promise<never>(() => {}));
  const check = expect(checkHeldGraphScopedAssets(store, { contextGraphId: CG, descriptors }, { limited: true }))
    .rejects.toThrow('Held asset metadata check timed out');
  await vi.advanceTimersByTimeAsync(HELD_CHECK_IDLE_LIMIT_MS);
  await check;
});

it('ends with the recovery that asked for it', async () => {
  const stop = new AbortController();
  answer('agent.durableSync.heldAssetContent', async () => { stop.abort(new Error('node stops')); throw new Error('read ended'); });
  await expect(checkHeldGraphScopedAssets(store, { contextGraphId: CG, descriptors, signal: stop.signal }, { limited: true }))
    .rejects.toThrow('node stops');
});
