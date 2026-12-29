// SPDX-License-Identifier: Apache-2.0
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { expect, it } from 'vitest';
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
