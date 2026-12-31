import { mapWithConcurrencyAbortAndDrain } from '../map-with-concurrency.js';
// SPDX-License-Identifier: Apache-2.0

/**
 * Dormant R1.1 boundary between the signed SWM author inventory and catalog
 * production. It authenticates one exact inventory snapshot, resolves every
 * row to immutable projection/seal input, and refuses any cross-layer drift
 * before a catalog successor can be staged.
 *
 * This module does not schedule ordinary SHARE work, switch a semantic head,
 * announce availability, or claim receiver convergence.
 */

import {
  MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1,
  assertLocalSwmInventoryBinding,
  canonicalizeCanonicalGraphScopedAuthorSealV1,
  encodeSignedLocalSwmInventoryHead,
  computeCanonicalGraphScopedAuthorSealDigestV1,
  computeKaProjectionDigestV1,
  deriveSwmAuthorInventoryScopeFromHeadV1,
  parseCanonicalGraphScopedAuthorSealV1,
  parseSignedLocalSwmInventoryHead,
  snapshotLocalSwmInventoryRows,
  type AuthorCatalogScopeV1,
  type SwmAuthorInventoryRowV1,
  type SwmAuthorInventoryScopeV1,
  type LocalSwmInventorySnapshot,
} from '@origintrail-official/dkg-core';
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';

import type { Rfc64PublicCatalogSuccessorAssetInputV1 } from
  './public-catalog-successor-producer-v1.js';
import {
  assertExactFieldSetV1,
  snapshotPlainDataRecordV1,
} from './inventory-v1/exact-record.js';

import type { PagedCatalogEvidence } from './inventory-v1/swm-author-inventory-contracts.js';
import { parsePagedInventoryHead } from './inventory-v1/paged-inventory-head.js';
import { verifyPagedCatalogRows } from './inventory-v1/paged-inventory.js';

export const RFC64_SWM_INVENTORY_CATALOG_TARGET_MAX_ROWS_V1 =
  MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1;

/** Bound read-only projection resolution so a large author lane does not serialize N store reads. */
const RFC64_SWM_INVENTORY_CATALOG_RESOLVE_CONCURRENCY_V1 = 8;

/** A usable caller width, never wider than the bound above. */
function resolveConcurrencyV1(requested: number | undefined): number {
  return Number.isSafeInteger(requested) && (requested as number) >= 1
    ? Math.min(requested as number, RFC64_SWM_INVENTORY_CATALOG_RESOLVE_CONCURRENCY_V1)
    : RFC64_SWM_INVENTORY_CATALOG_RESOLVE_CONCURRENCY_V1;
}

export type Rfc64SwmInventoryCatalogReconcilerErrorCodeV1 =
  | 'swm-catalog-reconcile-input'
  | 'swm-catalog-reconcile-signature'
  | 'swm-catalog-reconcile-capacity'
  | 'swm-catalog-reconcile-resolution'
  | 'swm-catalog-reconcile-binding';

export class Rfc64SwmInventoryCatalogReconcilerErrorV1 extends Error {
  constructor(
    readonly code: Rfc64SwmInventoryCatalogReconcilerErrorCodeV1,
    message: string,
    options: ErrorOptions = {},
    /** With `swm-catalog-reconcile-capacity`: how many rows the inventory has for the catalog. */
    readonly rowCount?: number,
    /** Rows of expired shares went, more follow in the next attempt, and the catalog has refused nothing. */
    readonly sweepGoesOn = false,
  ) {
    super(`[${code}] ${message}`, options);
    this.name = 'Rfc64SwmInventoryCatalogReconcilerErrorV1';
  }
}

/** Which assets come first when a catalog has too few rows, by their UAL. */
export interface Rfc64ListedKaUalsV1 {
  readonly listed: ReadonlySet<string>;
  /** What the last version took off: a listed asset that is being revised is among them. */
  readonly leftOut: ReadonlySet<string>;
  /** Chosen for the catalog before, by a projection that is not finished. */
  readonly claimed: ReadonlySet<string>;
  /** Could not be listed the last time: these get a free row after the others. */
  readonly last?: ReadonlySet<string>;
}

export interface PrepareRfc64SwmInventoryCatalogTargetInputV1 {
  readonly snapshot: LocalSwmInventorySnapshot | PagedCatalogEvidence;
  readonly signal?: AbortSignal;
  /**
   * Most rows resolved at once, at most 8 (the default). A caller whose
   * resolver reads through an admission lane passes what that lane admits at
   * once: a wider fan-out queues its surplus reads behind their own siblings.
   */
  readonly resolveConcurrency?: number;
  /**
   * The assets the author's catalog holds now, for a catalog that may leave shares waiting. An
   * inventory with more shares than a catalog has rows is refused without it. With it the catalog
   * keeps every asset it holds that the author still shares, whatever is shared later. Its free
   * rows go to what the last version took off, then to what an unfinished projection has chosen, and
   * then to the shares that have waited longest.
   */
  readonly listedKaUals?: () => Promise<Rfc64ListedKaUalsV1>;
  /**
   * Whether a failed read shows that the share itself is damaged. With it such a share is left out
   * and the others are prepared; any other failure still rejects. Without it every failure does.
   */
  readonly isShareFault?: (failure: unknown) => boolean;
  /** Resolve the exact durable shared projection and seal named by one signed row. */
  readonly resolveAsset: (
    row: Readonly<SwmAuthorInventoryRowV1>,
    signal: AbortSignal,
  ) => Promise<Rfc64PublicCatalogSuccessorAssetInputV1>;
}

export interface PreparedRfc64SwmInventoryCatalogTargetV1 {
  readonly inventoryHeadObjectDigest: string;
  readonly inventoryScope: Readonly<SwmAuthorInventoryScopeV1>;
  readonly catalogScope: Readonly<AuthorCatalogScopeV1>;
  /** Canonical inventory order, which is also mathematical packed-KA order. */
  readonly assets: readonly Readonly<Rfc64PublicCatalogSuccessorAssetInputV1>[];
  /** The assets of the shares the catalog has no row for yet. */
  readonly waiting: readonly string[];
  /** Rows whose share is damaged, each with the failure that shows it. */
  readonly damaged: readonly Readonly<{ row: Readonly<SwmAuthorInventoryRowV1>; failure: unknown }>[];
}

/**
 * Authenticate and detach one signed exact SWM inventory before resolving any
 * payload. Every resolved asset is then rebound to its signed row. A resolver
 * cannot substitute a different version, projection, seal, author, or KA.
 */
export async function prepareRfc64SwmInventoryCatalogTargetV1(
  input: PrepareRfc64SwmInventoryCatalogTargetInputV1,
): Promise<PreparedRfc64SwmInventoryCatalogTargetV1> {
  const { rows, inventoryScope, inventoryHeadObjectDigest } = await authenticateCatalogSnapshot(
    input?.snapshot, input?.listedKaUals !== undefined,
  );
  if (typeof input?.resolveAsset !== 'function') {
    fail('swm-catalog-reconcile-input', 'resolveAsset must be a function');
  }
  const catalogScope = Object.freeze({
    ...inventoryScope,
    bucketCount: '1',
  }) as AuthorCatalogScopeV1;
  const listable = listableSwmInventoryRowsV1(rows);
  const fill = listable.length <= RFC64_SWM_INVENTORY_CATALOG_TARGET_MAX_ROWS_V1 || input.listedKaUals === undefined
    ? undefined : await input.listedKaUals();
  const read = new Map<Readonly<SwmAuthorInventoryRowV1>, Rfc64PublicCatalogSuccessorAssetInputV1>();
  const damaged = new Map<Readonly<SwmAuthorInventoryRowV1>, unknown>();
  const untried = (rows: readonly Readonly<SwmAuthorInventoryRowV1>[]) => rows.filter((row) => !read.has(row) && !damaged.has(row));
  let next = fill === undefined ? listable : fillCatalogRows(listable, fill);
  while (next.length > 0) {
    await mapWithConcurrencyAbortAndDrain(
      next,
      resolveConcurrencyV1(input.resolveConcurrency),
      async (row, _index, signal) => {
        try {
          read.set(row, await resolveRow(input, row, signal));
        } catch (first) {
          if (signal.aborted || input.isShareFault?.(first) !== true) throw first;
          // An answer that was cut short looks like damage, too: only a second one like it counts.
          try {
            read.set(row, await resolveRow(input, row, signal));
          } catch (failure) {
            if (signal.aborted || !input.isShareFault(failure)) throw failure;
            damaged.set(row, failure);
          }
        }
      },
      input.signal,
    );
    // The row of a damaged share that is not on the list goes to a share that waits.
    next = fill === undefined ? [] : untried(fillCatalogRows(
      listable.filter((row) => !damaged.has(row) || fill.listed.has(row.kaUal)), fill,
    ));
  }

  return Object.freeze({
    inventoryHeadObjectDigest,
    inventoryScope,
    catalogScope,
    assets: Object.freeze(listable.flatMap((row) => read.get(row) ?? [])),
    waiting: Object.freeze(untried(listable).map(({ kaUal }) => kaUal)),
    damaged: Object.freeze([...damaged].map(([row, failure]) => Object.freeze({ row, failure }))),
  });
}

/** The asset one signed row names, checked against that row. */
async function resolveRow(
  input: Pick<PrepareRfc64SwmInventoryCatalogTargetInputV1, 'resolveAsset'>,
  row: Readonly<SwmAuthorInventoryRowV1>,
  signal: AbortSignal,
): Promise<Rfc64PublicCatalogSuccessorAssetInputV1> {
  let resolved: Rfc64PublicCatalogSuccessorAssetInputV1;
  try {
    signal.throwIfAborted();
    resolved = await input.resolveAsset(row, signal);
    signal.throwIfAborted();
  } catch (cause) {
    fail(
      'swm-catalog-reconcile-resolution',
      `durable catalog asset could not be resolved for ${row.kaUal}`,
      cause,
    );
  }
  const asset = snapshotAsset(resolved);
  assertAssetBindsInventoryRow(asset, row);
  return asset;
}

/** The rows of a snapshot, flat or in pages, with the digest of the head that signs them. */
export function catalogSnapshotRowsV1(source: PrepareRfc64SwmInventoryCatalogTargetInputV1['snapshot']): Readonly<{
  head: Readonly<{ objectDigest: string }>;
  rows: readonly Readonly<SwmAuthorInventoryRowV1>[];
}> {
  if (!('pages' in source)) return source;
  const { objectDigest, payload } = parsePagedInventoryHead(source.head);
  return { head: { objectDigest }, rows: verifyPagedCatalogRows(payload.namespace, payload.root, source.pages) };
}

/**
 * A catalog carries public content and has no form for a share without any. Such a row is left out,
 * so that the author's other shares are still listed, and it takes no row of the catalog either.
 */
export function listableSwmInventoryRowsV1(rows: readonly Readonly<SwmAuthorInventoryRowV1>[]): readonly Readonly<SwmAuthorInventoryRowV1>[] {
  return rows.filter((row) => row.publicTripleCount !== '0');
}

/**
 * Members drop their copy of an asset that leaves the catalog, so the rows it holds stay first, then
 * those being revised, whose place no older share may take. What is free goes to the oldest of the
 * others, in inventory order where two were shared at one time.
 */
function fillCatalogRows(
  listable: readonly Readonly<SwmAuthorInventoryRowV1>[],
  { listed, leftOut, claimed, last }: Rfc64ListedKaUalsV1,
): readonly Readonly<SwmAuthorInventoryRowV1>[] {
  const chosen = new Set(listable.filter(({ kaUal }) => listed.has(kaUal)));
  const claim = ({ kaUal }: Readonly<SwmAuthorInventoryRowV1>) => (
    leftOut.has(kaUal) ? 2 : last?.has(kaUal) ? -1 : claimed.has(kaUal) ? 1 : 0
  );
  const waiting = listable.filter((row) => !chosen.has(row)).sort((left, right) => (
    claim(right) - claim(left) || Number(BigInt(left.sharedAt) - BigInt(right.sharedAt))
  ));
  for (const row of waiting.slice(0, RFC64_SWM_INVENTORY_CATALOG_TARGET_MAX_ROWS_V1 - chosen.size)) chosen.add(row);
  return listable.filter((row) => chosen.has(row));
}

export function catalogCapacityErrorV1(count: number, sweepGoesOn = false): Rfc64SwmInventoryCatalogReconcilerErrorV1 {
  return new Rfc64SwmInventoryCatalogReconcilerErrorV1('swm-catalog-reconcile-capacity',
    `bounded R1.1 catalog target exceeds ${RFC64_SWM_INVENTORY_CATALOG_TARGET_MAX_ROWS_V1} rows`, {}, count, sweepGoesOn);
}

function checkCatalogCapacity(count: number): void {
  if (count > RFC64_SWM_INVENTORY_CATALOG_TARGET_MAX_ROWS_V1) throw catalogCapacityErrorV1(count);
}

async function authenticateCatalogSnapshot(source: PrepareRfc64SwmInventoryCatalogTargetInputV1['snapshot'], sharesMayWait: boolean) {
  if (source && typeof source === 'object' && 'pages' in source) {
    const head = parsePagedInventoryHead(source.head);
    const { pages } = source;
    // The pages of a larger inventory are not read, so here every row counts.
    checkCatalogCapacity(head.payload.root?.count ?? 0);
    return {
      rows: verifyPagedCatalogRows(head.payload.namespace, head.payload.root, pages),
      inventoryScope: Object.freeze({ ...head.payload.scope }),
      inventoryHeadObjectDigest: head.objectDigest,
    };
  }
  const { head, rows } = snapshotInventory(source);
  if (!sharesMayWait) checkCatalogCapacity(listableSwmInventoryRowsV1(rows).length);
  try {
    await verifyControlEnvelopeIssuerSignatureV1(head);
  } catch (cause) {
    fail('swm-catalog-reconcile-signature', 'SWM inventory head issuer signature is invalid', cause);
  }
  return {
    rows,
    inventoryScope: Object.freeze(deriveSwmAuthorInventoryScopeFromHeadV1(head.payload)),
    inventoryHeadObjectDigest: head.objectDigest,
  };
}

function snapshotInventory(input: unknown): LocalSwmInventorySnapshot {
  try {
    const record = snapshotPlainDataRecordV1(input, 'R1.1 SWM inventory snapshot');
    assertExactFieldSetV1(
      record,
      ['head', 'rows'],
      'R1.1 SWM inventory snapshot',
    );
    const head = parseSignedLocalSwmInventoryHead(
      encodeSignedLocalSwmInventoryHead(record.head as never),
    );
    const rows = snapshotLocalSwmInventoryRows(record.rows as LocalSwmInventorySnapshot['rows']);
    const snapshot = Object.freeze({ head, rows });
    assertLocalSwmInventoryBinding(snapshot);
    return snapshot;
  } catch (cause) {
    fail(
      'swm-catalog-reconcile-input',
      'SWM inventory snapshot is not canonical or internally bound',
      cause,
    );
  }
}

function snapshotAsset(input: unknown): Rfc64PublicCatalogSuccessorAssetInputV1 {
  try {
    const record = snapshotPlainDataRecordV1(input, 'R1.1 catalog successor asset');
    assertExactFieldSetV1(
      record,
      ['assertionCoordinate', 'projectionBytes', 'seal'],
      'R1.1 catalog successor asset',
    );
    if (!(record.projectionBytes instanceof Uint8Array)) {
      throw new TypeError('projectionBytes must be a Uint8Array');
    }
    const seal = parseCanonicalGraphScopedAuthorSealV1(
      canonicalizeCanonicalGraphScopedAuthorSealV1(record.seal as never),
    );
    return Object.freeze({
      assertionCoordinate: record.assertionCoordinate as never,
      projectionBytes: new Uint8Array(record.projectionBytes),
      seal,
    });
  } catch (cause) {
    fail(
      'swm-catalog-reconcile-resolution',
      'resolved catalog asset is not one canonical immutable snapshot',
      cause,
    );
  }
}

function assertAssetBindsInventoryRow(
  asset: Readonly<Rfc64PublicCatalogSuccessorAssetInputV1>,
  row: Readonly<SwmAuthorInventoryRowV1>,
): void {
  try {
    if (asset.assertionCoordinate !== row.assertionCoordinate) {
      throw new Error('assertionCoordinate differs');
    }
    if (asset.seal.assertionVersion !== row.assertionVersion) {
      throw new Error('assertionVersion differs');
    }
    if (asset.seal.kaUal !== row.kaUal) throw new Error('kaUal differs');
    if (asset.seal.publicTripleCount !== row.publicTripleCount) {
      throw new Error('publicTripleCount differs');
    }
    if (asset.seal.privateTripleCount !== row.privateTripleCount) {
      throw new Error('privateTripleCount differs');
    }
    if (computeKaProjectionDigestV1(asset.projectionBytes) !== row.projectionDigest) {
      throw new Error('projectionDigest differs');
    }
    if (computeCanonicalGraphScopedAuthorSealDigestV1(asset.seal) !== row.sealDigest) {
      throw new Error('sealDigest differs');
    }
  } catch (cause) {
    fail(
      'swm-catalog-reconcile-binding',
      `resolved catalog asset differs from signed SWM inventory row ${row.kaUal}`,
      cause,
    );
  }
}

function fail(
  code: Rfc64SwmInventoryCatalogReconcilerErrorCodeV1,
  message: string,
  cause?: unknown,
): never {
  throw new Rfc64SwmInventoryCatalogReconcilerErrorV1(
    code,
    message,
    cause === undefined ? {} : { cause },
  );
}
