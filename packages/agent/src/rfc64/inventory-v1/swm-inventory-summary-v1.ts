import {
  computeSwmAuthorInventoryScopeDigestV1,
  type Digest32V1,
  type SignedLocalSwmInventoryHead,
  type SwmAuthorInventoryHeadV1,
  type SwmAuthorInventoryScopeV1,
} from '@origintrail-official/dkg-core';

import type { SignedPagedInventoryHead } from './paged-inventory-head.js';

/** The signed head types a local share inventory can have: v1, the local V2 head above 8 MiB, and pages. */
export type SwmAuthorInventoryHeadTypeV1 =
  | 'SwmAuthorInventoryHeadV1'
  | 'SwmAuthorInventoryHeadV2'
  | 'SwmAuthorInventoryHeadV3';

/** How full one author's signed share inventory is, read from its signed head alone. */
export interface SwmAuthorInventorySummaryV1 {
  readonly scope: SwmAuthorInventoryScopeV1;
  readonly scopeDigest: Digest32V1;
  /** `flat` keeps the rows as one signed set; `paged` keeps them in signed pages. */
  readonly format: 'flat' | 'paged';
  readonly headType: SwmAuthorInventoryHeadTypeV1;
  readonly rows: number;
  readonly version: string;
  readonly headDigest: Digest32V1;
  readonly issuedAt: string;
  /** While a flat inventory moves to pages: the rows copied so far, out of all its rows. */
  readonly conversion: Readonly<{ stagedRows: number; totalRows: number }> | null;
}

/** Every inventory's size from its head alone; rows are never read. */
export interface Rfc64SwmInventorySummaryOperationsV1 {
  listSwmAuthorInventorySummariesV1(): readonly SwmAuthorInventorySummaryV1[];
}

/** The parts of a stored flat head a summary reads, as the flat persistence decodes them. */
export interface FlatSwmInventoryHeadV1 {
  readonly scope: SwmAuthorInventoryScopeV1;
  readonly head: Pick<SignedLocalSwmInventoryHead, 'objectType' | 'objectDigest'>
    & Readonly<{ payload: Pick<SwmAuthorInventoryHeadV1, 'totalRows' | 'version' | 'issuedAt'> }>;
}

/** Everything a summary reads, from one read transaction: heads and conversion checkpoints, never a row or a page. */
export interface SwmInventoryHeadsV1 {
  readonly flat: readonly FlatSwmInventoryHeadV1[];
  /** Verified paged heads only. One that fails verification is left out, as scope discovery leaves it out; its next write fails as corrupt. */
  readonly paged: readonly SignedPagedInventoryHead[];
  /** The rows each staged conversion has copied so far, by scope digest. */
  readonly conversions: ReadonlyMap<string, number>;
}

export function summarizeSwmAuthorInventoriesV1(heads: SwmInventoryHeadsV1): readonly SwmAuthorInventorySummaryV1[] {
  const summaries = new Map<string, SwmAuthorInventorySummaryV1>();
  for (const { scope, head } of heads.flat) {
    const scopeDigest = computeSwmAuthorInventoryScopeDigestV1(scope);
    const totalRows = Number(head.payload.totalRows);
    const stagedRows = heads.conversions.get(scopeDigest);
    summaries.set(scopeDigest, Object.freeze({
      scope,
      scopeDigest,
      format: 'flat' as const,
      headType: head.objectType,
      rows: totalRows,
      version: head.payload.version,
      headDigest: head.objectDigest as Digest32V1,
      issuedAt: head.payload.issuedAt,
      conversion: stagedRows === undefined ? null : Object.freeze({ stagedRows, totalRows }),
    }));
  }
  // Activation drops the flat copy; should one remain, the pages are current.
  for (const head of heads.paged) {
    const scopeDigest = head.payload.namespace as Digest32V1;
    summaries.set(scopeDigest, Object.freeze({
      scope: Object.freeze({ ...head.payload.scope }) as SwmAuthorInventoryScopeV1,
      scopeDigest,
      format: 'paged' as const,
      headType: 'SwmAuthorInventoryHeadV3' as const,
      rows: head.payload.root?.count ?? 0,
      version: head.payload.version,
      headDigest: head.objectDigest as Digest32V1,
      issuedAt: head.payload.issuedAt,
      conversion: null,
    }));
  }
  return Object.freeze([...summaries.values()]);
}
