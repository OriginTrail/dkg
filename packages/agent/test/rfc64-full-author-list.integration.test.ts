/**
 * GH#3134 — an author with more shares than one signed list has room for. The agents read the limit
 * from the core package; this file gives them 4 in place of 1,024.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@origintrail-official/dkg-core', async (importOriginal) => (
  { ...await importOriginal<typeof import('@origintrail-official/dkg-core')>(), MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1: 4 }
));

import {
  asFinalizedPrivateLane,
  captured,
  connectBothWays,
  expireShares,
  healCounts,
  inventoryRows,
  memberCatalog,
  projectionRepair,
  share,
  sharedCopy,
  startAgent,
  stopAgentsAfterEach,
  whenDelivered,
  type SharedAssetV1,
} from './support/rfc64-member-share-fixture.js';
import type { DKGAgent } from '../src/index.js';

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

  it('lists the other shares when only those with private content alone take the author past the limit', async () => {
    const author = await startAgent('full-list-private-only');
    for (const n of [1n, 2n]) await share(author, n, `private-${n}`, '1', true, 'public', true);
    await shareMany(author, 3, 6);
    expect(inventoryRows(author)).toHaveLength(6);
    expect(memberCatalog(author)).toMatchObject({ inventoryRowCount: '4' });
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled' });
  }, 120_000);

  it('keeps every listed share of a private graph registered on chain', async () => {
    const author = await startAgent('full-list-registered');
    const lane = asFinalizedPrivateLane(author);
    await shareMany(author, 1, 5, '1', true, 'ownerOnly');
    await expect(expireShares(author)).resolves.toBe(5);
    anHourLater();
    const later = await shareMany(author, 6, 6, '1', true, 'ownerOnly');
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    lane.mockRestore();
    // The expired shares no longer count as the author's, but their rows stay on the list, which is still full.
    expect(inventoryRows(author)).toEqual(uals(later));
    expect(memberCatalog(author)).toMatchObject({ inventoryRowCount: '4' });
    expect(projectionRepair(author)).toMatchObject({ outcome: 'failed', diagnostic: { kind: 'catalog_full' } });
  }, 120_000);
});
