// SPDX-License-Identifier: Apache-2.0
import {
  MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1,
  calculateOpaqueKaBundleByteLengthV1,
  canonicalizeCanonicalGraphScopedAuthorSealBytesV1,
} from '@origintrail-official/dkg-core';
import type { Rfc64CatalogSuccessorAssetInputV1 } from '../dkg-agent-rfc64-catalog.js';
import { compareRfc64PublicCatalogSuccessorAssetsByKaIdV1, sameRfc64SuccessorAssetV1 } from '../rfc64/public-catalog-successor-asset-v1.js';
import { RFC64_PUBLIC_CATALOG_EXACT_SET_BUNDLE_BYTES_MAX_V1 } from '../rfc64/public-catalog-native-transport-v1.js';
import { AuthorCatalogFullErrorV1 } from './author-catalog-capacity.js';

/** One planned KA delta, including the final replacement omitted by a withdrawal. */
export interface Rfc64CatalogTransitionV1 {
  readonly nextAssets: Rfc64CatalogSuccessorAssetInputV1[];
  readonly currentAsset: Rfc64CatalogSuccessorAssetInputV1 | undefined;
  readonly targetAsset: Rfc64CatalogSuccessorAssetInputV1 | undefined;
}

function transition(nextAssets: Rfc64CatalogSuccessorAssetInputV1[],
  currentAsset: Rfc64CatalogSuccessorAssetInputV1 | undefined,
  targetAsset: Rfc64CatalogSuccessorAssetInputV1 | undefined): Rfc64CatalogTransitionV1 {
  return { nextAssets, currentAsset, targetAsset };
}

type Assets = readonly Rfc64CatalogSuccessorAssetInputV1[];
const NOTHING: ReadonlySet<string> = new Set();
type Step = (current: Assets, target: Assets) => Rfc64CatalogTransitionV1 | undefined;

/**
 * The next signed version on the way from `current` to `target`; both are in KA order. A version
 * changes one KA, and each takes longer the more rows the catalog has. So what members wait for goes
 * first: assets the catalog lacks, then newer versions of those it holds, then what leaves it. While
 * an author keeps sharing there is always another new asset, so the number of the version gives the
 * others a turn: every fourth starts with the newer versions, and every eighth with what leaves.
 * What the last version took off and the target has (`leftOut`, by UAL) comes back at once: a revised
 * asset is missing from one version only, and no other gets its row meanwhile.
 *
 * The bundles of one version have a byte limit. `current` and `target` keep to it, but a new or larger
 * asset beside rows that still have to leave or to shrink may not. Then the row that frees most goes
 * first; without that the same version would be planned and refused again and again.
 */
export function planNextRfc64CatalogExactSetV1(
  current: Assets,
  target: Assets,
  version: bigint,
  leftOut: ReadonlySet<string> = NOTHING,
): Rfc64CatalogTransitionV1 {
  const next = nextStepRfc64CatalogV1(current, target, version, leftOut);
  const { nextAssets, targetAsset } = next;
  if (targetAsset === undefined) return next;
  // A revised asset is only taken off when it fits in again.
  const settled = nextAssets.includes(targetAsset) ? nextAssets : [...nextAssets, targetAsset];
  if (settled.reduce((total, asset) => total + bundleBytesOf(asset), 0n) <= BigInt(RFC64_PUBLIC_CATALOG_EXACT_SET_BUNDLE_BYTES_MAX_V1)) return next;
  return freeRfc64CatalogBytesV1(current, target) ?? next;
}

/** An asset never changes, so its length is computed once for all the versions it is in. */
const BUNDLE_BYTES_V1 = new WeakMap<Rfc64CatalogSuccessorAssetInputV1, bigint>();

function bundleBytesOf(asset: Rfc64CatalogSuccessorAssetInputV1): bigint {
  let bytes = BUNDLE_BYTES_V1.get(asset);
  if (bytes === undefined) {
    bytes = calculateOpaqueKaBundleByteLengthV1(BigInt(asset.projectionBytes.byteLength),
      BigInt(canonicalizeCanonicalGraphScopedAuthorSealBytesV1(asset.seal).byteLength));
    BUNDLE_BYTES_V1.set(asset, bytes);
  }
  return bytes;
}

/** Takes off or changes the row that frees the most bytes. */
function freeRfc64CatalogBytesV1(current: Assets, target: Assets): Rfc64CatalogTransitionV1 | undefined {
  const wanted = new Map(target.map((asset) => [asset.seal.reservedKaId, asset]));
  let most = 0n;
  let at = -1;
  current.forEach((asset, index) => {
    const replacement = wanted.get(asset.seal.reservedKaId);
    const freed = bundleBytesOf(asset) - (replacement === undefined ? 0n : bundleBytesOf(replacement));
    if (freed > most) [most, at] = [freed, index];
  });
  if (at === -1) return undefined;
  const replacement = wanted.get(current[at]!.seal.reservedKaId);
  return replacement === undefined ? withoutRow(current, at) : changeOneRfc64CatalogAssetV1(current, at, replacement);
}

function nextStepRfc64CatalogV1(current: Assets, target: Assets, version: bigint, leftOut: ReadonlySet<string>): Rfc64CatalogTransitionV1 {
  const back = leftOut.size === 0 ? undefined : target.find(({ seal }) => leftOut.has(seal.kaUal));
  if (back !== undefined && !kaIdsOf(current).has(back.seal.reservedKaId)) return addOneRfc64CatalogAssetV1(current, target, back);
  const order: readonly Step[] = version % 8n === 0n ? [takeOffRfc64CatalogAssetV1, changeRfc64CatalogAssetV1, addRfc64CatalogAssetV1]
    : version % 4n === 0n ? [changeRfc64CatalogAssetV1, addRfc64CatalogAssetV1, takeOffRfc64CatalogAssetV1]
      : [addRfc64CatalogAssetV1, changeRfc64CatalogAssetV1, takeOffRfc64CatalogAssetV1];
  for (const step of order) {
    const next = step(current, target);
    if (next !== undefined) return next;
  }
  throw new Error('RFC-64 exact-set planner was called for an already-converged target');
}

const kaIdsOf = (assets: Assets) => new Set(assets.map(({ seal }) => seal.reservedKaId));

function withoutRow(current: Assets, index: number, targetAsset?: Rfc64CatalogSuccessorAssetInputV1): Rfc64CatalogTransitionV1 {
  return transition(current.filter((_, at) => at !== index), current[index], targetAsset);
}

/** The first asset the catalog lacks. */
function addRfc64CatalogAssetV1(current: Assets, target: Assets): Rfc64CatalogTransitionV1 | undefined {
  const held = kaIdsOf(current);
  const missing = target.find(({ seal }) => !held.has(seal.reservedKaId));
  return missing && addOneRfc64CatalogAssetV1(current, target, missing);
}

/** Its name, or a full catalog, may need a row to leave before it. */
function addOneRfc64CatalogAssetV1(current: Assets, target: Assets, missing: Rfc64CatalogSuccessorAssetInputV1): Rfc64CatalogTransitionV1 {
  const wanted = kaIdsOf(target);
  // A catalog holds a name once: the asset that had this one before makes way first.
  const namesake = current.findIndex(({ assertionCoordinate, seal }) => (
    assertionCoordinate === missing.assertionCoordinate && !wanted.has(seal.reservedKaId)
  ));
  if (namesake !== -1) return withoutRow(current, namesake);
  if (current.length < MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1) {
    return transition(insertRfc64CatalogAssetV1(current, missing), undefined, missing);
  }
  for (let index = current.length - 1; index >= 0; index -= 1) {
    if (!wanted.has(current[index]!.seal.reservedKaId)) return withoutRow(current, index);
  }
  throw new AuthorCatalogFullErrorV1(current, 1);
}

/** Of the held assets that changed, the one finished first: an asset revised again and again holds up no other. */
function changeRfc64CatalogAssetV1(current: Assets, target: Assets): Rfc64CatalogTransitionV1 | undefined {
  const held = new Map(current.map((asset, index) => [asset.seal.reservedKaId, index]));
  let targetAsset: Rfc64CatalogSuccessorAssetInputV1 | undefined;
  for (const asset of target) {
    const index = held.get(asset.seal.reservedKaId);
    if (index === undefined || sameRfc64SuccessorAssetV1(current[index]!, asset)) continue;
    if (targetAsset === undefined || asset.seal.assertionFinalizedAt < targetAsset.seal.assertionFinalizedAt) targetAsset = asset;
  }
  if (targetAsset === undefined) return undefined;
  return changeOneRfc64CatalogAssetV1(current, held.get(targetAsset.seal.reservedKaId)!, targetAsset);
}

function changeOneRfc64CatalogAssetV1(current: Assets, index: number, targetAsset: Rfc64CatalogSuccessorAssetInputV1): Rfc64CatalogTransitionV1 {
  const step = BigInt(targetAsset.seal.assertionVersion) - BigInt(current[index]!.seal.assertionVersion);
  // A revised unpublished draft reuses its number; an inventory may also skip versions.
  // After target authorization, remove first and insert on the following successor.
  if (step === 0n || step > 1n) return withoutRow(current, index, targetAsset);
  const next = [...current];
  next[index] = targetAsset;
  return transition(next, current[index], targetAsset);
}

function takeOffRfc64CatalogAssetV1(current: Assets, target: Assets): Rfc64CatalogTransitionV1 | undefined {
  const wanted = kaIdsOf(target);
  const leaving = current.findIndex(({ seal }) => !wanted.has(seal.reservedKaId));
  return leaving === -1 ? undefined : withoutRow(current, leaving);
}

function insertRfc64CatalogAssetV1(
  current: readonly Rfc64CatalogSuccessorAssetInputV1[],
  asset: Rfc64CatalogSuccessorAssetInputV1,
): Rfc64CatalogSuccessorAssetInputV1[] {
  const next = [...current, asset];
  next.sort((left, right) => compareRfc64CatalogAssetsByKaIdV1(left, right));
  return next;
}

function compareRfc64CatalogAssetsByKaIdV1(
  left: Rfc64CatalogSuccessorAssetInputV1,
  right: Rfc64CatalogSuccessorAssetInputV1,
): -1 | 0 | 1 {
  return compareRfc64PublicCatalogSuccessorAssetsByKaIdV1(left, right);
}
