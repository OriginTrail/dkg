// SPDX-License-Identifier: Apache-2.0
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { describe, expect, it, vi } from 'vitest';
import { askAndNote, dropNotes, noteMined, noteState, watchOpen, type ConfirmedOnlyError, type ReleasedState, type Settlement } from '../src/internal/settled-publish-look.js';
import { keepTransaction, openKeyOf, readRecords, type UnconfirmedPublish } from '../src/late-publish-store.js';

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

describe('two questions about a transaction at the same time', () => {
  const gone: Settlement = { state: 'gone', left: 'forgettable' };
  const pending: Settlement = { state: 'pending', retryAtMs: 0 };
  const confirmed: Settlement = { state: 'confirmed-only', error: new Error('its content is not here') as ConfirmedOnlyError };
  const other = { ...record, txHash: '0xbb' };

  function setUp() {
    const store = new OxigraphStore();
    const runtime = { released: new Map<string, ReleasedState>(), storeIsEmpty: false };
    /** A question whose answers come when the test says so. */
    const question = (about = record) => {
      const waiting: { resolve: (answer: Settlement) => void; reject: (error: Error) => void }[] = [];
      const ask = vi.fn(() => new Promise<Settlement>((resolve, reject) => { waiting.push({ resolve, reject }); }));
      const result = askAndNote(store, runtime, about, ask);
      result.catch(() => {}); // Each test looks at it itself.
      return { ask, result, answer: (answer: Settlement) => waiting.at(-1)!.resolve(answer), fail: (error: Error) => waiting.at(-1)!.reject(error) };
    };
    return { store, runtime, question };
  }

  it.each<[string, Settlement | 'mined', again: Settlement, ReleasedState | undefined]>([
    ['pending', pending, pending, 'retry'], ['pending, and awaited by new content', { state: 'pending', retryAtMs: Infinity }, pending, 'retry'],
    ['confirmed', confirmed, confirmed, undefined], ['mined', 'mined', pending, 'retry'],
    ['pending, and it is gone now', pending, gone, 'forgettable'],
  ])('asks again when "gone" comes after another one has found it %s', async (_what, found, again, state) => {
    const { store, runtime, question } = setUp();
    const older = question();
    if (found === 'mined') await noteMined(store, runtime, record);
    else {
      const newer = question();
      newer.answer(found);
      await newer.result;
    }
    older.answer(gone);
    await vi.waitFor(() => expect(older.ask).toHaveBeenCalledTimes(2));
    expect(runtime.released.get(key)).not.toBe('forgettable');
    older.answer(again);
    expect(await older.result).toEqual({ answer: again, state });
    expect(runtime.released.get(key)).toBe(state);
    expect(older.ask).toHaveBeenCalledTimes(2);
    await store.close();
  });

  it('takes "gone" at once when the other one was over before, has failed, says the same or is about another transaction', async () => {
    const { store, runtime, question } = setUp();
    const before = question();
    before.answer(pending);
    await before.result;

    const last = question();
    const [failed, same, another] = [question(), question(), question(other)];
    failed.fail(new Error('the chain is not reachable'));
    await expect(failed.result).rejects.toThrow('the chain is not reachable');
    same.answer({ state: 'gone', left: 'retry' });
    another.answer(pending);
    await Promise.all([same.result, another.result]);
    last.answer(gone);
    expect(await last.result).toEqual({ answer: gone, state: 'forgettable' });
    expect(last.ask).toHaveBeenCalledOnce();
    expect(runtime.released).toEqual(new Map([[key, 'forgettable'], [openKeyOf(other), 'retry']]));
    await store.close();
  });

  it('asks again also when one that says "gone" has ended before another one finds it open', async () => {
    const { store, question } = setUp();
    const [older, same] = [question(), question()];
    same.answer(gone);
    await same.result;
    const newer = question();
    newer.answer(pending);
    await newer.result;
    older.answer(gone);
    await vi.waitFor(() => expect(older.ask).toHaveBeenCalledTimes(2));
    older.answer(pending);
    expect((await older.result).state).toBe('retry');
    await store.close();
  });

  it('no longer counts "gone" when its note was dropped meanwhile, and counts it for one that is still kept', async () => {
    const { store, runtime } = setUp();
    const [stillCounts, ofOther] = [watchOpen(runtime, record), watchOpen(runtime, other)];
    dropNotes(runtime, new Set([key]));
    expect([stillCounts(), ofOther()]).toEqual([true, false]);
    await store.close();
  });

  it('asks again when one that has been pending for long comes after another one has found it confirmed', async () => {
    const { store, runtime, question } = setUp();
    const [older, newer] = [question(), question()];
    newer.answer(confirmed);
    await newer.result;
    older.answer(pending);
    await vi.waitFor(() => expect(older.ask).toHaveBeenCalledTimes(2));
    expect(runtime.released.size).toBe(0);
    older.answer(confirmed);
    expect(await older.result).toEqual({ answer: confirmed, state: undefined });
    await store.close();
  });

  it('notes an open one also after "gone", and stores it anew', async () => {
    const { store, runtime, question } = setUp();
    const [oldest, older, newer] = [question(), question(), question()];
    newer.answer(gone);
    await newer.result;
    older.answer(pending);
    expect(await older.result).toEqual({ answer: pending, state: 'retry' });
    // One that keeps new content waiting counts at once, whoever has found it open since.
    const awaited: Settlement = { state: 'pending', retryAtMs: Infinity };
    oldest.answer(awaited);
    expect(await oldest.result).toEqual({ answer: awaited, state: undefined });
    for (const { ask } of [oldest, older]) expect(ask).toHaveBeenCalledOnce();
    expect(runtime.released.size).toBe(0);
    expect(await readRecords(store)).toEqual([record]);
    await store.close();
  });

  it('takes one that is mined and then fails at once, whoever has found it open since, and counts it as open', async () => {
    const { store, runtime, question } = setUp();
    const failed = { state: 'failed', error: new Error('the chain is not reachable') } as const;
    const [older, newer] = [question(), question()];
    let fail!: (answer: typeof failed) => void;
    const ask = vi.fn(() => new Promise<typeof failed>((resolve) => { fail = resolve; }));
    const last = askAndNote(store, runtime, record, ask);
    newer.answer(gone);
    await newer.result;
    question(record).answer(confirmed);
    await vi.waitFor(() => expect(runtime.released.size).toBe(0));
    fail(failed);
    expect(await last).toEqual({ answer: failed, state: undefined });
    expect(ask).toHaveBeenCalledOnce();
    expect(runtime.released.size).toBe(0);
    older.answer(gone);
    await vi.waitFor(() => expect(older.ask).toHaveBeenCalledTimes(2));
    older.answer(confirmed);
    await older.result;
    expect(await readRecords(store)).toEqual([record]);
    await store.close();
  });

  it('ends for all that ask at the same time while the chain only says that it has been pending for long', async () => {
    const { store, runtime } = setUp();
    const asks = [1, 2, 3, 4].map(() => vi.fn(async () => { await new Promise((resolve) => { setImmediate(resolve); }); return pending; }));
    const results = await Promise.all(asks.map((ask) => askAndNote(store, runtime, record, ask)));
    expect(results.map(({ state }) => state)).toEqual(['retry', 'retry', 'retry', 'retry']);
    for (const [index, ask] of asks.entries()) expect(ask.mock.calls.length).toBeLessThanOrEqual(index + 1);
    await store.close();
  });
});
