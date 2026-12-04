import {
  MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1,
  computeSwmAuthorInventoryScopeDigestV1,
  type Digest32V1,
} from '@origintrail-official/dkg-core';
import type { PagedSwmInventoryCapabilityV1 } from './inventory-v1/paged-inventory-authority.js';
import {
  isSwmAuthorInventoryErrorV1,
  type Rfc64SwmAuthorInventoryOperationsV1,
} from './inventory-v1/swm-author-inventory-contracts.js';
import {
  maintainRfc64SwmAuthorInventoryV1,
  removeRfc64SwmAuthorInventoryRowV1,
  Rfc64SwmAuthorInventoryProducerErrorV1,
  type MaintainRfc64SwmAuthorInventoryInputV1,
  type RemoveRfc64SwmAuthorInventoryInputV1,
} from './swm-author-inventory-producer-v1.js';

/** The authoring lane facts that pick a writer. */
export interface SwmInventoryLaneV1 {
  readonly kind: 'public' | 'private';
  readonly policySourceKind: string;
}

export interface SwmInventoryWriteResultV1<TStatus extends string> {
  readonly status: TStatus;
  readonly attempts: number;
  readonly headObjectDigest: Digest32V1 | null;
}

/**
 * Registered private inventories move to pages once their canonical rows would
 * exceed this many bytes: `DKG_RFC64_PAGED_INVENTORY_FROM_BYTES`, by default and
 * at most the 8 MiB a v1 head holds. A lower value is for tests; once a node has
 * moved an inventory to pages, it can no longer roll back to a release that
 * cannot read them.
 */
export function resolvePagedInventoryFromBytesV1(raw: string | undefined): number {
  const value = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw.trim());
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1
    ? value : MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1;
}

/** Only registered private graphs keep every row, so only they page. */
function pagedWriter(
  store: Rfc64SwmAuthorInventoryOperationsV1, lane: SwmInventoryLaneV1,
): PagedSwmInventoryCapabilityV1 | undefined {
  return lane.kind === 'private' && lane.policySourceKind === 'finalized-chain' ? store.pagedInventory : undefined;
}

function pagedState(paged: PagedSwmInventoryCapabilityV1, scope: MaintainRfc64SwmAuthorInventoryInputV1['scope']) {
  return paged.state(computeSwmAuthorInventoryScopeDigestV1(scope), scope.authorAddress);
}

/** The flat writer refused because this inventory needs, or already has, pages. */
function routesToPages(cause: unknown): boolean {
  return (cause instanceof Rfc64SwmAuthorInventoryProducerErrorV1 && cause.code === 'swm-inventory-producer-paging-required')
    || isSwmAuthorInventoryErrorV1(cause, 'swm-inventory-paged-authority');
}

async function pagedUpsert(
  paged: PagedSwmInventoryCapabilityV1, input: MaintainRfc64SwmAuthorInventoryInputV1,
): Promise<SwmInventoryWriteResultV1<'applied' | 'existing'> & { headObjectDigest: Digest32V1 }> {
  const result = await paged.maintain(input);
  if (result.status === 'absent' || result.headObjectDigest === null) throw new Error('paged inventory upsert returned no head');
  return { status: result.status, attempts: result.attempts, headObjectDigest: result.headObjectDigest };
}

async function pagedRemoval(
  paged: PagedSwmInventoryCapabilityV1, input: RemoveRfc64SwmAuthorInventoryInputV1,
): Promise<SwmInventoryWriteResultV1<'applied' | 'absent'>> {
  const result = await paged.remove(input);
  if (result.status === 'existing') throw new Error('paged inventory removal returned an upsert outcome');
  return { status: result.status, attempts: result.attempts, headObjectDigest: result.headObjectDigest };
}

/**
 * One share's inventory upsert. Registered private lanes keep the flat v1 head
 * until the next set would outgrow it, then convert to pages once.
 */
export async function maintainLaneSwmInventoryV1(
  store: Rfc64SwmAuthorInventoryOperationsV1,
  lane: SwmInventoryLaneV1,
  input: MaintainRfc64SwmAuthorInventoryInputV1,
): Promise<SwmInventoryWriteResultV1<'applied' | 'existing'> & { headObjectDigest: Digest32V1 }> {
  const paged = pagedWriter(store, lane);
  if (paged && pagedState(paged, input.scope) !== 'none') return pagedUpsert(paged, input);
  try {
    const result = await maintainRfc64SwmAuthorInventoryV1(store, paged
      ? { ...input, pageAboveBytes: resolvePagedInventoryFromBytesV1(process.env.DKG_RFC64_PAGED_INVENTORY_FROM_BYTES) }
      : input);
    return { status: result.status, attempts: result.attempts, headObjectDigest: result.snapshot.head.objectDigest as Digest32V1 };
  } catch (cause) {
    if (paged && routesToPages(cause)) return pagedUpsert(paged, input);
    throw cause;
  }
}

/** One confirmed asset's exact removal, from whichever inventory holds it. */
export async function removeLaneSwmInventoryV1(
  store: Rfc64SwmAuthorInventoryOperationsV1,
  lane: SwmInventoryLaneV1,
  input: RemoveRfc64SwmAuthorInventoryInputV1,
): Promise<SwmInventoryWriteResultV1<'applied' | 'absent'>> {
  const paged = pagedWriter(store, lane);
  if (paged && pagedState(paged, input.scope) !== 'none') return pagedRemoval(paged, input);
  try {
    const result = await removeRfc64SwmAuthorInventoryRowV1(store, input);
    return { status: result.status, attempts: result.attempts, headObjectDigest: (result.snapshot?.head.objectDigest as Digest32V1 | undefined) ?? null };
  } catch (cause) {
    if (paged && routesToPages(cause)) return pagedRemoval(paged, input);
    throw cause;
  }
}
