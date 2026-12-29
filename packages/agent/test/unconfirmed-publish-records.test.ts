// SPDX-License-Identifier: Apache-2.0
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { expect, it, vi } from 'vitest';
import { forgetRecord, keepTransaction, keepTransactionInMemory, readRecords, type UnconfirmedPublish } from '../src/late-publish-store.js';

const kaUal = 'did:dkg:mock:31337/0x1111111111111111111111111111111111111111/1';
const sent = (txHash: string, signedAtMs: number) => ({ txHash, signedAtMs, request: { kaUal, name: 'asset' } }) as UnconfirmedPublish;

it('forgets one transaction of an asset, and not one that was signed again under its hash', async () => {
  const store = new OxigraphStore();
  const [failed, again, other] = [sent('0xaa', 1), sent('0xaa', 2), sent('0xbb', 1)];
  await keepTransaction(store, other);
  await keepTransaction(store, failed);
  await keepTransaction(store, again);

  await forgetRecord(store, failed);
  expect(await readRecords(store, kaUal)).toEqual(expect.arrayContaining([again, other]));

  await forgetRecord(store, again);
  expect(await readRecords(store, kaUal)).toEqual([other]);
  await forgetRecord(store, again);
  expect(await readRecords(store, kaUal)).toEqual([other]);
  await store.close();
});

it('keeps the one that was signed again also when the store did not take it', async () => {
  const store = new OxigraphStore();
  const [failed, again] = [sent('0xaa', 1), sent('0xaa', 2)];
  await keepTransaction(store, failed);
  keepTransactionInMemory(store, again);
  // The store took this one although it gave an error: that is one transaction, not two.
  keepTransactionInMemory(store, sent('0xbb', 3));
  await keepTransaction(store, sent('0xbb', 3));

  expect(await readRecords(store, kaUal)).toEqual([sent('0xbb', 3), again, failed]);
  await forgetRecord(store, failed);
  expect(await readRecords(store, kaUal)).toContainEqual(again);
  await forgetRecord(store, again);
  expect(await readRecords(store, kaUal)).toEqual([sent('0xbb', 3)]);
  await store.close();
});

it('keeps one that is not over after all, as it turns out while the store is read', async () => {
  const store = new OxigraphStore();
  const record = sent('0xaa', 1);
  await keepTransaction(store, record);
  const remove = vi.spyOn(store, 'deleteByPattern');
  let isOver = true;
  const query = store.query.bind(store);
  vi.spyOn(store, 'query').mockImplementationOnce(async (...args) => {
    const found = await query(...args);
    isOver = false;
    return found;
  });
  await forgetRecord(store, record, () => isOver);
  expect(remove).not.toHaveBeenCalled();
  expect(await readRecords(store, kaUal)).toEqual([record]);
  await store.close();
});

it('keeps one that is signed again under the same hash just when the earlier one is forgotten', async () => {
  const store = new OxigraphStore();
  const [failed, again] = [sent('0xaa', 1), sent('0xaa', 2)];
  await keepTransaction(store, failed);
  const steps: string[] = [];
  const [query, insert, remove] = [store.query.bind(store), store.insert.bind(store), store.deleteByPattern.bind(store)];
  vi.spyOn(store, 'insert').mockImplementation(async (...args) => { steps.push('it begins to be stored'); return insert(...args); });
  vi.spyOn(store, 'deleteByPattern').mockImplementation(async (...args) => {
    const count = await remove(...args);
    steps.push('the earlier one is gone');
    return count;
  });
  let signing!: Promise<void>;
  vi.spyOn(store, 'query').mockImplementationOnce(async (...args) => {
    const found = await query(...args);
    signing = keepTransaction(store, again);
    await new Promise((resolve) => { setImmediate(resolve); }); // It has gone as far as it gets without the lock.
    steps.push('the earlier one is found');
    return found;
  });
  await forgetRecord(store, failed);
  await signing;
  expect(steps).toEqual(['the earlier one is found', 'the earlier one is gone', 'it begins to be stored']);
  expect(await readRecords(store, kaUal)).toEqual([again]);
  await store.close();
});
