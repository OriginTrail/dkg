import {
  MAX_LOCAL_SWM_AUTHOR_INVENTORY_BYTES,
  MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1,
  MAX_SWM_AUTHOR_INVENTORY_ROWS_V1,
} from '@origintrail-official/dkg-core';

import { MAX_PAGED_SWM_INVENTORY_ROWS_V1 } from './inventory-v1/paged-inventory-authority.js';
import type {
  Rfc64SwmInventorySummaryOperationsV1,
  SwmAuthorInventoryHeadTypeV1,
  SwmAuthorInventorySummaryV1,
} from './inventory-v1/swm-inventory-summary-v1.js';
import { resolvePagedInventoryFromBytesV1 } from './swm-inventory-lane-writer-v1.js';

/** Which share inventories to describe: one context graph, optionally one author and one sub-graph. */
export interface ShareInventorySizeFilterV1 {
  readonly contextGraphId: string;
  readonly authorAddress?: string;
  readonly subGraphName?: string;
}

/** The limits this node applies to signed share inventories. */
export interface ShareInventorySizeLimitsV1 {
  /** Rows a flat inventory may hold. */
  readonly flatRows: number;
  /** Canonical row bytes a flat inventory may hold on this node. */
  readonly flatBytes: number;
  /** Canonical row bytes of an inventory peers receive whole; above it the node signs a local head. */
  readonly wireBytes: number;
  /** A registered private inventory moves to pages when a share would take it past this many bytes. */
  readonly pagedFromBytes: number;
  /** Rows a paged inventory may hold. */
  readonly pagedRows: number;
}

/** One author's signed share inventory in one storage lane of the graph. */
export interface ShareInventorySizeEntryV1 {
  readonly authorAddress: string;
  readonly subGraphName: string | null;
  readonly era: string;
  readonly ownershipTransitionDigest: string | null;
  readonly scopeDigest: string;
  readonly format: 'flat' | 'paged';
  readonly headType: SwmAuthorInventoryHeadTypeV1;
  readonly rows: number;
  /** `limits.flatRows` for a flat inventory, `limits.pagedRows` for a paged one. */
  readonly rowLimit: number;
  /** While a flat inventory moves to pages: the rows copied so far, out of all its rows. */
  readonly conversion: Readonly<{ stagedRows: number; totalRows: number }> | null;
  readonly version: string;
  readonly headDigest: string;
  readonly issuedAt: string;
}

export interface ShareInventorySizeViewV1 {
  readonly limits: ShareInventorySizeLimitsV1;
  readonly inventories: readonly ShareInventorySizeEntryV1[];
}

export function shareInventorySizeLimitsV1(env: NodeJS.ProcessEnv = process.env): ShareInventorySizeLimitsV1 {
  return Object.freeze({
    flatRows: MAX_SWM_AUTHOR_INVENTORY_ROWS_V1,
    flatBytes: MAX_LOCAL_SWM_AUTHOR_INVENTORY_BYTES,
    wireBytes: MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1,
    pagedFromBytes: resolvePagedInventoryFromBytesV1(env.DKG_RFC64_PAGED_INVENTORY_FROM_BYTES),
    pagedRows: MAX_PAGED_SWM_INVENTORY_ROWS_V1,
  });
}

/**
 * How full each matching share inventory is, from the signed heads alone: no
 * row is read. Null while the node's inventory store is not open.
 */
export function readShareInventorySizeV1(
  operations: Rfc64SwmInventorySummaryOperationsV1 | undefined,
  filter: ShareInventorySizeFilterV1,
  env: NodeJS.ProcessEnv = process.env,
): ShareInventorySizeViewV1 | null {
  if (operations === undefined) return null;
  const limits = shareInventorySizeLimitsV1(env);
  const author = filter.authorAddress?.toLowerCase();
  const inventories = operations.listSwmAuthorInventorySummariesV1()
    .filter(({ scope }) => scope.contextGraphId === filter.contextGraphId
      && (author === undefined || scope.authorAddress === author)
      && (filter.subGraphName === undefined || scope.subGraphName === filter.subGraphName))
    .map(summary => entry(summary, limits))
    .sort(compareEntries);
  return Object.freeze({ limits, inventories: Object.freeze(inventories) });
}

function entry(summary: SwmAuthorInventorySummaryV1, limits: ShareInventorySizeLimitsV1): ShareInventorySizeEntryV1 {
  const { scope } = summary;
  return Object.freeze({
    authorAddress: scope.authorAddress,
    subGraphName: scope.subGraphName,
    era: scope.era,
    ownershipTransitionDigest: scope.ownershipTransitionDigest,
    scopeDigest: summary.scopeDigest,
    format: summary.format,
    headType: summary.headType,
    rows: summary.rows,
    rowLimit: summary.format === 'paged' ? limits.pagedRows : limits.flatRows,
    conversion: summary.conversion,
    version: summary.version,
    headDigest: summary.headDigest,
    issuedAt: summary.issuedAt,
  });
}

function compareEntries(a: ShareInventorySizeEntryV1, b: ShareInventorySizeEntryV1): number {
  return compareText(a.authorAddress, b.authorAddress)
    || compareText(a.subGraphName ?? '', b.subGraphName ?? '')
    || compareDecimal(a.era, b.era)
    || compareText(a.scopeDigest, b.scopeDigest);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareDecimal(a: string, b: string): number {
  return a.length - b.length || compareText(a, b);
}
