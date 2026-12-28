import { afterEach, describe, expect, it, vi } from 'vitest';

/** The byte limits of a version and of one asset; a test sets them near the size of its assets. */
const limits = vi.hoisted(() => ({ version: 64 * 1024 * 1024, asset: 8 * 1024 * 1024 }));
vi.mock('../src/rfc64/public-catalog-native-transport-v1.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/rfc64/public-catalog-native-transport-v1.js')>(),
  get RFC64_PUBLIC_CATALOG_EXACT_SET_BUNDLE_BYTES_MAX_V1() { return limits.version; },
  get RFC64_PUBLIC_CATALOG_BUNDLE_FETCH_RESPONSE_MAX_BYTES_V1() { return limits.asset; },
}));

import {
  encodeCanonicalCgSharedPublicRootProjectionV1,
  type AssertionCoordinateV1,
  type AuthorCatalogScopeV1,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, StoreOperationTimeoutError } from '@origintrail-official/dkg-storage';
import type { Rfc64CatalogSuccessorAssetInputV1 } from '../src/dkg-agent-rfc64-catalog.js';
import { bundleBytesOf } from '../src/internal/catalog-exact-set-plan.js';
import { listableCatalogTargetV1 } from '../src/internal/listable-catalog-target.js';
import { AUTHOR, CONTEXT_GRAPH_ID, NATIVE_DEPLOYMENT, NETWORK_ID, authorSealV1 } from './support/rfc64-local-catalog-repair-fixture.js';

const scope = { networkId: NETWORK_ID, contextGraphId: CONTEXT_GRAPH_ID,
  governanceChainId: null, governanceContractAddress: null, ownershipTransitionDigest: null,
  subGraphName: null, authorAddress: AUTHOR, era: '0', bucketCount: '1',
} as AuthorCatalogScopeV1;
type Asset = Rfc64CatalogSuccessorAssetInputV1;

const stores: OxigraphStore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  Object.assign(limits, { version: 64 * 1024 * 1024, asset: 8 * 1024 * 1024 });
  for (const store of stores.splice(0)) await store.close();
});

async function asset(n: number, version = '1', text = 'text', finalizedAt?: string, name = `asset-${n}`): Promise<Asset> {
  const quads = [{ subject: `https://example.org/${n}`, predicate: 'https://schema.org/name', object: `"${text}"`, graph: '' }];
  const seal = await authorSealV1(BigInt(n), version, quads);
  return {
    assertionCoordinate: name as AssertionCoordinateV1,
    seal: finalizedAt === undefined ? seal : { ...seal, assertionFinalizedAt: finalizedAt } as typeof seal,
    projectionBytes: encodeCanonicalCgSharedPublicRootProjectionV1(quads),
  };
}
const listable = (current: readonly Asset[], requested: readonly Asset[], damaged: readonly Asset[] = [], store = new OxigraphStore()) => {
  stores.push(store);
  return listableCatalogTargetV1({ store, scope, deployment: NATIVE_DEPLOYMENT, current, requested, damaged: new Set(damaged.map(({ seal }) => seal.kaUal)) });
};
const numbers = (assets: readonly Asset[]) => assets.map(({ seal }) => `${seal.kaUal.split('/').at(-1)}v${seal.assertionVersion}`);

describe('what a list can take', () => {
  it('keeps the signed row of a damaged share, and drops the row of one the author removed', async () => {
    const [a, b, c, d] = await Promise.all([1, 2, 3, 4].map((n) => asset(n)));
    const { target, refused, noRoom } = await listable([a!, b!, c!], [a!, d!], [b!]);
    expect(numbers(target)).toEqual(['1v1', '2v1', '4v1']);
    expect(target[1]).toBe(b);
    expect([refused, noRoom]).toEqual([[], []]);
  });

  it('is the same for two nodes of one author, of which each has another share damaged or older', async () => {
    const [a, b, b2] = await Promise.all([asset(1), asset(2), asset(2, '2')]);
    // The first node can't read asset 1. The second one can't read asset 2, and later has its older version.
    let list: readonly Asset[] = [a!, b2!];
    for (let turn = 0; turn < 3; turn++) {
      for (const [requested, damaged] of [[[b2!], [a!]], [[a!], [b2!]], [[a!, b!], []]] as const) {
        const { target } = await listable(list, requested, damaged);
        expect(numbers(target)).toEqual(['1v1', '2v2']);
        list = target;
      }
    }
  });

  it('leaves an older version of a listed asset out, and tells which it is', async () => {
    const [newer, older, other] = await Promise.all([asset(1, '2'), asset(1, '1'), asset(2)]);
    const { target, refused } = await listable([newer!], [older!, other!]);
    expect(numbers(target)).toEqual(['1v2', '2v1']);
    expect(refused).toEqual([{ kaUal: older!.seal.kaUal, reason: 'version-conflict' }]);
  });

  it('gives the name of a damaged share to the asset that has it now', async () => {
    const [damaged, named] = await Promise.all([asset(1), asset(2, '1', 'text', undefined, 'asset-1')]);
    expect(numbers((await listable([damaged!], [named!], [damaged!])).target)).toEqual(['2v1']);
  });

  it('leaves an asset out that is larger than a list may carry, and keeps the row it had', async () => {
    const [small, large, listed, grown] = await Promise.all([asset(1), asset(2, '1', 'x'.repeat(400)), asset(3), asset(3, '2', 'x'.repeat(400))]);
    limits.asset = Number(bundleBytesOf(small!)) + 100;
    const { target, refused } = await listable([listed!], [small!, large!, grown!]);
    expect(numbers(target)).toEqual(['1v1', '3v1']);
    expect(refused).toEqual(expect.arrayContaining([large!, grown!].map(({ seal }) => ({ kaUal: seal.kaUal, reason: 'too-large' }))));
  });

  it('lists as many as the bytes of a version allow, the oldest first, and never takes a listed one off for a new one', async () => {
    const [listed, third, first, second] = await Promise.all([
      asset(1), asset(2, '1', 'text', '2026-07-21T00:00:00.000Z'), asset(3, '1', 'text', '2026-07-19T00:00:00.000Z'), asset(4, '1', 'text', '2026-07-20T00:00:00.000Z'),
    ]);
    limits.version = Number(bundleBytesOf(listed!)) * 3 + 100;
    const requested = [listed!, third!, first!, second!];
    const { target, refused, noRoom } = await listable([listed!], requested);
    expect(numbers(target)).toEqual(['1v1', '3v1', '4v1']);
    expect([refused, noRoom]).toEqual([[], [third!.seal.kaUal]]);
    // The next attempt finds the same.
    expect(numbers((await listable(target, requested)).target)).toEqual(numbers(target));
  });

  it('leaves an asset out whose seal and content do not belong together', async () => {
    const [good, other, more] = await Promise.all([asset(1), asset(2), asset(3)]);
    const bad = { ...other!, projectionBytes: more!.projectionBytes };
    const { target, refused } = await listable([], [good!, bad]);
    expect(numbers(target)).toEqual(['1v1']);
    expect(refused).toEqual([{ kaUal: bad.seal.kaUal, reason: 'invalid' }]);
  });

  it('gives the room of a new asset that is refused to one that waits', async () => {
    const [other, b, c] = await Promise.all([asset(9), asset(2, '1', 'text', '2026-07-20T00:00:00.000Z'), asset(3, '1', 'text', '2026-07-21T00:00:00.000Z')]);
    const bad = { ...(await asset(1, '1', 'text', '2026-07-19T00:00:00.000Z')), projectionBytes: other!.projectionBytes };
    limits.version = Number(bundleBytesOf(b!)) * 2 + 60;
    const { target, refused, noRoom } = await listable([], [bad, b!, c!]);
    expect(numbers(target)).toEqual(['2v1', '3v1']);
    expect([refused, noRoom]).toEqual([[{ kaUal: bad.seal.kaUal, reason: 'invalid' }], []]);
  });

  it('gives the room of a newer content that is refused to one that waits', async () => {
    const [listed, older, other] = await Promise.all([asset(1, '2'), asset(1, '1', 'x'.repeat(3_000)), asset(2)]);
    // The older version fits beside nothing else.
    limits.version = Number(bundleBytesOf(older!)) + 60;
    const { target, refused, noRoom } = await listable([listed!], [older!, other!]);
    expect(numbers(target)).toEqual(['1v2', '2v1']);
    expect([refused, noRoom]).toEqual([[{ kaUal: older!.seal.kaUal, reason: 'version-conflict' }], []]);
  });

  it('is refused as a whole when no single asset is the reason', async () => {
    const [a, b] = await Promise.all([asset(1), asset(2, '1', 'text', undefined, 'asset-1')]);
    await expect(listable([], [a!, b!])).rejects.toThrow();
  });

  it('fails as a whole when the store does not say what is published', async () => {
    const store = new OxigraphStore();
    vi.spyOn(store, 'query').mockRejectedValue(new StoreOperationTimeoutError({ backend: 'test', operation: 'query', timeoutMs: 5 }));
    await expect(listable([], [await asset(1)], [], store)).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
  });

  it('asks the store nothing when nothing changes', async () => {
    const store = new OxigraphStore(), query = vi.spyOn(store, 'query');
    const listed = await asset(1);
    expect((await listable([listed], [listed], [], store)).target).toEqual([listed]);
    expect(query).not.toHaveBeenCalled();
  });
});
