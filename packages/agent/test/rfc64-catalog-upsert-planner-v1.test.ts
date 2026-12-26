import {
  MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1,
  assertCanonicalGraphScopedAuthorSealV1,
  buildAuthorAttestationTypedData,
  canonicalizeCanonicalGraphScopedAuthorSealBytesV1,
  encodeOpaqueKaBundleV1,
  type CanonicalGraphScopedAuthorSealV1,
  type DecimalU64V1,
  type Digest32V1,
  type EvmAddressV1,
} from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { describe, expect, it } from 'vitest';

import {
  planRfc64CatalogProjectionTargetV1,
  planNextRfc64CatalogExactSetV1,
  type ReconcileRfc64PublicRootCatalogExactSetParamsV1,
} from '../src/dkg-agent-rfc64-catalog-upsert.js';
import {
  RFC64_PUBLIC_CATALOG_EXACT_SET_BUNDLE_BYTES_MAX_V1,
  addRfc64PublicCatalogExactSetBundleBytesV1,
} from '../src/rfc64/public-catalog-native-transport-v1.js';
import { AuthorCatalogFullErrorV1 } from '../src/internal/author-catalog-capacity.js';

type Asset = ReconcileRfc64PublicRootCatalogExactSetParamsV1['assets'][number];

const AUTHOR_WALLET = new ethers.Wallet(`0x${'41'.repeat(32)}`);
const AUTHOR = AUTHOR_WALLET.address.toLowerCase() as EvmAddressV1;
const ASSERTION_ROOT = `0x${'ab'.repeat(32)}` as Digest32V1;
const KAV10 = '0x4444444444444444444444444444444444444444' as EvmAddressV1;

async function plannerAsset(kaNumber: bigint, assertionVersion = '1'): Promise<Asset> {
  const reservedKaId = ((BigInt(AUTHOR) << 96n) | kaNumber).toString();
  const typedData = buildAuthorAttestationTypedData({
    chainId: 20430n,
    kav10Address: KAV10,
    merkleRoot: ethers.getBytes(ASSERTION_ROOT),
    authorAddress: AUTHOR,
    reservedKaId: BigInt(reservedKaId),
  });
  const signature = ethers.Signature.from(await AUTHOR_WALLET.signTypedData(
    typedData.domain,
    typedData.types,
    typedData.message,
  ));
  const seal = Object.freeze({
    assertionMerkleRoot: ASSERTION_ROOT,
    authorAddress: AUTHOR,
    authorAttestationR: signature.r,
    authorAttestationVS: signature.yParityAndS,
    authorSchemeVersion: '1',
    assertedAtChainId: '20430',
    assertedAtKav10Address: KAV10,
    reservedKaId,
    assertionFinalizedAt: '2026-08-28T10:00:00.000Z',
    contentScopeVersion: '2',
    kaUal: `did:dkg:otp:20430/${AUTHOR}/${kaNumber}`,
    assertionVersion,
    publicTripleCount: '1',
    privateTripleCount: '0',
    privateMerkleRoot: null,
  }) as unknown as CanonicalGraphScopedAuthorSealV1;
  assertCanonicalGraphScopedAuthorSealV1(seal);
  return Object.freeze({
    assertionCoordinate: `asset-${kaNumber}`,
    projectionBytes: new Uint8Array([Number(kaNumber % 251n)]),
    seal,
  });
}

/** What the bundle of an asset has beside its content: the seal and the frame, as they are encoded. */
const overheads = new WeakMap<object, number>();
function overheadOf({ seal }: Asset): number {
  const known = overheads.get(seal);
  if (known !== undefined) return known;
  const { bundleBytes } = encodeOpaqueKaBundleV1(new Uint8Array(), canonicalizeCanonicalGraphScopedAuthorSealBytesV1(seal));
  overheads.set(seal, bundleBytes.byteLength);
  return bundleBytes.byteLength;
}
/** The bytes of a version, added up as when it is signed: over the limit this throws. */
const bundleBytesOf = (assets: readonly Asset[]): bigint => assets.reduce((total, asset) => (
  addRfc64PublicCatalogExactSetBundleBytesV1(total, String(asset.projectionBytes.byteLength + overheadOf(asset)) as DecimalU64V1)
), 0n);

describe('RFC-64 exact-set bounded planner v1', () => {
  it('preserves catalog-only rows and replaces same-KA inventory rows in union mode', async () => {
    const catalogOnly = await plannerAsset(1n);
    const staleInventory = await plannerAsset(2n);
    const current = [catalogOnly, staleInventory];
    const refreshedInventory = Object.freeze({
      ...await plannerAsset(2n, '2'),
      projectionBytes: new Uint8Array([99]),
    }) as Asset;

    const union = planRfc64CatalogProjectionTargetV1(
      current,
      [refreshedInventory],
      'monotonic-union',
    );
    expect(union).toHaveLength(2);
    expect(union.map((asset) => asset.seal.reservedKaId)).toEqual([
      catalogOnly.seal.reservedKaId,
      refreshedInventory.seal.reservedKaId,
    ]);
    expect(union[0]?.projectionBytes).toEqual(catalogOnly.projectionBytes);
    expect(union[1]?.projectionBytes).toEqual(refreshedInventory.projectionBytes);

    const exact = planRfc64CatalogProjectionTargetV1(
      current,
      [refreshedInventory],
      'exact-replacement',
    );
    expect(exact).toEqual([refreshedInventory]);
  });

  it('carries the intended same-version replacement through withdrawal and insertion', async () => {
    const original = await plannerAsset(7n);
    const replacement = { ...original, projectionBytes: new Uint8Array([99]) };
    const withdrawal = planNextRfc64CatalogExactSetV1([original], [replacement], 1n);
    expect(withdrawal).toEqual({ nextAssets: [], currentAsset: original, targetAsset: replacement });
    const insertion = planNextRfc64CatalogExactSetV1(withdrawal.nextAssets, [replacement], 2n);
    expect(insertion).toEqual({ nextAssets: [replacement], currentAsset: undefined, targetAsset: replacement });
  });

  it('frees one current-only slot before inserting into a full 1,024-row set', async () => {
    const current = await Promise.all(Array.from(
      { length: MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1 },
      (_value, index) => plannerAsset(BigInt(MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1 + index)),
    ));
    const target = await Promise.all(Array.from(
      { length: MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1 },
      (_value, index) => plannerAsset(BigInt(index)),
    ));

    const removal = planNextRfc64CatalogExactSetV1(current, target, 1n);
    expect(removal.currentAsset).toBe(current.at(-1));
    expect(removal.targetAsset).toBeUndefined();
    const freed = removal.nextAssets;
    expect(freed).toHaveLength(MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1 - 1);
    expect(freed.some(
      (asset) => asset.seal.reservedKaId === current.at(-1)?.seal.reservedKaId,
    )).toBe(false);

    const insertion = planNextRfc64CatalogExactSetV1(freed, target, 2n);
    expect(insertion.currentAsset).toBeUndefined();
    expect(insertion.targetAsset).toBe(target[0]);
    const inserted = insertion.nextAssets;
    expect(inserted).toHaveLength(MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1);
    expect(inserted[0]?.seal.reservedKaId).toBe(target[0]?.seal.reservedKaId);
    expect(Math.max(freed.length, inserted.length)).toBe(MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1);
  });

  /** One version: what it adds or changes (+) or takes off (-), by KA number, and the assets it lists. */
  const plan = (current: readonly Asset[], target: readonly Asset[], version: number, leftOut?: ReadonlySet<string>) => {
    const { nextAssets, targetAsset, currentAsset } = planNextRfc64CatalogExactSetV1(current, target, BigInt(version), leftOut);
    const added = targetAsset !== undefined && nextAssets.includes(targetAsset);
    expect(Math.abs(nextAssets.length - current.length) + (added && currentAsset ? 1 : 0)).toBe(1);
    // A signed list has each number and each name once.
    expect(new Set(nextAssets.map(({ seal }) => seal.reservedKaId)).size).toBe(nextAssets.length);
    expect(new Set(nextAssets.map(({ assertionCoordinate }) => assertionCoordinate)).size).toBe(nextAssets.length);
    // Over its byte limit it would be refused.
    expect(() => bundleBytesOf(nextAssets)).not.toThrow();
    return { step: `${added ? '+' : '-'}${(added ? targetAsset : currentAsset!).seal.kaUal.split('/').at(-1)}`, nextAssets };
  };
  /** Every version up to the target. */
  const versions = (current: readonly Asset[], target: readonly Asset[]) => {
    const steps: string[] = [];
    let assets = current;
    let leftOut: ReadonlySet<string> = new Set();
    while (assets.length !== target.length || assets.some((asset, index) => asset !== target[index])) {
      const { step, nextAssets } = plan(assets, target, steps.length + 1, leftOut);
      steps.push(step);
      const listed = new Set(nextAssets.map(({ seal }) => seal.kaUal));
      leftOut = new Set(assets.map(({ seal }) => seal.kaUal).filter((ual) => !listed.has(ual)));
      assets = nextAssets;
    }
    return steps;
  };

  it('adds new assets first, then changes the held ones, and takes off what leaves last', async () => {
    const [one, two, three, four, five] = await Promise.all([1n, 2n, 3n, 4n, 5n].map((n) => plannerAsset(n))) as [Asset, Asset, Asset, Asset, Asset];
    const newer = await plannerAsset(2n, '2');
    const revised = { ...three, projectionBytes: new Uint8Array([99]) };
    // 1 and 4 leave, 2 has the next version, 3 was revised under its number, 5 is new.
    expect(versions([one, two, three, four], [newer, revised, five])).toEqual(['+5', '+2', '-3', '+3', '-1', '-4']);
  });

  it('has a new asset on a full catalog of expired ones after two versions', async () => {
    const expired = await Promise.all(Array.from({ length: MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1 }, (_value, index) => plannerAsset(BigInt(index + 1))));
    const steps = versions(expired, [await plannerAsset(5_000n)]);
    expect(steps.slice(0, 3)).toEqual(['-1024', '+5000', '-1']);
    expect(steps).toHaveLength(MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1 + 1);
  });

  it('takes a row off for each new asset once the catalog is full, however steadily they come', async () => {
    const leaving = await Promise.all(Array.from({ length: MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1 - 10 }, (_value, index) => plannerAsset(BigInt(index + 1))));
    const shared: Asset[] = [];
    let assets: readonly Asset[] = leaving;
    // Another asset is shared before every version.
    for (let n = 0; n < 90; n++) {
      shared.push(await plannerAsset(BigInt(5_000 + n)));
      assets = planNextRfc64CatalogExactSetV1(assets, shared, BigInt(n + 1)).nextAssets;
    }
    expect(assets).toHaveLength(MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1);
    // About ten versions fill it. After that every second one takes a row off for the next asset.
    expect(assets.filter((asset) => shared.includes(asset))).toEqual(shared.slice(0, 50));
    expect(assets.filter((asset) => leaving.includes(asset))).toHaveLength(leaving.length - 40);
  });

  it('lets a newer version and a leaving row through while a new asset comes with every version', async () => {
    const [one, two, three] = await Promise.all([1n, 2n, 3n].map((n) => plannerAsset(n))) as [Asset, Asset, Asset];
    // 1 has the next version, 2 leaves, 3 was revised under its number.
    const target: Asset[] = [await plannerAsset(1n, '2'), { ...three, projectionBytes: new Uint8Array([99]) }];
    let assets: readonly Asset[] = [one, two, three];
    const steps: string[] = [];
    for (let version = 1; version <= 14; version++) {
      target.push(await plannerAsset(BigInt(10 + version)));
      const next = plan(assets, target, version);
      steps.push(next.step);
      assets = next.nextAssets;
    }
    // The revised one is off the list for one version only.
    expect(steps).toEqual(['+11', '+12', '+13', '+1', '+14', '+15', '+16', '-2', '+17', '+18', '+19', '-3', '+3', '+20']);
  });

  it('brings a revised asset back in the next version, whatever else waits', async () => {
    const [one, two, three, four] = await Promise.all([1n, 2n, 3n, 4n].map((n) => plannerAsset(n))) as [Asset, Asset, Asset, Asset];
    const revise = (asset: Asset) => ({ ...asset, projectionBytes: new Uint8Array([99]) }) as Asset;
    const target = [one, revise(two), revise(four)];
    // 1 is new, 2 was revised as well and 3 leaves. In every place of the order 4 is back first.
    for (const version of [1, 4, 8]) expect(plan([two, three], target, version, new Set([four.seal.kaUal])).step).toBe('+4');
    // An asset that left for good has no such claim.
    expect(plan([two], target, 1, new Set([three.seal.kaUal])).step).toBe('+1');
  });

  it('takes the newer version that has waited longest first, so one asset that keeps changing holds up no other', async () => {
    const finished = async (n: bigint, version: string, at: string) => {
      const asset = await plannerAsset(n, version);
      return { ...asset, seal: { ...asset.seal, assertionFinalizedAt: at } } as Asset;
    };
    const current = await Promise.all([1n, 2n].map((n) => plannerAsset(n)));
    const target = [await finished(1n, '2', '2026-08-28T12:00:00.000Z'), await finished(2n, '2', '2026-08-28T11:00:00.000Z')];
    expect(versions(current, target)).toEqual(['+2', '+1']);
  });

  it('takes an asset off before another one gets its name', async () => {
    const [one, two, three] = await Promise.all([1n, 2n, 3n].map((n) => plannerAsset(n))) as [Asset, Asset, Asset];
    const renamed = async (n: bigint, of: Asset) => ({ ...await plannerAsset(n), assertionCoordinate: of.assertionCoordinate }) as Asset;
    // 2 left, and its name stands for 5 now; 1 leaves as well.
    expect(versions([one, two, three], [three, await renamed(5n, two)])).toEqual(['-2', '+5', '-1']);
    // Also when the catalog is full, where the last row would make way for any other asset.
    const full = await Promise.all(Array.from({ length: MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1 }, (_value, index) => plannerAsset(BigInt(index + 1))));
    const next = await renamed(5_000n, two);
    const taken = plan(full, [next], 1);
    expect([taken.step, plan(taken.nextAssets, [next], 2).step]).toEqual(['-2', '+5000']);
  });

  describe('near the byte limit of one version, which eight assets of this size reach', () => {
    const LARGE = new Uint8Array(RFC64_PUBLIC_CATALOG_EXACT_SET_BUNDLE_BYTES_MAX_V1 / 8 - 10_000);
    const large = async (...numbers: number[]) => Promise.all(numbers.map(async (n) => (
      { ...await plannerAsset(BigInt(n)), projectionBytes: LARGE }) as Asset));

    it('takes a leaving row off before it adds an asset that has no room beside it', async () => {
      expect(versions(await large(1, 2, 3, 4, 5, 6, 7, 8), await large(9)))
        .toEqual(['-1', '+9', '-2', '-3', '-4', '-5', '-6', '-7', '-8']);
    });

    it('takes the largest leaving row off, so that one version makes the room', async () => {
      const small = await Promise.all([1n, 2n, 3n].map((n) => plannerAsset(n)));
      const kept = await large(5, 6, 7, 8, 9, 10, 11);
      const [largest, added] = await large(4, 12) as [Asset, Asset];
      expect(versions([...small, largest, ...kept], [...kept, added])).toEqual(['-4', '+12', '-1', '-2', '-3']);
    });

    it('counts the whole bundles, to the last byte', async () => {
      const kept = await large(1, 2, 3, 4, 5, 6, 7, 8);
      const leaving = await plannerAsset(9n);
      const added = await plannerAsset(10n);
      const room = RFC64_PUBLIC_CATALOG_EXACT_SET_BUNDLE_BYTES_MAX_V1 - Number(bundleBytesOf([...kept, leaving])) - overheadOf(added);
      const steps = (contentBytes: number) => (
        versions([...kept, leaving], [...kept, { ...added, projectionBytes: new Uint8Array(contentBytes) }])
      );
      expect(steps(room)).toEqual(['+10', '-9']);
      expect(steps(room + 1)).toEqual(['-9', '+10']);
    });

    it('changes a row that gets smaller first when none leaves', async () => {
      const current = await large(1, 2, 3, 4, 5, 6, 7, 8);
      const [added] = await large(9) as [Asset];
      const nextVersion = await plannerAsset(3n, '2');
      const revised = await plannerAsset(3n);
      const target = (third: Asset) => [...current.slice(0, 2), third, ...current.slice(3), added];
      expect(versions(current, target(nextVersion))).toEqual(['+3', '+9']);
      expect(versions(current, target(revised))).toEqual(['-3', '+3', '+9']);
    });

    it('keeps a revised asset listed until its larger content has room', async () => {
      const small = await plannerAsset(1n);
      const [revised] = await large(1) as [Asset];
      const kept = await large(2, 3, 4, 5, 6, 7, 8);
      const [leaving] = await large(9) as [Asset];
      expect(versions([small, ...kept, leaving], [revised, ...kept])).toEqual(['-9', '-1', '+1']);
    });
  });

  // GH#3134 — a full catalog and the share-time projection, at the real cap. Only the rows that
  // must pass the target snapshot are signed; a refusal is raised from the row counts before it.
  it('keeps a full catalog in union mode when the inventory only brings a newer version', async () => {
    const current = await Promise.all(Array.from(
      { length: MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1 },
      (_value, index) => plannerAsset(BigInt(index + 1)),
    ));
    const newerVersion = Object.freeze({
      ...await plannerAsset(7n, '2'),
      projectionBytes: new Uint8Array([99]),
    }) as Asset;

    const union = planRfc64CatalogProjectionTargetV1(current, [newerVersion], 'monotonic-union');

    expect(union).toHaveLength(MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1);
    expect(union.filter((asset) => asset.seal.reservedKaId === newerVersion.seal.reservedKaId))
      .toEqual([expect.objectContaining({ projectionBytes: newerVersion.projectionBytes })]);
    // One replacement is one successor: the planner swaps the row in place.
    const next = planNextRfc64CatalogExactSetV1(current, union, 1n).nextAssets;
    expect(next).toHaveLength(MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1);
    expect(next[6]?.seal.assertionVersion).toBe('2');
  });

  it('refuses a new asset for a full catalog in union mode with the typed error', async () => {
    // Refused from the counts alone: these rows are never snapshotted, so they need no seal.
    const current = Array.from({ length: MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1 }, (_value, index) => ({
      assertionCoordinate: `asset-${index + 1}`,
      projectionBytes: new Uint8Array([1]),
      seal: { reservedKaId: String(index + 1), kaUal: `did:dkg:otp:20430/${AUTHOR}/${index + 1}` },
    })) as unknown as Asset[];
    const newAsset = await plannerAsset(5_000n);
    const newerVersion = { ...current[6]!, seal: { ...current[6]!.seal, assertionVersion: '2' } } as Asset;

    let refusal: unknown;
    try {
      planRfc64CatalogProjectionTargetV1(current, [newerVersion, newAsset], 'monotonic-union');
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(AuthorCatalogFullErrorV1);
    expect(refusal).toMatchObject({
      code: 'catalog-full',
      rowCount: MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1,
      rowCap: MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1,
      newRows: 1,
    });
    // A catalog short of its cap refuses the new rows it has no room for, and says how many.
    expect(() => planRfc64CatalogProjectionTargetV1(
      current.slice(2),
      [newAsset, { ...newAsset, seal: { ...newAsset.seal, reservedKaId: '5001' } } as Asset,
        { ...newAsset, seal: { ...newAsset.seal, reservedKaId: '5002' } } as Asset],
      'monotonic-union',
    )).toThrow(expect.objectContaining({ code: 'catalog-full', rowCount: MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1 - 2, newRows: 3 }));
  });

  it('raises the typed error when an exact-set step can free no row for a target-only asset', () => {
    const row = (kaNumber: number) => ({
      assertionCoordinate: `asset-${kaNumber}`,
      projectionBytes: new Uint8Array([1]),
      seal: {
        reservedKaId: String(kaNumber),
        kaUal: `did:dkg:otp:20430/${AUTHOR}/${kaNumber}`,
        assertionVersion: '1',
      },
    }) as unknown as Asset;
    const current = Array.from({ length: MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1 }, (_value, index) => row(index + 2));
    // Every current row is in the target, and the target adds one more.
    expect(() => planNextRfc64CatalogExactSetV1(current, [row(1), ...current], 1n))
      .toThrow(AuthorCatalogFullErrorV1);
  });
});
