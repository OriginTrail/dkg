// SPDX-License-Identifier: Apache-2.0
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { expect, it, vi } from 'vitest';
import { noteState, type ReleasedState } from '../src/internal/settled-publish-look.js';
import { keepTransaction, openKeyOf, readRecords, type UnconfirmedPublish } from '../src/internal/unconfirmed-publish-records.js';

const record = { txHash: '0xaa', signedAtMs: 1, request: { kaUal: 'did:dkg:mock:31337/0x1111111111111111111111111111111111111111/1', name: 'asset' } } as UnconfirmedPublish;
const key = openKeyOf(record);

/** Its clean-up has just deleted the transaction, and a turn of the timer has found the store empty. */
it.each<[before: ReleasedState | undefined, now: ReleasedState | undefined, isRecorded: boolean, isKept: boolean]>([
  ['forgettable', undefined, false, true], ['forgettable', 'retry', false, true],
  ['replaced', undefined, false, true], ['replaced', 'retry', false, true],
  // The asset is recorded with it, it is still over, or no clean-up has begun.
  ['forgettable', undefined, true, false], ['forgettable', 'replaced', false, false], ['replaced', 'forgettable', false, false],
  ['retry', undefined, false, false], [undefined, 'retry', false, false], [undefined, 'forgettable', false, false],
])('a transaction that was %s and is %s now (its asset recorded: %s) is kept anew: %s', async (before, now, isRecorded, isKept) => {
  const store = new OxigraphStore();
  const runtime = { released: new Map(before === undefined ? [] : [[key, before]]), storeIsEmpty: true };
  await noteState(store, runtime, record, now, isRecorded);
  expect(runtime.released.get(key)).toBe(now);
  expect(await readRecords(store)).toEqual(isKept ? [record] : []);
  expect(runtime.storeIsEmpty).toBe(!isKept);
  await store.close();
});

it('a transaction that cannot be stored again is still kept, and the timer has to look', async () => {
  const store = new OxigraphStore();
  vi.spyOn(store, 'insert').mockRejectedValueOnce(new Error('the disk is full'));
  const runtime = { released: new Map([[key, 'forgettable' as const]]), storeIsEmpty: true };
  await expect(noteState(store, runtime, record, 'retry')).rejects.toThrow('the disk is full');
  expect(await readRecords(store)).toEqual([record]);
  expect(runtime.storeIsEmpty).toBe(false);
  await store.close();
});

it('a transaction that is still in the store is there once', async () => {
  const store = new OxigraphStore();
  await keepTransaction(store, record);
  await noteState(store, { released: new Map([[key, 'forgettable' as const]]), storeIsEmpty: false }, record, undefined);
  expect(await readRecords(store)).toEqual([record]);
  await store.close();
});
