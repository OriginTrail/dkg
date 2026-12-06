import type { StatementSync } from 'node:sqlite';
import {
  computeSwmAuthorInventoryScopeDigestV1,
  type Digest32V1,
  type SwmAuthorInventoryScopeV1,
} from '@origintrail-official/dkg-core';

import { verifyPagedInventoryHead, type SignedPagedInventoryHead } from './paged-inventory-head.js';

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

/** A stored flat head as the flat persistence decodes it. */
export interface FlatSwmInventoryHeadV1 {
  readonly scope: SwmAuthorInventoryScopeV1;
  readonly head: Readonly<{
    objectType: string;
    objectDigest: string;
    payload: Readonly<{ totalRows: string; version: string; issuedAt: string }>;
  }>;
}

export interface SwmInventorySummaryHostV1 {
  prepare(sql: string): StatementSync;
  statement<T>(operation: () => T): T;
}

const STAGED_CONVERSIONS_SQL = 'SELECT namespace, next_row FROM rfc64_swm_paged_migrations';
const PAGED_HEADS_SQL = 'SELECT namespace, head_json FROM rfc64_swm_paged_heads';

/**
 * Inside the caller's read transaction. A paged head that fails verification
 * is left out, as scope discovery leaves it out; its next write fails as corrupt.
 */
export function summarizeSwmAuthorInventoriesV1(
  host: SwmInventorySummaryHostV1,
  flatHeads: readonly FlatSwmInventoryHeadV1[],
): readonly SwmAuthorInventorySummaryV1[] {
  const staged = new Map<string, number>();
  for (const record of all(host, STAGED_CONVERSIONS_SQL)) staged.set(String(record.namespace), Number(record.next_row));
  const summaries = new Map<string, SwmAuthorInventorySummaryV1>();
  for (const { scope, head } of flatHeads) {
    const scopeDigest = computeSwmAuthorInventoryScopeDigestV1(scope);
    const totalRows = Number(head.payload.totalRows);
    const stagedRows = staged.get(scopeDigest);
    summaries.set(scopeDigest, Object.freeze({
      scope,
      scopeDigest,
      format: 'flat' as const,
      headType: head.objectType as SwmAuthorInventoryHeadTypeV1,
      rows: totalRows,
      version: head.payload.version,
      headDigest: head.objectDigest as Digest32V1,
      issuedAt: head.payload.issuedAt,
      conversion: stagedRows === undefined ? null : Object.freeze({ stagedRows, totalRows }),
    }));
  }
  // Activation drops the flat copy; should one remain, the pages are current.
  for (const record of all(host, PAGED_HEADS_SQL)) {
    const head = verifiedPagedHead(record);
    if (head === null) continue;
    const scopeDigest = record.namespace as Digest32V1;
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

function all(host: SwmInventorySummaryHostV1, sql: string): Record<string, unknown>[] {
  const query = host.prepare(sql);
  return host.statement(() => query.all() as Record<string, unknown>[]);
}

function verifiedPagedHead(record: Record<string, unknown>): SignedPagedInventoryHead | null {
  try {
    const raw = record.head_json;
    if (typeof raw !== 'string' || raw.length > 8192) return null;
    const head = JSON.parse(raw) as SignedPagedInventoryHead;
    verifyPagedInventoryHead(head, record.namespace as Digest32V1, head.payload.scope.authorAddress);
    return head;
  } catch {
    return null;
  }
}
