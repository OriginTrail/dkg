/**
 * GH#3134 — an author with more shares than one signed list has room for. The agents read the limit
 * from the core package; this file gives them 4 in place of 1,024.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@origintrail-official/dkg-core', async (importOriginal) => (
  { ...await importOriginal<typeof import('@origintrail-official/dkg-core')>(), MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1: 4 }
));
/** The byte limit of one version, and the length of the bundle that was counted last. */
const bytes = vi.hoisted(() => ({ limit: 64 * 1024 * 1024, last: 0 }));
vi.mock('../src/rfc64/public-catalog-native-transport-v1.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/rfc64/public-catalog-native-transport-v1.js')>(),
  get RFC64_PUBLIC_CATALOG_EXACT_SET_BUNDLE_BYTES_MAX_V1() { return bytes.limit; },
  addRfc64PublicCatalogExactSetBundleBytesV1: (total: bigint, more: string) => {
    bytes.last = Number(more);
    if (total + BigInt(more) > BigInt(bytes.limit)) throw new RangeError('exact-set bundle bytes exceed the ceiling');
    return total + BigInt(more);
  },
}));

import { contextGraphAssertionUri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
import {
  CONTEXT_GRAPH_ID,
  MEMBER,
  asFinalizedPrivateLane,
  captured,
  connectBothWays,
  expireShares,
  finalizationRetiresTwin,
  healCounts,
  inventoryRows,
  memberCatalog,
  neverExpires,
  nodeData,
  projectionRepair,
  share,
  sharedCopy,
  sharedText,
  startAgent,
  stopAgentsAfterEach,
  whenDelivered,
  writeCuratorPublication,
  type SharedAssetV1,
} from './support/rfc64-member-share-fixture.js';
import type { DKGAgent } from '../src/index.js';
import { forgetTransaction, keepTransaction, type UnconfirmedPublish } from '../src/late-publish-store.js';

stopAgentsAfterEach();

const shareMany = async (agent: DKGAgent, from: number, to: number, ...rest: [] | ['1', true, 'ownerOnly']): Promise<SharedAssetV1[]> => {
  const shares: SharedAssetV1[] = [];
  for (let n = from; n <= to; n++) shares.push(await share(agent, BigInt(n), `asset-${n}`, ...rest));
  return shares;
};
/** A full list is looked at once an hour, and these shares were due by their date from the start. */
const anHourLater = () => {
  const now = Date.now.bind(Date);
  vi.spyOn(Date, 'now').mockImplementation(() => now() + 3_600_000);
};
/** The numbers of the shares in every list the author asks to have signed; `before` runs ahead of each. */
const signedLists = (author: DKGAgent, before?: () => Promise<void>): string[] => {
  const steps = author as unknown as { applyRfc64CatalogSuccessorV1: (...of: unknown[]) => Promise<unknown> };
  const step = steps.applyRfc64CatalogSuccessorV1.bind(author);
  const lists: string[] = [];
  vi.spyOn(steps, 'applyRfc64CatalogSuccessorV1').mockImplementation(async (...of) => {
    lists.push((of[3] as SharedAssetV1[]).map((asset) => asset.seal.kaUal.split('/').at(-1)).join(' '));
    await before?.();
    return step(...of);
  });
  return lists;
};
const loseSeal = (agent: DKGAgent, name: string) => agent.store.deleteByPattern({
  graph: contextGraphMetaUri(CONTEXT_GRAPH_ID), subject: contextGraphAssertionUri(CONTEXT_GRAPH_ID, MEMBER, name),
});
const uals = (shares: readonly SharedAssetV1[]) => shares.map(({ kaUal }) => kaUal).sort();
const fullLines = (lines: readonly string[]) => lines.filter((line) => line.includes('"catalog_full"')).map((line) => JSON.parse(line));

describe('an author with more shares than the list has room for', () => {
  it('takes expired shares off the list, so that members get the new ones', async () => {
    const receiver = await startAgent('full-list-receiver');
    const author = await startAgent('full-list-author', [receiver.peerId]);
    const warnings = captured(author, 'warn');
    await connectBothWays(author, receiver);
    await shareMany(author, 1, 6);
    await whenDelivered(author, receiver);
    expect(memberCatalog(receiver)).toMatchObject({ inventoryRowCount: '4' });
    expect(fullLines(warnings)).toEqual([expect.objectContaining({ rows: 5, rowCap: 4, help: expect.stringContaining('published') })]);
    await expect(expireShares(author)).resolves.toBe(6);

    anHourLater();
    const [later] = await shareMany(author, 7, 7);
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    await whenDelivered(author, receiver);
    expect(inventoryRows(author)).toEqual([later!.kaUal]);
    expect(healCounts(author)).toMatchObject({ finalizedRowsHealed: 6 });
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled' });
    expect(memberCatalog(receiver)).toMatchObject({ inventoryRowCount: '1' });
    expect(await sharedCopy(receiver, later!)).toBe(true);
  }, 120_000);

  it('keeps what a full list holds, still updates it, and gives a free row to the share that waited longest', async () => {
    const receiver = await startAgent('full-list-turns-receiver');
    const author = await startAgent('full-list-turns-author', [receiver.peerId]);
    const capacity = () => author.readRfc64SwmCatalogProjectionSupervisorStatusV1()?.authorCatalogCapacity;
    const published = async (asset: SharedAssetV1) => {
      await writeCuratorPublication(author, asset);
      await finalizationRetiresTwin(author, asset);
      await author.awaitInFlightRfc64SwmInventoryObserversV1();
      await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
      await whenDelivered(author, receiver);
    };
    const held = (shares: readonly SharedAssetV1[]) => Promise.all(shares.map((asset) => sharedCopy(receiver, asset)));
    await connectBothWays(author, receiver);
    const listed = await shareMany(author, 11, 14);
    // Neither their numbers nor the order in which they come say who has waited longest: the dates do.
    const waiting = (n: number, hour: string) => (
      share(author, BigInt(n), `asset-${n}`, '1', true, 'public', false, '', new Date(`2026-07-20T${hour}:00:00.000Z`))
    );
    const last = await waiting(15, '12');
    const first = await waiting(16, '10');
    const middle = await waiting(1, '11');
    await whenDelivered(author, receiver);
    expect(memberCatalog(receiver)).toMatchObject({ inventoryRowCount: '4', catalogVersion: '4' });
    expect(await held([...listed, first!, middle!, last!])).toEqual([true, true, true, true, false, false, false]);
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled' });
    expect(projectionRepair(author)).not.toHaveProperty('waitingShares');
    expect(capacity()).toEqual({ parkedPlacements: 0, scopesAtCap: 1 });

    // A newer version of a listed share takes its row.
    const updated = await share(author, 13n, 'asset-13', '2');
    await whenDelivered(author, receiver);
    expect(await held([updated, first!])).toEqual([true, false]);

    await published(listed[1]!);
    expect(memberCatalog(receiver)).toMatchObject({ inventoryRowCount: '4' });
    expect(await held([listed[0]!, updated, listed[3]!, first!, middle!, last!])).toEqual([true, true, true, true, false, false]);
    await published(listed[0]!);
    expect(await held([updated, listed[3]!, first!, middle!, last!])).toEqual([true, true, true, true, false]);
    await published(listed[3]!);
    expect(await held([updated, first!, middle!, last!])).toEqual([true, true, true, true]);
    expect(capacity()).toEqual({ parkedPlacements: 0, scopesAtCap: 0 });
  }, 120_000);

  it.each([
    'another share comes in between',
    'the second step fails',
  ])('keeps the row of a listed share that is revised when %s', async (event) => {
    const receiver = await startAgent('full-list-revised-receiver');
    const author = await startAgent('full-list-revised-author', [receiver.peerId]);
    await connectBothWays(author, receiver);
    const between = event === 'another share comes in between';
    const listed = await shareMany(author, 11, 14);
    // The older share waits already, or takes the author past the limit after the failure.
    const older = between ? await shareMany(author, 1, 1) : [];
    await whenDelivered(author, receiver);
    const steps = author as unknown as { applyRfc64CatalogSuccessorV1: (...of: unknown[]) => Promise<unknown> };
    const step = steps.applyRfc64CatalogSuccessorV1.bind(author);
    let taken = 0;
    const applied = vi.spyOn(steps, 'applyRfc64CatalogSuccessorV1').mockImplementation(async (...of) => {
      taken += 1;
      if (between && taken === 1) {
        const before = inventoryRows(author).length;
        await share(author, 20n, 'asset-20', '1', false);
        await vi.waitFor(() => expect(inventoryRows(author)).toHaveLength(before + 1), 10_000);
      }
      if (!between && taken === 2) throw new Error('the store is busy');
      return step(...of);
    });
    // The same version with another text: its row leaves the list in one step and is back in the next.
    const revised = await share(author, 13n, 'asset-13', '1', true, 'public', false, '-revised');
    expect(taken).toBe(2);
    applied.mockRestore();
    if (!between) {
      older.push(...await shareMany(author, 1, 1));
    }
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    await whenDelivered(author, receiver);
    expect(memberCatalog(receiver)).toMatchObject({ inventoryRowCount: '4' });
    expect(await Promise.all([listed[0]!, listed[1]!, revised, listed[3]!, older[0]!].map((asset) => sharedCopy(receiver, asset))))
      .toEqual([true, true, true, true, false]);
    expect(await sharedText(receiver, revised)).toEqual(['"Member asset 13-revised"']);
  }, 120_000);

  it('keeps the row of a listed share that is being revised when the node restarts', async () => {
    const receiver = await startAgent('full-list-restart-receiver');
    const data = await nodeData('full-list-restart-author');
    const before = await startAgent('full-list-restart-author', [receiver.peerId], data);
    await connectBothWays(before, receiver);
    const listed = await shareMany(before, 11, 14);
    await whenDelivered(before, receiver);
    // Its row goes, and nothing is signed after that until the node stops.
    const steps = before as unknown as { applyRfc64CatalogSuccessorV1: (...of: unknown[]) => Promise<unknown> };
    const step = steps.applyRfc64CatalogSuccessorV1.bind(before);
    let taken = 0;
    vi.spyOn(steps, 'applyRfc64CatalogSuccessorV1').mockImplementation(async (...of) => {
      taken += 1;
      if (taken > 1) throw new Error('the store is busy');
      return step(...of);
    });
    const revised = await share(before, 13n, 'asset-13', '1', true, 'public', false, '-revised');
    const [older] = await shareMany(before, 1, 1);
    expect(memberCatalog(before)).toMatchObject({ inventoryRowCount: '3' });
    await before.stop();

    const author = await startAgent('full-list-restart-author', [receiver.peerId], data);
    await connectBothWays(author, receiver);
    const [newest] = await shareMany(author, 20, 20);
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    await whenDelivered(author, receiver);
    expect(memberCatalog(author)).toMatchObject({ inventoryRowCount: '4' });
    expect(await Promise.all([listed[0]!, listed[1]!, revised, listed[3]!, older!, newest!].map((asset) => sharedCopy(receiver, asset))))
      .toEqual([true, true, true, true, false, false]);
    expect(await sharedText(receiver, revised)).toEqual(['"Member asset 13-revised"']);
  }, 120_000);

  it.each([
    'is the only one whose time is up',
    'is found before another one whose time is up, but whose copy is still there',
  ])('goes on without a refusal after it took out an expired share that %s', async (event) => {
    const author = await startAgent('full-list-public-goes-on');
    const warnings = captured(author, 'warn');
    const alone = event.startsWith('is the only one');
    const now = new Date();
    const recent = (n: number) => share(author, BigInt(n), `asset-${n}`, '1', true, 'public', false, '', now);
    await shareMany(author, 1, alone ? 1 : 2);
    for (let n = alone ? 2 : 3; n <= 7; n++) await recent(n);
    // The first one has a row on the list. Without it there are still more than the list has room for.
    await expect(expireShares(author)).resolves.toBe(alone ? 1 : 2);
    if (!alone) await shareMany(author, 2, 2);
    await recent(8);
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(inventoryRows(author)).toHaveLength(7);
    expect(memberCatalog(author)).toMatchObject({ inventoryRowCount: '4' });
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled' });
    expect(fullLines(warnings).filter((line) => 'refused' in line)).toEqual([]);
  }, 120_000);

  it('lists a new share before it takes the expired ones off a full list', async () => {
    const receiver = await startAgent('full-list-new-first-receiver');
    const author = await startAgent('full-list-new-first-author', [receiver.peerId]);
    await connectBothWays(author, receiver);
    const old = await shareMany(author, 1, 4);
    await whenDelivered(author, receiver);
    await expireShares(author);
    const steps = author as unknown as { applyRfc64CatalogSuccessorV1: (...of: unknown[]) => Promise<unknown> };
    const step = steps.applyRfc64CatalogSuccessorV1.bind(author);
    const lists: string[][] = [];
    vi.spyOn(steps, 'applyRfc64CatalogSuccessorV1').mockImplementation(async (...of) => {
      lists.push((of[3] as SharedAssetV1[]).map((asset) => asset.seal.kaUal));
      return step(...of);
    });
    const [later] = await shareMany(author, 5, 5);
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    await whenDelivered(author, receiver);
    expect(lists.map((list) => list.length)).toEqual([3, 4, 3, 2, 1]);
    expect(lists.map((list) => list.includes(later!.kaUal))).toEqual([false, true, true, true, true]);
    expect(memberCatalog(receiver)).toMatchObject({ inventoryRowCount: '1' });
    expect(await Promise.all([later!, ...old].map((asset) => sharedCopy(receiver, asset)))).toEqual([true, false, false, false, false]);
  }, 120_000);

  it('lists a share whose name another one had, while that one still waits to leave the list', async () => {
    const author = await startAgent('full-list-same-name');
    await shareMany(author, 1, 3);
    await expireShares(author);
    const lists = signedLists(author, async () => {
      if (lists.length !== 1) return;
      // The first name stands for a new asset before its old row is off the list.
      await share(author, 7n, 'asset-1', '1', false);
      await vi.waitFor(() => expect(inventoryRows(author)).toHaveLength(2), 10_000);
    });
    const [other] = await shareMany(author, 6, 6);
    await author.awaitInFlightRfc64SwmInventoryObserversV1();
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(lists).toEqual(['1 2 3 6', '2 3 6', '2 3 6 7', '3 6 7', '6 7']);
    expect(inventoryRows(author)).toContain(other!.kaUal);
    expect(memberCatalog(author)).toMatchObject({ inventoryRowCount: '2' });
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled' });
  }, 120_000);

  it.each([
    'comes in between',
    'comes after the second step has failed',
  ])('has a revised share back on the list before a new one that %s', async (event) => {
    const author = await startAgent('full-list-revised-back');
    await shareMany(author, 2, 3);
    const steps = author as unknown as { applyRfc64CatalogSuccessorV1: (...of: unknown[]) => Promise<unknown> };
    const step = steps.applyRfc64CatalogSuccessorV1.bind(author);
    const lists: string[] = [];
    vi.spyOn(steps, 'applyRfc64CatalogSuccessorV1').mockImplementation(async (...of) => {
      lists.push((of[3] as SharedAssetV1[]).map((asset) => asset.seal.kaUal.split('/').at(-1)).join(' '));
      if (event === 'comes in between' && lists.length === 1) {
        await share(author, 1n, 'asset-1', '1', false);
        await vi.waitFor(() => expect(inventoryRows(author)).toHaveLength(3), 10_000);
      }
      // A list that cannot be signed: this failure also forgets what the node knew about the last version.
      if (event !== 'comes in between' && lists.length === 2) return step(of[0], of[1], of[2], null, ...of.slice(4));
      return step(...of);
    });
    await share(author, 3n, 'asset-3', '1', true, 'public', false, '-revised');
    if (event !== 'comes in between') await shareMany(author, 1, 1);
    await author.awaitInFlightRfc64SwmInventoryObserversV1();
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(lists.filter((list, index) => list !== lists[index - 1])).toEqual(['2', '2 3', '1 2 3']);
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled' });
  }, 120_000);

  it('lists a new share that has no room beside the expired ones for its bytes', async () => {
    const author = await startAgent('full-list-bytes');
    await shareMany(author, 1, 3);
    await expireShares(author);
    const lists = signedLists(author);
    const { limit } = bytes;
    // Room for three of these shares.
    bytes.limit = Math.floor(bytes.last * 3.5);
    try {
      await shareMany(author, 6, 6);
      await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    } finally {
      bytes.limit = limit;
    }
    expect(lists).toEqual(['2 3', '2 3 6', '3 6', '6']);
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled' });
  }, 120_000);

  it('lists a share that waits for bytes once the listed ones have expired, with nothing new shared', async () => {
    const author = await startAgent('full-list-bytes-expired');
    const warnings = captured(author, 'warn');
    await shareMany(author, 1, 1);
    const { limit } = bytes;
    // Room for two of these shares.
    bytes.limit = Math.floor(bytes.last * 2.5);
    try {
      await shareMany(author, 2, 2);
      // Its time is not up: it is shared now.
      const later = await share(author, 3n, 'asset-3', '1', true, 'public', false, '', new Date());
      await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
      expect(memberCatalog(author)).toMatchObject({ inventoryRowCount: '2' });
      expect(fullLines(warnings)).toEqual([expect.objectContaining({ waitingShares: 1, byteCap: bytes.limit })]);
      await expect(expireShares(author)).resolves.toBe(2);
      anHourLater();
      await vi.waitFor(() => expect(inventoryRows(author)).toEqual(uals([later])), { timeout: 20_000, interval: 100 });
      await vi.waitFor(() => expect(memberCatalog(author)).toMatchObject({ inventoryRowCount: '1' }), { timeout: 20_000, interval: 100 });
      await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
      expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled', inventoryRowCount: '1' });
    } finally {
      bytes.limit = limit;
    }
  }, 120_000);

  it('keeps the bytes of a revised share for it when another share comes in between', async () => {
    const author = await startAgent('full-list-bytes-revised');
    neverExpires(author);
    await shareMany(author, 1, 1);
    const { limit } = bytes;
    // Room for three of these shares.
    bytes.limit = Math.floor(bytes.last * 3.5);
    try {
      await shareMany(author, 12, 13);
      // This one waits, and comes before 13 in the order of new shares.
      await shareMany(author, 2, 2);
      await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
      const lists = signedLists(author, async () => {
        if (lists.length !== 1) return;
        await share(author, 20n, 'asset-20', '1', false);
        await vi.waitFor(() => expect(inventoryRows(author)).toHaveLength(5), 10_000);
      });
      // The same version with another text: its row leaves the list in one step and is back in the next.
      await share(author, 13n, 'asset-13', '1', true, 'public', false, '-r');
      await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
      expect(lists[0]).toBe('1 12');
      expect(lists.at(-1)).toBe('1 12 13');
      expect(memberCatalog(author)).toMatchObject({ inventoryRowCount: '3' });
    } finally {
      bytes.limit = limit;
    }
  }, 120_000);

  it('keeps the row of a revised share when an expired one that is still listed is shared again', async () => {
    const author = await startAgent('full-list-revised-returned');
    await shareMany(author, 11, 11);
    await shareMany(author, 13, 14);
    await expireShares(author);
    // Nothing is signed until the others have come: 13 with another text, 14 as it was, and two that are older.
    const steps = author as unknown as { applyRfc64CatalogTargetV1: (...of: unknown[]) => Promise<unknown> };
    const held = vi.spyOn(steps, 'applyRfc64CatalogTargetV1').mockRejectedValue(new Error('the store is busy'));
    await share(author, 13n, 'asset-13', '1', true, 'public', false, '-revised');
    await shareMany(author, 14, 14);
    await shareMany(author, 1, 1);
    expect(inventoryRows(author)).toHaveLength(3);
    held.mockRestore();
    const lists = signedLists(author, async () => {
      if (lists.length !== 1) return;
      await share(author, 11n, 'asset-11', '1', false);
      await vi.waitFor(() => expect(inventoryRows(author)).toHaveLength(5), 10_000);
    });
    await shareMany(author, 2, 2);
    await author.awaitInFlightRfc64SwmInventoryObserversV1();
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    // The fourth version is the turn of 13. It is back in the next, and the older shares take what is left.
    expect(lists).toEqual(['11 14', '11 13 14', '1 11 13 14']);
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled' });
  }, 120_000);

  it('takes the expired shares out together also when some went a short while before', async () => {
    const author = await startAgent('full-list-expired-twice');
    await shareMany(author, 1, 8);
    await expireShares(author);
    await shareMany(author, 9, 9);
    expect(inventoryRows(author)).toHaveLength(1);
    const removed = vi.spyOn(author, 'removeRfc64SwmAuthorInventoryConfirmedRowV1');
    await shareMany(author, 10, 20);
    await expireShares(author);
    const later = await shareMany(author, 21, 21);
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    // One signature for all twelve.
    expect(removed.mock.calls.map(([{ moreRows }]) => 1 + (moreRows?.length ?? 0))).toEqual([12]);
    expect(inventoryRows(author)).toEqual(uals(later));
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled', inventoryRowCount: '1' });
  }, 120_000);

  it('keeps an expired share listed while a transaction that publishes it can still be mined', async () => {
    const author = await startAgent('full-list-open-transaction');
    const [, sent] = await shareMany(author, 1, 5);
    const transaction = { txHash: '0x01', signedAtMs: Date.now(), request: { name: 'asset-2', kaUal: sent!.kaUal } };
    await keepTransaction(author.store, transaction as UnconfirmedPublish);
    await expireShares(author);
    const [next] = await shareMany(author, 6, 6);
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(inventoryRows(author)).toEqual(uals([sent!, next!]));

    await forgetTransaction(author.store, transaction.txHash);
    // The clean-up has waited for it too. By now the other share has expired as well.
    await expect(expireShares(author)).resolves.toBe(2);
    anHourLater();
    const [last] = await shareMany(author, 7, 7);
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(inventoryRows(author)).toEqual(uals([last!]));
  }, 120_000);

  it('lists the other shares when only those with private content alone take the author past the limit', async () => {
    const author = await startAgent('full-list-private-only');
    for (const n of [1n, 2n]) await share(author, n, `private-${n}`, '1', true, 'public', true);
    await shareMany(author, 3, 6);
    expect(inventoryRows(author)).toHaveLength(6);
    expect(memberCatalog(author)).toMatchObject({ inventoryRowCount: '4' });
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled' });
  }, 120_000);

  it('reads nothing while no share has expired, and takes the first expired ones out without a wait', async () => {
    const author = await startAgent('full-list-nothing-due');
    // The one kind of graph where every share above the limit is refused.
    const lane = asFinalizedPrivateLane(author);
    neverExpires(author);
    await shareMany(author, 1, 7, '1', true, 'ownerOnly');
    expect(projectionRepair(author)).toMatchObject({ outcome: 'failed', diagnostic: { kind: 'catalog_full' } });
    // No sweep has looked at a row in the store: the count starts with the first that does.
    expect(healCounts(author)).toBeUndefined();

    Object.assign((author as unknown as { config: object }).config, { sharedMemoryTtlMs: undefined });
    await expect(expireShares(author)).resolves.toBe(7);
    const later = await shareMany(author, 8, 8, '1', true, 'ownerOnly');
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    lane.mockRestore();
    expect(inventoryRows(author)).toEqual(uals(later));
    expect(healCounts(author)).toMatchObject({ finalizedRowsHealed: 7 });
  }, 120_000);

  it('keeps every listed share of a private graph registered on chain', async () => {
    const author = await startAgent('full-list-registered');
    const lane = asFinalizedPrivateLane(author);
    await shareMany(author, 1, 4, '1', true, 'ownerOnly');
    // The list as it was signed with the first four.
    const full = memberCatalog(author)!;
    expect(full).toMatchObject({ inventoryRowCount: '4', catalogVersion: '4' });
    await shareMany(author, 5, 5, '1', true, 'ownerOnly');
    expect(memberCatalog(author)).toEqual(full);
    await expect(expireShares(author)).resolves.toBe(5);
    anHourLater();
    const later = await shareMany(author, 6, 6, '1', true, 'ownerOnly');
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    lane.mockRestore();
    // The expired shares no longer count as the author's, but their rows stay on the list, which is still full.
    expect(inventoryRows(author)).toEqual(uals(later));
    expect(memberCatalog(author)).toEqual(full);
    expect(projectionRepair(author)).toMatchObject({ outcome: 'failed', diagnostic: { kind: 'catalog_full' } });
  }, 120_000);

  it('gives the row of a share that cannot be read to one that waits, and asks for it last from then on', async () => {
    const author = await startAgent('full-list-damaged');
    neverExpires(author);
    // No list is made before share 2 has lost its seal.
    const projection = vi.spyOn(author, 'requestRfc64SwmCatalogProjectionV1').mockReturnValue(true);
    const shares = await shareMany(author, 1, 6);
    await loseSeal(author, 'asset-2');
    projection.mockRestore();
    const lists = signedLists(author);
    const project = async () => {
      author.requestRfc64SwmCatalogProjectionV1({ contextGraphId: CONTEXT_GRAPH_ID, authorAddress: MEMBER });
      await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    };
    await project();
    expect(lists.at(-1)).toBe('1 3 4 5');
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled', inventoryRowCount: '4' });

    // The next attempt takes the listed rows, and reads the seal of share 2 no more.
    const query = author.store.query.bind(author.store);
    let read = 0;
    vi.spyOn(author.store, 'query').mockImplementation(async (sparql, options) => {
      if (sparql.includes(contextGraphAssertionUri(CONTEXT_GRAPH_ID, MEMBER, 'asset-2'))) read += 1;
      return query(sparql, options);
    });
    await project();
    expect([lists.length, read]).toEqual([4, 0]);
    expect(inventoryRows(author)).toEqual(uals(shares));
  }, 120_000);
});
