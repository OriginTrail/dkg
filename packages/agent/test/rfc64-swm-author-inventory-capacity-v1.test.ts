import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';

import {
  SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1,
  MAX_LOCAL_SWM_AUTHOR_INVENTORY_BYTES,
  MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1,
  LOCAL_SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V2,
  assertLocalSwmInventoryBinding,
  computeSwmAuthorInventoryScopeDigestV1,
  type EvmAddressV1,
  type SwmAuthorInventoryRowV1,
  type SwmAuthorInventoryScopeV1,
  type TimestampMsV1,
} from '@origintrail-official/dkg-core';
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';

import { paddedInventoryRows } from '../../../scripts/testing/swm-inventory-capacity.js';
import { openInventoryV1, type Rfc64InventoryV1Foundation } from '../src/rfc64/inventory-v1/index.js';
import {
  maintainRfc64SwmAuthorInventoryV1,
  mergeRfc64SwmAuthorInventoryRowsV1,
  removeRfc64SwmAuthorInventoryRowV1,
  type MaintainRfc64SwmAuthorInventoryInputV1,
  type MergeRfc64SwmAuthorInventoryRowsInputV1,
} from '../src/rfc64/swm-author-inventory-producer-v1.js';

// These cases fill an inventory to the 8 MiB wire limit and the 64 MiB local
// limit. On CI runners they take minutes, so they live in their own file and
// the agent shard plan weighs it with a reviewed estimate
// (scripts/ci/timings/agent.json, estimatedBodyWeightsMs).
const SIZE_LIMIT_TEST_TIMEOUT_MS = 300_000;

const wallet = new ethers.Wallet(`0x${'31'.repeat(32)}`);
const AUTHOR = wallet.address.toLowerCase() as EvmAddressV1;
const SCOPE = Object.freeze({
  networkId: 'otp:20430',
  contextGraphId: 'public-swm-producer-fixture',
  governanceChainId: '20430',
  governanceContractAddress: '0x2222222222222222222222222222222222222222',
  ownershipTransitionDigest: null,
  subGraphName: null,
  authorAddress: AUTHOR,
  era: '0',
}) as SwmAuthorInventoryScopeV1;
const SCOPE_DIGEST = computeSwmAuthorInventoryScopeDigestV1(SCOPE);
const ROW_A = row('7', 'draft-a', 'share-a', '11', '22');
const ROW_B = row('8', 'draft-b', 'share-b', '33', '44');
const ROW_A_V2 = Object.freeze({
  ...ROW_A,
  assertionCoordinate: 'draft-a-v2',
  assertionVersion: '2',
  shareOperationId: 'share-a-v2',
  projectionDigest: `0x${'77'.repeat(32)}`,
  sealDigest: `0x${'88'.repeat(32)}`,
}) as SwmAuthorInventoryRowV1;
const directories: string[] = [];
const foundations: Rfc64InventoryV1Foundation[] = [];

afterEach(() => {
  for (const foundation of foundations.splice(0)) foundation.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('RFC-64 SWM author inventory producer at the size limits', () => {
  it('crosses the wire limit by single upsert and binds VM-confirmed removals after reopening', async () => {
    const writer = await createInventory();
    const signer = { issuer: AUTHOR, signDigest: vi.fn((digest: `0x${string}`) => wallet.signMessage(digest)) };
    const rows = paddedInventoryRows(ROW_A, MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1 - 1, 10_000);
    const initial = await mergeRfc64SwmAuthorInventoryRowsV1(writer, exactMergeInput(rows, signer.signDigest));
    expect(initial.snapshot.head.objectType).toBe(SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1);
    const crossing = await maintainRfc64SwmAuthorInventoryV1(writer, { ...input(ROW_A), signer });
    expect(crossing.status).toBe('applied');
    expect(crossing.snapshot.head.objectType).toBe(LOCAL_SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V2);
    expect(crossing.snapshot.head.payload.previousHeadDigest).toBe(initial.snapshot.head.objectDigest);
    await verifyControlEnvelopeIssuerSignatureV1(crossing.snapshot.head);
    writer.close();

    const reopened = await openInventoryV1(directories[0]!);
    foundations.push(reopened);
    const replay = await maintainRfc64SwmAuthorInventoryV1(reopened, { ...input(ROW_A), signer });
    expect(replay.status).toBe('existing');
    expect(replay.snapshot.head.objectDigest).toBe(crossing.snapshot.head.objectDigest);
    const added = await maintainRfc64SwmAuthorInventoryV1(reopened, { ...input(ROW_B), signer });
    expect(added.snapshot.head.payload.previousHeadDigest).toBe(crossing.snapshot.head.objectDigest);

    await verifyControlEnvelopeIssuerSignatureV1(added.snapshot.head);
    const revised = await maintainRfc64SwmAuthorInventoryV1(reopened, { ...input(ROW_A_V2), signer });
    expect(revised.snapshot.head.payload.previousHeadDigest).toBe(added.snapshot.head.objectDigest);
    assertLocalSwmInventoryBinding(revised.snapshot);
    await verifyControlEnvelopeIssuerSignatureV1(revised.snapshot.head);

    const remove = (row: SwmAuthorInventoryRowV1) => removeRfc64SwmAuthorInventoryRowV1(reopened, {
      scope: SCOPE, expectedRow: exactRemovalIdentity(row), issuedAt: input(row).issuedAt, signer,
    });
    const stale = await remove(ROW_A);
    expect(stale.status).toBe('absent');
    expect(stale.snapshot!.head.objectDigest).toBe(revised.snapshot.head.objectDigest);
    const removed = await remove(ROW_A_V2);
    expect(removed.status).toBe('applied');
    expect(removed.snapshot!.head.objectType).toBe(LOCAL_SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V2);
    expect(removed.snapshot!.head.payload.previousHeadDigest).toBe(revised.snapshot.head.objectDigest);
    await verifyControlEnvelopeIssuerSignatureV1(removed.snapshot!.head);
    assertLocalSwmInventoryBinding(removed.snapshot!);
    const duplicate = await remove(ROW_A_V2);
    expect(duplicate.status).toBe('absent');
    expect(duplicate.snapshot!.head.objectDigest).toBe(removed.snapshot!.head.objectDigest);

    const below = await remove(ROW_B);
    expect(below.snapshot!.head.objectType).toBe(SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1);
    expect(below.snapshot!.head.payload.previousHeadDigest).toBe(removed.snapshot!.head.objectDigest);
    expect(below.snapshot!.rows).toEqual(initial.snapshot.rows);
    assertLocalSwmInventoryBinding(below.snapshot!);
    await verifyControlEnvelopeIssuerSignatureV1(below.snapshot!.head);
    expect(signer.signDigest).toHaveBeenCalledTimes(6);
  }, SIZE_LIMIT_TEST_TIMEOUT_MS);

  it('retains the signed predecessor when an individually valid batch exceeds the local capacity after merge', async () => {
    const writer = await createInventory();
    const signer = vi.fn((digest: `0x${string}`) => wallet.signMessage(digest));
    const before = await mergeRfc64SwmAuthorInventoryRowsV1(writer, exactMergeInput([ROW_A], signer));
    const incoming = paddedInventoryRows(ROW_A, MAX_LOCAL_SWM_AUTHOR_INVENTORY_BYTES - 1);
    await expect(mergeRfc64SwmAuthorInventoryRowsV1(writer, exactMergeInput(incoming, signer)))
      .rejects.toMatchObject({
        code: 'swm-inventory-producer-input',
        cause: { code: 'swm-inventory-too-large' },
      });
    expect(signer).toHaveBeenCalledTimes(1);
    writer.close();
    const reopened = await openInventoryV1(directories[0]!);
    foundations.push(reopened);
    const persisted = reopened.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)!;
    expect(persisted).toEqual(before.snapshot);
    assertLocalSwmInventoryBinding(persisted);
    await verifyControlEnvelopeIssuerSignatureV1(persisted.head);
  }, SIZE_LIMIT_TEST_TIMEOUT_MS);
});

function input(rowValue: SwmAuthorInventoryRowV1): MaintainRfc64SwmAuthorInventoryInputV1 {
  return {
    scope: SCOPE,
    row: rowValue,
    issuedAt: '1700000000200' as TimestampMsV1,
    signer: {
      issuer: AUTHOR,
      signDigest: (digest) => wallet.signMessage(digest),
    },
  };
}

function exactMergeInput(
  rows: readonly SwmAuthorInventoryRowV1[],
  signDigest: (digest: `0x${string}`) => Promise<string>,
): MergeRfc64SwmAuthorInventoryRowsInputV1 {
  return {
    scope: SCOPE,
    rows,
    issuedAt: '1700000000200' as TimestampMsV1,
    signer: { issuer: AUTHOR, signDigest },
  };
}

function row(
  kaNumber: string,
  assertionCoordinate: string,
  shareOperationId: string,
  projectionByte: string,
  sealByte: string,
): SwmAuthorInventoryRowV1 {
  return Object.freeze({
    assertionCoordinate,
    assertionVersion: '1',
    kaUal: `did:dkg:otp:20430/${AUTHOR}/${kaNumber}`,
    shareOperationId,
    projectionDigest: `0x${projectionByte.repeat(32)}`,
    publicTripleCount: '17',
    privateTripleCount: '0',
    sealDigest: `0x${sealByte.repeat(32)}`,
    sharedAt: '1700000000000',
    expiresAt: null,
  }) as SwmAuthorInventoryRowV1;
}

async function createInventory(): Promise<Rfc64InventoryV1Foundation> {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'dkg-rfc64-swm-capacity-')));
  directories.push(directory);
  const inventory = await openInventoryV1(directory);
  foundations.push(inventory);
  return inventory;
}

function exactRemovalIdentity(rowValue: SwmAuthorInventoryRowV1) {
  return Object.freeze({
    kaUal: rowValue.kaUal,
    assertionVersion: rowValue.assertionVersion,
    sealDigest: rowValue.sealDigest,
  });
}
