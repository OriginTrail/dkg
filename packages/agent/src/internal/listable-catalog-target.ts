// SPDX-License-Identifier: Apache-2.0
import type { AuthorCatalogScopeV1, CatalogSealDeploymentProfileV1 } from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';

import type { Rfc64CatalogSuccessorAssetInputV1 } from '../dkg-agent-rfc64-catalog.js';
import { throwIfRfc64AbortedV1 } from '../rfc64/abort-v1.js';
import {
  RFC64_PUBLIC_CATALOG_BUNDLE_FETCH_RESPONSE_MAX_BYTES_V1,
  RFC64_PUBLIC_CATALOG_EXACT_SET_BUNDLE_BYTES_MAX_V1,
} from '../rfc64/public-catalog-native-transport-v1.js';
import {
  compareRfc64PublicCatalogSuccessorAssetsByKaIdV1,
  sameRfc64SuccessorAssetV1,
} from '../rfc64/public-catalog-successor-asset-v1.js';
import { validateRfc64CatalogTargetAssetsV1 } from '../rfc64/public-catalog-successor-producer-v1.js';
import { conflictingCatalogAssetsV1 } from './catalog-asset-revision.js';
import { bundleBytesOf } from './catalog-exact-set-plan.js';
import type { UnlistableShareV1 } from './unlistable-shares.js';
import type { Rfc64VerifiedCatalogRowsV1 } from './verified-catalog-rows.js';

type Asset = Rfc64CatalogSuccessorAssetInputV1;

export interface ListableCatalogTargetV1 {
  /** In KA order. */
  readonly target: readonly Asset[];
  /** Assets that can't be listed. The row of one that the catalog holds stays. */
  readonly refused: readonly UnlistableShareV1[];
  /** Assets that have no room within the byte limit of one version. They wait. */
  readonly noRoom: readonly string[];
}

/**
 * What of `requested` the catalog that holds `current` can take. It is asked while the catalog can't
 * change. An asset that is refused, and one whose share the author's node can't read (`damaged`, by
 * UAL), keeps the row the catalog holds, whichever of the author's nodes signed it. A failed read of
 * the store rejects.
 */
export async function listableCatalogTargetV1(input: Readonly<{
  store: TripleStore;
  scope: AuthorCatalogScopeV1;
  deployment: CatalogSealDeploymentProfileV1;
  current: readonly Asset[];
  requested: readonly Asset[];
  damaged: ReadonlySet<string>;
  verifiedRows?: Rfc64VerifiedCatalogRowsV1;
  /** By UAL: what the last version took off. A revised asset is missing from one version only, so its room is kept. */
  returning?: () => Promise<ReadonlySet<string>>;
  signal?: AbortSignal;
}>, earlier: ReadonlyMap<Asset, UnlistableShareV1> = new Map()): Promise<ListableCatalogTargetV1> {
  const { store, scope, deployment, current, signal, verifiedRows } = input;
  const heldById = new Map(current.map((asset) => [asset.seal.reservedKaId, asset]));
  const refused = new Map(earlier);
  const noRoom = new Set<Asset>();
  const refuse = (asset: Asset, reason: UnlistableShareV1['reason']) => refused.set(asset, { kaUal: asset.seal.kaUal, reason });
  const requestedIds = new Set(input.requested.map(({ seal }) => seal.reservedKaId));
  const kept = current.filter(({ seal }) => !requestedIds.has(seal.reservedKaId) && input.damaged.has(seal.kaUal));

  const changes: Readonly<{ held: Asset | undefined; asset: Asset }>[] = [];
  // An unchanged asset is the catalog's own from here on, so nothing compares its content again.
  const requested = input.requested.map((asset) => {
    const held = heldById.get(asset.seal.reservedKaId);
    if (held !== undefined && sameRfc64SuccessorAssetV1(held, asset)) return held;
    changes.push({ held, asset });
    return asset;
  });
  // Every row that stays counts as it is; then the newer versions, then the assets the last version took off,
  // then new assets, the oldest first. Only an asset without a row can have been taken off.
  const returning = changes.some(({ held }) => held === undefined) ? await input.returning?.() : undefined;
  const limit = BigInt(RFC64_PUBLIC_CATALOG_EXACT_SET_BUNDLE_BYTES_MAX_V1);
  let bytes = (changes.length === 0 ? [] : [...kept, ...current.filter(({ seal }) => requestedIds.has(seal.reservedKaId))])
    .reduce((total, asset) => total + bundleBytesOf(asset), 0n);
  const turn = ({ held, asset }: (typeof changes)[number]) => held !== undefined ? 0 : returning?.has(asset.seal.kaUal) ? 1 : 2;
  const byAge = changes.filter(({ asset }) => !refused.has(asset)).sort((left, right) => turn(left) - turn(right)
    || Date.parse(left.asset.seal.assertionFinalizedAt) - Date.parse(right.asset.seal.assertionFinalizedAt));
  for (const { held, asset } of byAge) {
    const size = bundleBytesOf(asset);
    const more = size - (held === undefined ? 0n : bundleBytesOf(held));
    if (size > BigInt(RFC64_PUBLIC_CATALOG_BUNDLE_FETCH_RESPONSE_MAX_BYTES_V1)) refuse(asset, 'too-large');
    else if (bytes + more > limit) noRoom.add(asset);
    else bytes += more;
  }

  const refusedBeforeChecks = refused.size;
  const leftOut = (asset: Asset) => refused.has(asset) || noRoom.has(asset);
  const target = () => {
    const taken = requested.filter((asset) => !leftOut(asset));
    const names = new Set(taken.map(({ assertionCoordinate }) => assertionCoordinate));
    const stays = [...kept, ...changes.flatMap(({ held, asset }) => held !== undefined && leftOut(asset) ? [held] : [])];
    // A catalog holds a name once, and the asset that has it now is the one its author means.
    return [...taken, ...stays.filter(({ assertionCoordinate }) => !names.has(assertionCoordinate))]
      .sort(compareRfc64PublicCatalogSuccessorAssetsByKaIdV1);
  };
  const validate = (assets: readonly Asset[]) => validateRfc64CatalogTargetAssetsV1(assets, scope, deployment, signal, verifiedRows);
  if (changes.length > 0) {
    try {
      await validate(target());
    } catch (failure) {
      // These checks read nothing. One at a time they tell which assets fail them.
      for (const { asset } of changes) {
        if (leftOut(asset)) continue;
        try { await validate([asset]); } catch { throwIfRfc64AbortedV1(signal); refuse(asset, 'invalid'); }
      }
      throwIfRfc64AbortedV1(signal);
      if (![...refused.values()].some(({ reason }) => reason === 'invalid')) throw failure;
      await validate(target());
    }
  }
  for (const asset of await conflictingCatalogAssetsV1(store, scope, changes.filter(({ asset }) => !leftOut(asset)), signal)) {
    refuse(asset, 'version-conflict');
  }
  // What the checks refused needs no room: it is given out again, without them, to the assets that wait.
  if (noRoom.size > 0 && refused.size > refusedBeforeChecks) return listableCatalogTargetV1(input, refused);
  return Object.freeze({
    target: Object.freeze(target()),
    refused: Object.freeze([...refused.values()]),
    noRoom: Object.freeze([...noRoom].map(({ seal }) => seal.kaUal)),
  });
}
