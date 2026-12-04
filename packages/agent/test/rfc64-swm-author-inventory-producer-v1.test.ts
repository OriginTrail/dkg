import { paddedInventoryRows } from '../../../scripts/testing/swm-inventory-capacity.js';
import { InventoryV1OpenError } from '../src/rfc64/inventory-v1/open-error.js';
import { DatabaseSync } from 'node:sqlite';
import { planRfc64InventoryRollbackV1, prepareRfc64InventoryForRollbackV1 } from '../src/rfc64/inventory-v1/rollback.js';
import { isInventoryPersistenceFailure } from '../src/rfc64/inventory-persistence-failure.js';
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
  computeSwmAuthorInventoryHeadObjectDigestV1,
  computeSwmAuthorInventoryRowsDigestV1,
  computeSwmAuthorInventoryScopeDigestV1,
  type EvmAddressV1,
  type SignedSwmAuthorInventoryHeadEnvelopeV1,
  type SwmAuthorInventoryHeadV1,
  type SwmAuthorInventoryRowV1,
  type SwmAuthorInventoryScopeV1,
  type SwmAuthorInventorySnapshotV1,
  type TimestampMsV1,
  type UnsignedSwmAuthorInventoryHeadEnvelopeV1,
} from '@origintrail-official/dkg-core';
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';

import {
  InventoryV1CandidateError,
  openInventoryV1,
  type Rfc64InventoryV1Foundation,
  type Rfc64InventoryV1OperationsV1,
  type Rfc64SwmAuthorInventoryOperationsV1,
} from '../src/rfc64/inventory-v1/index.js';
import {
  maintainRfc64SwmAuthorInventoryV1,
  mergeRfc64SwmAuthorInventoryRowsV1,
  removeRfc64SwmAuthorInventoryRowV1,
  type MaintainRfc64SwmAuthorInventoryInputV1,
  type MergeRfc64SwmAuthorInventoryRowsInputV1,
} from '../src/rfc64/swm-author-inventory-producer-v1.js';

const PRIVATE_KEY = `0x${'31'.repeat(32)}`;
const OTHER_PRIVATE_KEY = `0x${'42'.repeat(32)}`;
const wallet = new ethers.Wallet(PRIVATE_KEY);
const otherWallet = new ethers.Wallet(OTHER_PRIVATE_KEY);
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
const ROW_C = row('9', 'draft-c', 'share-c', '55', '66');
const ROW_FUTURE = Object.freeze({
  ...row('10', 'draft-future', 'share-future', '12', '23'),
  sharedAt: '1700000000500',
}) as SwmAuthorInventoryRowV1;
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

describe('RFC-64 SWM author inventory producer', () => {
  it('reopens a larger signed inventory and replays the original mutation without signing twice', async () => {
    const inventory = await createInventory();
    const first = await maintainRfc64SwmAuthorInventoryV1(inventory, input(ROW_A));
    expect(first.snapshot.head.objectType).toBe(SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1);
    const home = directories[0]!;
    expect(planRfc64InventoryRollbackV1(home, 6).action).toBe('downgrade');
    inventory.close();
    const legacyReady = await prepareRfc64InventoryForRollbackV1(home, 6);
    expect(legacyReady.outcome).toBe('downgraded');
    legacyReady.release();
    const writer = await openInventoryV1(home);
    foundations.push(writer);
    const rows = Array.from({ length: 21000 }, (_, i) =>
      row(String(100 + i), `draft-${i}`, `share-${i}`, '33', '44'));
    const sign = vi.fn((digest: `0x${string}`) => wallet.signMessage(digest));
    const second = await mergeRfc64SwmAuthorInventoryRowsV1(writer, exactMergeInput(rows, sign));
    expect(second.snapshot.head.objectType).toBe(LOCAL_SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V2);
    expect(second.snapshot.head.payload.previousHeadDigest).toBe(first.snapshot.head.objectDigest);
    expect(second.snapshot.head.payload.totalRows).toBe('21001');
    await verifyControlEnvelopeIssuerSignatureV1(second.snapshot.head);
    expect(() => planRfc64InventoryRollbackV1(home, 6)).toThrow('persisted local V2');
    writer.close();
    const beforeChange = vi.fn();
    for (const target of [6, 5, 0]) {
      await expect(prepareRfc64InventoryForRollbackV1(home, target, { beforeChange }))
        .rejects.toMatchObject({ reason: 'incompatible-inventory-head' });
    }
    expect(beforeChange).not.toHaveBeenCalled();
    // A target that reads schema v7 also reads the larger local head.
    expect(planRfc64InventoryRollbackV1(home, 7).action).toBe('none');
    const kept = await prepareRfc64InventoryForRollbackV1(home, 7);
    expect(kept.outcome).toBe('compatible');
    kept.release();
    const reopened = await openInventoryV1(home);
    foundations.push(reopened);
    const persisted = reopened.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)!;
    expect(persisted.head.objectDigest).toBe(second.snapshot.head.objectDigest);
    assertLocalSwmInventoryBinding(persisted);
    expect(persisted.rows[0]).toEqual(ROW_A);
    expect(persisted.rows.at(-1)).toEqual(rows.at(-1));
    const replay = await mergeRfc64SwmAuthorInventoryRowsV1(reopened, exactMergeInput([rows.at(-1)!], sign));
    expect(replay.status).toBe('existing');
    expect(replay.snapshot.head.objectDigest).toBe(second.snapshot.head.objectDigest);
    expect(sign).toHaveBeenCalledTimes(1);
  }, 120000);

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
  }, 120_000);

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
  }, 120_000);

  it('initializes a multi-row inventory with one signature and replays idempotently', async () => {
    const inventory = await createInventory();
    const signDigest = vi.fn((digest: `0x${string}`) => wallet.signMessage(digest));
    const mergeInput = exactMergeInput([ROW_A, ROW_B], signDigest);

    const initialized = await mergeRfc64SwmAuthorInventoryRowsV1(inventory, mergeInput);
    expect(initialized).toMatchObject({ status: 'applied', attempts: 1 });
    expect(initialized.snapshot.head.payload).toMatchObject({ version: '0', totalRows: '2' });
    expect(initialized.snapshot.rows).toEqual([ROW_A, ROW_B]);
    expect(signDigest).toHaveBeenCalledTimes(1);

    expect(inventory.compareAndSwapMergeSwmAuthorInventoryV1({
      snapshot: initialized.snapshot,
      mergeRows: [ROW_A, ROW_B],
      expectedCurrentHeadDigest: null,
    })).toMatchObject({
      status: 'existing',
      snapshot: { head: { objectDigest: initialized.snapshot.head.objectDigest } },
    });

    const replay = await mergeRfc64SwmAuthorInventoryRowsV1(inventory, mergeInput);
    expect(replay).toMatchObject({ status: 'existing', attempts: 1 });
    expect(replay.snapshot.head.objectDigest).toBe(initialized.snapshot.head.objectDigest);
    expect(signDigest).toHaveBeenCalledTimes(1);
  });

  it('merges in one successor while preserving target-only rows and replacing the same UAL', async () => {
    const inventory = await createInventory();
    await maintainRfc64SwmAuthorInventoryV1(inventory, input(ROW_A));
    await maintainRfc64SwmAuthorInventoryV1(inventory, input(ROW_C));
    const predecessor = inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)!;
    const signDigest = vi.fn((digest: `0x${string}`) => wallet.signMessage(digest));

    const merged = await mergeRfc64SwmAuthorInventoryRowsV1(
      inventory,
      exactMergeInput([ROW_A_V2, ROW_B], signDigest),
    );

    expect(merged).toMatchObject({ status: 'applied', attempts: 1 });
    expect(merged.snapshot.head.payload).toMatchObject({ version: '2', totalRows: '3' });
    expect(merged.snapshot.head.payload.previousHeadDigest).toBe(predecessor.head.objectDigest);
    expect(merged.snapshot.rows).toEqual([ROW_A_V2, ROW_B, ROW_C]);
    expect(signDigest).toHaveBeenCalledTimes(1);
  });

  it('re-reads and preserves a concurrent target row before retrying an exact merge', async () => {
    const inventory = await createInventory();
    await maintainRfc64SwmAuthorInventoryV1(inventory, input(ROW_A));
    const predecessor = inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)!;
    const winner = await signedSuccessor(predecessor, [ROW_A, ROW_C]);
    const signDigest = vi.fn((digest: `0x${string}`) => wallet.signMessage(digest));
    let conflicts = 1;
    const conflictOnce: Pick<
      Rfc64SwmAuthorInventoryOperationsV1,
      'readSwmAuthorInventorySnapshotV1' | 'compareAndSwapMergeSwmAuthorInventoryV1'
    > = {
      readSwmAuthorInventorySnapshotV1:
        inventory.readSwmAuthorInventorySnapshotV1.bind(inventory),
      compareAndSwapMergeSwmAuthorInventoryV1: (candidate) => {
        if (conflicts-- > 0) {
          inventory.compareAndSwapSwmAuthorInventoryV1({
            snapshot: winner,
            mutation: { kind: 'upsert', row: ROW_C },
            expectedCurrentHeadDigest: predecessor.head.objectDigest as `0x${string}`,
          });
          throw new InventoryV1CandidateError(
            'swm-inventory-cas-conflict',
            'injected concurrent writer',
          );
        }
        return inventory.compareAndSwapMergeSwmAuthorInventoryV1(candidate);
      },
    };

    const merged = await mergeRfc64SwmAuthorInventoryRowsV1(
      conflictOnce,
      exactMergeInput([ROW_B], signDigest),
    );
    expect(merged).toMatchObject({ status: 'applied', attempts: 2 });
    expect(merged.snapshot.rows).toEqual([ROW_A, ROW_B, ROW_C]);
    expect(merged.snapshot.head.payload.previousHeadDigest).toBe(winner.head.objectDigest);
    expect(signDigest).toHaveBeenCalledTimes(2);
  });

  it('rejects empty exact merges before signing or persistence', async () => {
    const inventory = await createInventory();
    const signDigest = vi.fn((digest: `0x${string}`) => wallet.signMessage(digest));
    await expect(mergeRfc64SwmAuthorInventoryRowsV1(
      inventory,
      exactMergeInput([], signDigest),
    )).rejects.toMatchObject({ code: 'swm-inventory-producer-input' });
    expect(signDigest).not.toHaveBeenCalled();
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toBeNull();
  });

  it('rejects exact-merge rows outside the scoped author and network', async () => {
    const inventory = await createInventory();
    const foreignRow = Object.freeze({
      ...ROW_A,
      kaUal: `did:dkg:otp:20430/${otherWallet.address.toLowerCase()}/7`,
    }) as SwmAuthorInventoryRowV1;

    await expect(mergeRfc64SwmAuthorInventoryRowsV1(
      inventory,
      exactMergeInput([foreignRow]),
    )).rejects.toMatchObject({ code: 'swm-inventory-producer-input' });
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toBeNull();
  });

  it('rejects an exact-merge signer and retry bound that are not scope-bound', async () => {
    const inventory = await createInventory();
    await expect(mergeRfc64SwmAuthorInventoryRowsV1(inventory, {
      ...exactMergeInput([ROW_A]),
      signer: {
        issuer: otherWallet.address.toLowerCase() as EvmAddressV1,
        signDigest: (digest) => otherWallet.signMessage(digest),
      },
    })).rejects.toMatchObject({ code: 'swm-inventory-producer-input' });
    await expect(mergeRfc64SwmAuthorInventoryRowsV1(inventory, {
      ...exactMergeInput([ROW_A]),
      maxCasAttempts: 0,
    })).rejects.toMatchObject({ code: 'swm-inventory-producer-input' });
  });

  it('wraps a merged row-set uniqueness violation as producer input', async () => {
    const inventory = await createInventory();
    await maintainRfc64SwmAuthorInventoryV1(inventory, input(ROW_A));
    const duplicateShareOperation = Object.freeze({
      ...ROW_B,
      shareOperationId: ROW_A.shareOperationId,
    }) as SwmAuthorInventoryRowV1;

    await expect(mergeRfc64SwmAuthorInventoryRowsV1(
      inventory,
      exactMergeInput([duplicateShareOperation]),
    )).rejects.toMatchObject({ code: 'swm-inventory-producer-input' });
  });

  it('distinguishes terminal CAS conflicts from unrelated persistence errors', async () => {
    const terminalConflict = {
      readSwmAuthorInventorySnapshotV1: () => null,
      compareAndSwapMergeSwmAuthorInventoryV1: () => {
        throw new InventoryV1CandidateError(
          'swm-inventory-cas-conflict',
          'injected terminal conflict',
        );
      },
    } satisfies Pick<
      Rfc64SwmAuthorInventoryOperationsV1,
      'readSwmAuthorInventorySnapshotV1' | 'compareAndSwapMergeSwmAuthorInventoryV1'
    >;
    await expect(mergeRfc64SwmAuthorInventoryRowsV1(terminalConflict, {
      ...exactMergeInput([ROW_A]),
      maxCasAttempts: 1,
    })).rejects.toMatchObject({ code: 'swm-inventory-producer-conflict' });

    const persistenceFailure = {
      ...terminalConflict,
      compareAndSwapMergeSwmAuthorInventoryV1: () => {
        throw new Error('injected persistence failure');
      },
    } satisfies Pick<
      Rfc64SwmAuthorInventoryOperationsV1,
      'readSwmAuthorInventorySnapshotV1' | 'compareAndSwapMergeSwmAuthorInventoryV1'
    >;
    await expect(mergeRfc64SwmAuthorInventoryRowsV1(
      persistenceFailure,
      exactMergeInput([ROW_A]),
    )).rejects.toThrow('injected persistence failure');
  });

  it('rejects a signed exact snapshot that is not the requested merge', async () => {
    const source = await createInventory();
    const signed = await mergeRfc64SwmAuthorInventoryRowsV1(
      source,
      exactMergeInput([ROW_A, ROW_B]),
    );
    const target = await createInventory();

    expect(() => target.compareAndSwapMergeSwmAuthorInventoryV1({
      snapshot: signed.snapshot,
      mergeRows: [ROW_A],
      expectedCurrentHeadDigest: null,
    })).toThrow(expect.objectContaining({ code: 'swm-inventory-input' }));
    expect(target.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toBeNull();
  });

  it('rejects an exact merge whose signed head does not recover to the author', async () => {
    const source = await createInventory();
    const signed = await mergeRfc64SwmAuthorInventoryRowsV1(
      source,
      exactMergeInput([ROW_A, ROW_B]),
    );
    const target = await createInventory();
    const invalidHead = Object.freeze({
      ...signed.snapshot.head,
      signature: await otherWallet.signMessage(
        ethers.getBytes(signed.snapshot.head.objectDigest),
      ),
    }) as SignedSwmAuthorInventoryHeadEnvelopeV1;

    expect(() => target.compareAndSwapMergeSwmAuthorInventoryV1({
      snapshot: Object.freeze({ head: invalidHead, rows: signed.snapshot.rows }),
      mergeRows: signed.snapshot.rows,
      expectedCurrentHeadDigest: null,
    })).toThrow(expect.objectContaining({ code: 'swm-inventory-input' }));
    expect(target.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toBeNull();
  });

  it('signs genesis and successor heads, preserves both rows, and makes replay a no-op', async () => {
    const inventory = await createInventory();
    const first = await maintainRfc64SwmAuthorInventoryV1(inventory, input(ROW_A));
    expect(first.status).toBe('applied');
    expect(first.snapshot.head.payload).toMatchObject({ version: '0', totalRows: '1' });
    await expect(verifyControlEnvelopeIssuerSignatureV1(first.snapshot.head)).resolves.toBeDefined();

    const second = await maintainRfc64SwmAuthorInventoryV1(inventory, input(ROW_B));
    expect(second.snapshot.head.payload).toMatchObject({
      version: '1',
      previousHeadDigest: first.snapshot.head.objectDigest,
      totalRows: '2',
    });
    expect(second.snapshot.rows.map(({ kaUal }) => kaUal)).toEqual([
      ROW_A.kaUal,
      ROW_B.kaUal,
    ]);

    const replay = await maintainRfc64SwmAuthorInventoryV1(inventory, input(ROW_B));
    expect(replay).toMatchObject({
      status: 'existing',
      attempts: 1,
      snapshot: { head: { objectDigest: second.snapshot.head.objectDigest } },
    });
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)?.head.payload.version)
      .toBe('1');
  });

  it('clamps successor timestamps across older upserts and removals', async () => {
    const inventory = await createInventory();
    const future = await maintainRfc64SwmAuthorInventoryV1(inventory, {
      ...input(ROW_FUTURE),
      issuedAt: '1700000000500' as TimestampMsV1,
    });
    const olderUpsert = await maintainRfc64SwmAuthorInventoryV1(
      inventory,
      input(ROW_B),
    );
    expect(olderUpsert.snapshot.head.payload.issuedAt).toBe('1700000000500');
    expect(olderUpsert.snapshot.head.payload.previousHeadDigest)
      .toBe(future.snapshot.head.objectDigest);

    const olderRemoval = await removeRfc64SwmAuthorInventoryRowV1(inventory, {
      scope: SCOPE,
      expectedRow: exactRemovalIdentity(ROW_B),
      issuedAt: '1700000000100' as TimestampMsV1,
      signer: input(ROW_B).signer,
    });
    expect(olderRemoval.snapshot?.head.payload.issuedAt).toBe('1700000000500');
    expect(olderRemoval.snapshot?.rows).toEqual([ROW_FUTURE]);
  });

  it('re-reads a real winning writer before rebuilding an upsert retry', async () => {
    const inventory = await createInventory();
    await maintainRfc64SwmAuthorInventoryV1(inventory, input(ROW_A));
    const predecessor = inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)!;
    const winningSnapshot = await signedSuccessor(predecessor, [ROW_A, ROW_C]);
    let conflicts = 1;
    const conflictOnce: Pick<
      Rfc64InventoryV1OperationsV1,
      'readSwmAuthorInventorySnapshotV1' | 'compareAndSwapSwmAuthorInventoryV1'
    > = {
      readSwmAuthorInventorySnapshotV1:
        inventory.readSwmAuthorInventorySnapshotV1.bind(inventory),
      compareAndSwapSwmAuthorInventoryV1: (candidate) => {
        if (conflicts-- > 0) {
          inventory.compareAndSwapSwmAuthorInventoryV1({
            snapshot: winningSnapshot,
            mutation: { kind: 'upsert', row: ROW_C },
            expectedCurrentHeadDigest: predecessor.head.objectDigest as `0x${string}`,
          });
          throw new InventoryV1CandidateError(
            'swm-inventory-cas-conflict',
            'injected concurrent writer',
          );
        }
        return inventory.compareAndSwapSwmAuthorInventoryV1(candidate);
      },
    };

    const result = await maintainRfc64SwmAuthorInventoryV1(
      conflictOnce,
      input(ROW_B),
    );
    expect(result.attempts).toBe(2);
    expect(result.snapshot.rows).toEqual([ROW_A, ROW_B, ROW_C]);
    expect(result.snapshot.head.payload.previousHeadDigest)
      .toBe(winningSnapshot.head.objectDigest);
  });

  it('removes a VM-confirmed row and makes duplicate confirmation idempotent', async () => {
    const inventory = await createInventory();
    await maintainRfc64SwmAuthorInventoryV1(inventory, input(ROW_A));
    await maintainRfc64SwmAuthorInventoryV1(inventory, input(ROW_B));
    const removal = await removeRfc64SwmAuthorInventoryRowV1(inventory, {
      scope: SCOPE,
      expectedRow: exactRemovalIdentity(ROW_A),
      issuedAt: '1700000000300' as TimestampMsV1,
      signer: input(ROW_A).signer,
    });
    expect(removal.status).toBe('applied');
    expect(removal.snapshot?.rows).toEqual([ROW_B]);
    expect(removal.snapshot?.head.payload.version).toBe('2');

    const replay = await removeRfc64SwmAuthorInventoryRowV1(inventory, {
      scope: SCOPE,
      expectedRow: exactRemovalIdentity(ROW_A),
      issuedAt: '1700000000300' as TimestampMsV1,
      signer: input(ROW_A).signer,
    });
    expect(replay).toMatchObject({ status: 'absent', attempts: 1 });
    expect(replay.snapshot?.head.objectDigest).toBe(removal.snapshot?.head.objectDigest);
  });

  it('preserves a newer SWM version when an older VM confirmation arrives', async () => {
    const inventory = await createInventory();
    await maintainRfc64SwmAuthorInventoryV1(inventory, input(ROW_A));
    const newer = await maintainRfc64SwmAuthorInventoryV1(inventory, input(ROW_A_V2));

    const staleConfirmation = await removeRfc64SwmAuthorInventoryRowV1(inventory, {
      scope: SCOPE,
      expectedRow: exactRemovalIdentity(ROW_A),
      issuedAt: '1700000000300' as TimestampMsV1,
      signer: input(ROW_A).signer,
    });

    expect(staleConfirmation).toMatchObject({ status: 'absent', attempts: 1 });
    expect(staleConfirmation.snapshot?.head.objectDigest).toBe(newer.snapshot.head.objectDigest);
    expect(staleConfirmation.snapshot?.rows).toEqual([ROW_A_V2]);
  });

  it('re-reads a real winning writer before rebuilding a removal retry', async () => {
    const inventory = await createInventory();
    await maintainRfc64SwmAuthorInventoryV1(inventory, input(ROW_A));
    await maintainRfc64SwmAuthorInventoryV1(inventory, input(ROW_B));
    const predecessor = inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)!;
    const winningSnapshot = await signedSuccessor(predecessor, [ROW_A, ROW_B, ROW_C]);
    let conflicts = 1;
    const conflictOnce: Pick<
      Rfc64InventoryV1OperationsV1,
      'readSwmAuthorInventorySnapshotV1' | 'compareAndSwapSwmAuthorInventoryV1'
    > = {
      readSwmAuthorInventorySnapshotV1:
        inventory.readSwmAuthorInventorySnapshotV1.bind(inventory),
      compareAndSwapSwmAuthorInventoryV1: (candidate) => {
        if (conflicts-- > 0) {
          inventory.compareAndSwapSwmAuthorInventoryV1({
            snapshot: winningSnapshot,
            mutation: { kind: 'upsert', row: ROW_C },
            expectedCurrentHeadDigest: predecessor.head.objectDigest as `0x${string}`,
          });
          throw new InventoryV1CandidateError(
            'swm-inventory-cas-conflict',
            'injected concurrent writer',
          );
        }
        return inventory.compareAndSwapSwmAuthorInventoryV1(candidate);
      },
    };

    const result = await removeRfc64SwmAuthorInventoryRowV1(conflictOnce, {
      scope: SCOPE,
      expectedRow: exactRemovalIdentity(ROW_A),
      issuedAt: '1700000000300' as TimestampMsV1,
      signer: input(ROW_A).signer,
    });
    expect(result.attempts).toBe(2);
    expect(result.snapshot?.rows).toEqual([ROW_B, ROW_C]);
    expect(result.snapshot?.head.payload.previousHeadDigest)
      .toBe(winningSnapshot.head.objectDigest);
  });

  it('rejects a signer that cannot recover to the scoped author before persistence', async () => {
    const inventory = await createInventory();
    await expect(maintainRfc64SwmAuthorInventoryV1(inventory, {
      ...input(ROW_A),
      signer: {
        issuer: AUTHOR,
        signDigest: (digest) => otherWallet.signMessage(digest),
      },
    })).rejects.toMatchObject({ code: 'swm-inventory-producer-signer' });
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toBeNull();
  });

  it('refuses to extend supplied history whose signature does not recover to the author', async () => {
    const payload = Object.freeze({
      ...SCOPE,
      version: '0',
      previousHeadDigest: null,
      totalRows: '1',
      rowsDigest: computeSwmAuthorInventoryRowsDigestV1([ROW_A]),
      issuedAt: '1700000000200',
    }) as SwmAuthorInventoryHeadV1;
    const unsigned = Object.freeze({
      issuer: AUTHOR,
      objectType: SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1,
      payload,
      signatureEvidence: Object.freeze({ kind: 'none' }),
      signatureSuite: 'eip191-personal-sign-digest-v1',
    }) as UnsignedSwmAuthorInventoryHeadEnvelopeV1;
    const invalidHead = Object.freeze({
      ...unsigned,
      objectDigest: computeSwmAuthorInventoryHeadObjectDigestV1(unsigned),
      signature: await otherWallet.signMessage(
        ethers.getBytes(computeSwmAuthorInventoryHeadObjectDigestV1(unsigned)),
      ),
    }) as SignedSwmAuthorInventoryHeadEnvelopeV1;
    const compare = vi.fn();
    const suppliedHistory: Pick<
      Rfc64InventoryV1OperationsV1,
      'readSwmAuthorInventorySnapshotV1' | 'compareAndSwapSwmAuthorInventoryV1'
    > = {
      readSwmAuthorInventorySnapshotV1: () => Object.freeze({
        head: invalidHead,
        rows: Object.freeze([ROW_A]),
      }),
      compareAndSwapSwmAuthorInventoryV1: compare,
    };

    await expect(maintainRfc64SwmAuthorInventoryV1(suppliedHistory, input(ROW_B)))
      .rejects.toMatchObject({ code: 'swm-inventory-producer-history' });
    expect(compare).not.toHaveBeenCalled();
  });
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
  signDigest: (digest: `0x${string}`) => Promise<string> =
    (digest) => wallet.signMessage(digest),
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

it.each(['before-write', 'lost-commit-ack'])('preserves real SQLite persistence provenance and exact CAS effects: %s', async fault => {
  const foundation = await createInventory();
  const inventory = foundation;
  const request = input(ROW_A);
  const exec = DatabaseSync.prototype.exec;
  let armed = true, writeStarted = false;
  const spy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function(this: DatabaseSync, sql: string) {
    if (armed && fault === 'before-write' && sql.trim().toUpperCase() === 'BEGIN IMMEDIATE') {
      armed = false; throw new Error('injected SQLite begin interruption');
    }
    const result = exec.call(this, sql);
    if (sql.trim().toUpperCase() === 'BEGIN IMMEDIATE') writeStarted = true;
    if (armed && writeStarted && fault === 'lost-commit-ack' && sql.trim().toUpperCase() === 'COMMIT') {
      armed = false; throw new Error('injected lost SQLite commit acknowledgement');
    }
    return result;
  });
  try {
    const result = await maintainRfc64SwmAuthorInventoryV1(inventory, request).catch(error => error);
    expect(armed).toBe(false);
    if (fault === 'before-write') {
      expect(result).toBeInstanceOf(InventoryV1CandidateError);
      expect(isInventoryPersistenceFailure(result)).toBe(true);
    } else expect(result.status).toBe('applied');
    const replay = await maintainRfc64SwmAuthorInventoryV1(inventory, request);
    expect(replay.status).toBe(fault === 'before-write' ? 'applied' : 'existing');
    expect(replay.snapshot.rows).toHaveLength(1);
    expect(replay.snapshot.head.payload.version).toBe('0');
  } finally { spy.mockRestore(); }
});

async function createInventory(): Promise<Rfc64InventoryV1Foundation> {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'dkg-rfc64-swm-producer-')));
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

async function signedSuccessor(
  predecessor: SwmAuthorInventorySnapshotV1,
  rows: readonly SwmAuthorInventoryRowV1[],
): Promise<SwmAuthorInventorySnapshotV1> {
  const payload = Object.freeze({
    ...SCOPE,
    version: (BigInt(predecessor.head.payload.version) + 1n).toString(),
    previousHeadDigest: predecessor.head.objectDigest,
    totalRows: rows.length.toString(),
    rowsDigest: computeSwmAuthorInventoryRowsDigestV1(rows),
    issuedAt: '1700000000250',
  }) as SwmAuthorInventoryHeadV1;
  const unsigned = Object.freeze({
    issuer: AUTHOR,
    objectType: SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1,
    payload,
    signatureEvidence: Object.freeze({ kind: 'none' }),
    signatureSuite: 'eip191-personal-sign-digest-v1',
  }) as UnsignedSwmAuthorInventoryHeadEnvelopeV1;
  const objectDigest = computeSwmAuthorInventoryHeadObjectDigestV1(unsigned);
  const head = Object.freeze({
    ...unsigned,
    objectDigest,
    signature: await wallet.signMessage(ethers.getBytes(objectDigest)),
  }) as SignedSwmAuthorInventoryHeadEnvelopeV1;
  return Object.freeze({ head, rows: Object.freeze([...rows]) });
}

it.each(['busy', 'filesystem-io', 'integrity'] as const)('retains only storage provenance after failed native reopen: %s', async failure => {
  const inventory = await createInventory(), directory = directories.at(-1)!;
  const request = input(ROW_A), exec = DatabaseSync.prototype.exec, prepare = DatabaseSync.prototype.prepare;
  let writing = false, reopening = false;
  const execSpy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function(this: DatabaseSync, sql: string) {
    if (sql.trim().toUpperCase() === 'BEGIN IMMEDIATE') writing = true;
    if (writing && sql.trim().toUpperCase() === 'COMMIT') {
      reopening = true;
      throw Object.assign(new Error('lost commit outcome'), {code:'ERR_SQLITE_ERROR',errcode:10});
    }
    return exec.call(this, sql);
  });
  const prepareSpy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function(this: DatabaseSync, sql: string) {
    if (reopening) {
      if (failure === 'busy') throw Object.assign(new Error('reopen busy'), {code:'ERR_SQLITE_ERROR',errcode:5});
      if (failure === 'filesystem-io') throw Object.assign(new Error('reopen I/O unavailable'), {code:'EIO',syscall:'open'});
      throw new InventoryV1OpenError('newer-schema', 'incompatible schema');
    }
    return prepare.call(this, sql);
  });
  try {
    const error = await maintainRfc64SwmAuthorInventoryV1(inventory, request).catch(e => e);
    expect(reopening).toBe(true);
    expect(inventory.closed).toBe(true);
    expect(isInventoryPersistenceFailure(error)).toBe(failure !== 'integrity');
    const unavailable = await maintainRfc64SwmAuthorInventoryV1(inventory, request).catch(e => e);
    expect(isInventoryPersistenceFailure(unavailable)).toBe(failure !== 'integrity');
  } finally { execSpy.mockRestore(); prepareSpy.mockRestore(); inventory.close(); }
  const healthy = await openInventoryV1(directory); foundations.push(healthy);
  const result = await maintainRfc64SwmAuthorInventoryV1(healthy, request);
  expect(result.status).toBe('applied');
  expect(result.snapshot.rows).toHaveLength(1);
  expect(result.snapshot.head.payload.version).toBe('0');
});


it.each([[1, false], [11, false], [17, false], [19, false], [26, false], [267, false],
  [257, false], [8202, false], [8458, false], [5, true], [6, true], [10, true], [266, true], [513, true], [769, true]] as const)(
  'classifies native SQLite error %s with persistence retry provenance %s', async (errcode, retryable) => {
  const inventory = await createInventory(), prepare = DatabaseSync.prototype.prepare;
  const native = Object.assign(new Error('native inventory failure'), { code: 'ERR_SQLITE_ERROR', errcode });
  const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function(this: DatabaseSync, sql: string) {
    if (/SELECT/i.test(sql) && /swm_author_inventory/i.test(sql)) throw native;
    return prepare.call(this, sql);
  });
  try {
    const error = await maintainRfc64SwmAuthorInventoryV1(inventory, input(ROW_A)).catch(e => e);
    expect(error).toMatchObject({ code: 'candidate-database-error', cause: native });
    expect(isInventoryPersistenceFailure(error)).toBe(retryable);
  } finally { spy.mockRestore(); inventory.close(); }
});
