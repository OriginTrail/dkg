// SPDX-License-Identifier: Apache-2.0
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { expect, it, vi } from 'vitest';
import { forgetRecord, forgetTransaction, keepAnew, keepTransaction, keepTransactionInMemory, readAllRecords, readRecords, readRecordsIfAllAreKnown, type UnconfirmedPublish } from '../src/late-publish-store.js';
import { openLaneStore } from './_helpers/lane-store.js';

const kaUal = 'did:dkg:mock:31337/0x1111111111111111111111111111111111111111/1';
const sent = (txHash: string, signedAtMs: number) => ({ txHash, signedAtMs, request: { kaUal, name: 'asset' } }) as UnconfirmedPublish;

it.each([['a publish', 'record', { kaUal, name: 'asset' }], ['a direct update', 'direct-record', { kaUal }]])('reads and forgets %s as earlier releases have stored it', async (_what, kind, request) => {
  const store = new OxigraphStore();
  const graph = 'urn:dkg:local:unconfirmed-publishes'; // As text: the names in the code can change with the code.
  const record = { txHash: '0xaa', signedAtMs: 1, request };
  await store.insert([
    { graph, subject: `${graph}:0xaa`, predicate: `${graph}:ual`, object: `"${kaUal}"` },
    { graph, subject: `${graph}:0xaa`, predicate: `${graph}:${kind}`, object: `"${Buffer.from(JSON.stringify(record)).toString('base64url')}"` },
  ]);
  expect(await readRecords(store, kaUal)).toEqual([record]);
  expect(await readAllRecords(store)).toEqual([record]);
  await forgetRecord(store, record as UnconfirmedPublish);
  expect(await store.query(`SELECT ?s WHERE { GRAPH <${graph}> { ?s ?p ?o } }`)).toMatchObject({ bindings: [] });
  await store.close();
});

it.each([
  ['no JSON', 'damaged'], ['null', null], ['without its hash', { signedAtMs: 1, request: { kaUal } }],
  ['without its time', { txHash: '0xbb', request: { kaUal } }], ['without its request', { txHash: '0xbb', signedAtMs: 1 }],
  ['without its asset', { txHash: '0xbb', signedAtMs: 1, request: {} }],
])('reads the transactions of the other assets when one is damaged (%s), and none of that asset', async (_what, damaged) => {
  const store = new OxigraphStore();
  const graph = 'urn:dkg:local:unconfirmed-publishes';
  const [whole, other] = [sent('0xaa', 1), 'did:dkg:mock:31337/0x1111111111111111111111111111111111111111/2'];
  await keepTransaction(store, whole);
  await store.insert([
    { graph, subject: `${graph}:0xbb`, predicate: `${graph}:ual`, object: `"${other}"` },
    { graph, subject: `${graph}:0xbb`, predicate: `${graph}:record`,
      object: `"${typeof damaged === 'string' ? damaged : Buffer.from(JSON.stringify(damaged)).toString('base64url')}"` },
  ]);
  const why = `A publish transaction that this node keeps for ${other} cannot be read`;
  const onUnreadable = vi.fn();
  expect(await readAllRecords(store, onUnreadable)).toEqual([whole]);
  expect(onUnreadable.mock.calls).toEqual([[why]]);
  expect(await readAllRecords(store)).toEqual([whole]);
  expect(await readRecords(store, kaUal)).toEqual([whole]);
  await expect(readRecords(store, other)).rejects.toThrow(why);
  await store.close();
});

it('forgets one transaction of an asset, and not one that was signed again under its hash', async () => {
  const store = new OxigraphStore();
  const [failed, again, other] = [sent('0xaa', 1), sent('0xaa', 2), sent('0xbb', 1)];
  await keepTransaction(store, other);
  await keepTransaction(store, failed);
  await keepTransaction(store, again);

  await forgetRecord(store, failed);
  expect(await readRecords(store, kaUal)).toEqual([again, other]);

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
  const remove = vi.spyOn(store, 'deleteByPatternWithoutCount');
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
  const [query, insert, remove] = [store.query.bind(store), store.insert.bind(store), store.deleteByPatternWithoutCount.bind(store)];
  vi.spyOn(store, 'insert').mockImplementation(async (...args) => { steps.push('it begins to be stored'); return insert(...args); });
  vi.spyOn(store, 'deleteByPatternWithoutCount').mockImplementation(async (...args) => {
    await remove(...args);
    steps.push('the earlier one is gone');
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

it('counts one that has to be kept anew as kept while the store fails, and stores it later', async () => {
  const store = new OxigraphStore();
  const [record, other] = [sent('0xaa', 2), sent('0xbb', 1)];
  await keepTransaction(store, other);
  const inserts = vi.spyOn(store, 'insert').mockRejectedValue(new Error('the disk is full'));
  const rows = () => store.countQuads('urn:dkg:local:unconfirmed-publishes');
  await expect(keepAnew(store, record)).rejects.toThrow('the disk is full');
  expect(await readRecords(store, kaUal)).toEqual([record, other]);
  expect(await readRecords(store, 'did:dkg:mock:31337/0x1111111111111111111111111111111111111111/2')).toEqual([]);
  expect(await readAllRecords(store), 'the store still fails').toEqual([record, other]);
  expect(await rows()).toBe(2);

  inserts.mockRestore();
  expect(await readAllRecords(store)).toEqual([record, other]);
  expect(await rows()).toBe(4);
  // It is in the store alone now, and forgotten like any other.
  await store.deleteByPattern({ graph: 'urn:dkg:local:unconfirmed-publishes' });
  expect(await readRecords(store)).toEqual([]);
  await store.close();
});

it('counts one only once that the store still has and does not take again', async () => {
  const store = new OxigraphStore();
  const record = sent('0xaa', 1);
  await keepTransaction(store, record);
  vi.spyOn(store, 'insert').mockRejectedValueOnce(new Error('the disk is full'));
  await expect(keepAnew(store, record)).rejects.toThrow('the disk is full');
  expect(await readRecords(store, kaUal)).toEqual([record]);
  await forgetRecord(store, record);
  expect(await readAllRecords(store)).toEqual([]);
  await store.close();
});

it.each(['is stored by the timer', 'has to be kept anew'] as const)('finds one that %s while the store is asked', async (meanwhile) => {
  const store = new OxigraphStore();
  const [record, other] = [sent('0xaa', 2), sent('0xbb', 1)];
  await keepTransaction(store, other);
  const keepWithoutStore = async () => {
    vi.spyOn(store, 'insert').mockRejectedValueOnce(new Error('the disk is full'));
    await expect(keepAnew(store, record)).rejects.toThrow('the disk is full');
  };
  const query = store.query.bind(store);
  for (const read of [() => readRecords(store, kaUal), () => readRecords(store)]) {
    await forgetTransaction(store, record.txHash);
    if (meanwhile === 'is stored by the timer') await keepWithoutStore();
    vi.spyOn(store, 'query').mockImplementationOnce(async (...args) => {
      const found = await query(...args);
      if (meanwhile === 'is stored by the timer') expect(await readAllRecords(store)).toEqual([record, other]);
      else await keepWithoutStore();
      return found;
    });
    expect(await read()).toEqual([record, other]);
    expect(await store.countQuads('urn:dkg:local:unconfirmed-publishes')).toBe(meanwhile === 'is stored by the timer' ? 4 : 2);
  }
  await store.close();
});

it.each([
  ['alone', forgetRecord], ['with its transaction', (store: OxigraphStore, { txHash }: UnconfirmedPublish) => forgetTransaction(store, txHash)],
] as const)('does not bring back one that is forgotten (%s) while the timer stores another', async (_how, forget) => {
  const store = new OxigraphStore();
  const [first, second] = [sent('0xaa', 2), sent('0xbb', 1)];
  const failing = vi.spyOn(store, 'insert').mockRejectedValue(new Error('the disk is full'));
  for (const record of [first, second]) await expect(keepAnew(store, record)).rejects.toThrow('the disk is full');
  failing.mockRestore();
  const insert = store.insert.bind(store);
  vi.spyOn(store, 'insert').mockImplementationOnce(async (...args) => {
    await forget(store, second);
    return insert(...args);
  });
  expect(await readAllRecords(store)).toEqual([first]);
  expect(await store.countQuads('urn:dkg:local:unconfirmed-publishes')).toBe(2);
  await store.close();
});

it('does not bring back one that is being forgotten when the timer comes to store it', async () => {
  const store = new OxigraphStore();
  const record = sent('0xaa', 1);
  vi.spyOn(store, 'insert').mockRejectedValueOnce(new Error('the disk is full'));
  await expect(keepAnew(store, record)).rejects.toThrow('the disk is full');
  const query = store.query.bind(store);
  let turn!: Promise<unknown>;
  vi.spyOn(store, 'query').mockImplementationOnce(async (...args) => {
    const found = await query(...args);
    turn = readAllRecords(store); // It waits for the lock.
    await new Promise((resolve) => { setImmediate(resolve); });
    return found;
  });
  await forgetRecord(store, record);
  expect(await turn).toEqual([]);
  expect(await store.countQuads('urn:dkg:local:unconfirmed-publishes')).toBe(0);
  await store.close();
});

it('forgets a transaction whose record is on its way to the store', async () => {
  const store = new OxigraphStore();
  const insert = store.insert.bind(store);
  vi.spyOn(store, 'insert').mockImplementationOnce(async (...args) => {
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    return insert(...args);
  });
  const keeping = keepTransaction(store, sent('0xaa', 1));
  await forgetTransaction(store, '0xaa');
  await keeping;
  expect(await readRecords(store)).toEqual([]);
  expect(await store.countQuads('urn:dkg:local:unconfirmed-publishes')).toBe(0);
  await store.close();
});

it('forgets one that the store has never taken', async () => {
  const store = new OxigraphStore();
  const record = sent('0xaa', 1);
  vi.spyOn(store, 'insert').mockRejectedValueOnce(new Error('the disk is full'));
  await expect(keepAnew(store, record)).rejects.toThrow('the disk is full');
  await forgetRecord(store, record);
  expect(await readAllRecords(store)).toEqual([]);
  await store.close();
});

it('forgets one signing alone, of each kind that has the same hash', async () => {
  const { store, close } = await openLaneStore();
  try {
    const signed = [
      sent('0xaa', 3),
      { ...sent('0xaa', 2), request: { kaUal } } as UnconfirmedPublish,
      { ...sent('0xaa', 1), request: { kaUal, name: 'asset "é"', recordedFromChain: true } } as UnconfirmedPublish,
    ];
    for (const record of signed) await keepTransaction(store, record);
    expect(await readRecords(store, kaUal)).toEqual(signed);
    for (const [index, record] of signed.entries()) {
      await forgetRecord(store, record);
      expect(await readRecords(store, kaUal)).toEqual(signed.slice(index + 1));
    }
    expect(await store.countQuads('urn:dkg:local:unconfirmed-publishes')).toBe(0);
  } finally {
    await close();
  }
});

it('does not store one again that is forgotten while another is stored', async () => {
  const store = new OxigraphStore();
  const [first, second] = [sent('0xaa', 2), sent('0xbb', 1)];
  const insert = store.insert.bind(store);
  const inserts = vi.spyOn(store, 'insert').mockRejectedValue(new Error('the disk is full'));
  for (const record of [first, second]) await expect(keepAnew(store, record)).rejects.toThrow('the disk is full');
  inserts.mockImplementation(insert).mockImplementationOnce(async (...args) => {
    await forgetRecord(store, second);
    return insert(...args);
  });
  expect(await readAllRecords(store)).toEqual([first]);
  await store.close();
});

it('tells when one of an asset is kept in a form that this version does not know', async () => {
  const { store, close } = await openLaneStore();
  const graph = 'urn:dkg:local:unconfirmed-publishes';
  const rows = (hash: string, kind?: string) => [
    { graph, subject: `${graph}:${hash}`, predicate: `${graph}:ual`, object: `"${kaUal}"` },
    ...kind ? [{ graph, subject: `${graph}:${hash}`, predicate: `${graph}:${kind}`, object: '"e30"' }] : [],
  ];
  try {
    expect(await readRecordsIfAllAreKnown(store, kaUal)).toEqual([]);
    const known = [sent('0xaa', 3), { ...sent('0xaa', 2), request: { kaUal } } as UnconfirmedPublish,
      { ...sent('0xbb', 1), request: { kaUal, name: 'asset', recordedFromChain: true } } as UnconfirmedPublish];
    for (const record of known) await keepTransaction(store, record);
    await keepTransaction(store, { ...sent('0xdd', 4), request: { kaUal: `${kaUal}2`, name: 'other' } } as UnconfirmedPublish);
    expect(await readRecordsIfAllAreKnown(store, kaUal)).toEqual(known);
    for (const unknown of [rows('0xcc', 'later-record'), rows('0xaa', 'later-record'), rows('0xcc')]) {
      await store.insert(unknown);
      expect(await readRecordsIfAllAreKnown(store, kaUal)).toBeUndefined();
      expect(await readRecords(store, kaUal)).toEqual(known);
      await store.delete(unknown.slice(-1));
      if (unknown[0]!.subject.endsWith('cc')) await store.deleteByPattern({ graph, subject: `${graph}:0xcc` });
    }
    expect(await readRecordsIfAllAreKnown(store, kaUal)).toEqual(known);
    keepTransactionInMemory(store, sent('0xee', 5));
    expect(await readRecordsIfAllAreKnown(store, kaUal)).toEqual([sent('0xee', 5), ...known]);
  } finally {
    await close();
  }
});

it('keeps one that the store has not taken when it is signed again under the same hash, and that one is forgotten', async () => {
  const store = new OxigraphStore();
  const [pending, again] = [sent('0xaa', 1), sent('0xaa', 2)];
  vi.spyOn(store, 'insert').mockRejectedValueOnce(new Error('the disk is full'));
  await expect(keepAnew(store, pending)).rejects.toThrow('the disk is full');
  await keepTransaction(store, again);
  expect(await readRecords(store, kaUal)).toEqual([again, pending]);
  await forgetRecord(store, again);
  expect(await readRecords(store, kaUal)).toEqual([pending]);
  expect(await readAllRecords(store)).toEqual([pending]);
  expect(await store.countQuads('urn:dkg:local:unconfirmed-publishes')).toBe(2);
  await store.close();
});

it('forgets one that the store has not taken beside another of the same hash, and both at once', async () => {
  const store = new OxigraphStore();
  const [failed, again, other] = [sent('0xaa', 1), sent('0xaa', 2), sent('0xbb', 1)];
  await keepTransaction(store, again);
  const inserts = vi.spyOn(store, 'insert').mockRejectedValue(new Error('the disk is full'));
  for (const record of [failed, other]) await expect(keepAnew(store, record)).rejects.toThrow('the disk is full');
  await forgetRecord(store, failed);
  expect(await readAllRecords(store)).toEqual([again, other]);
  await expect(keepAnew(store, failed)).rejects.toThrow('the disk is full');
  await forgetTransaction(store, '0xAA');
  expect(await readAllRecords(store)).toEqual([other]);
  inserts.mockRestore();
  expect(await readAllRecords(store)).toEqual([other]);
  await store.close();
});

it('does not lose one that has to be kept anew just when another of its hash is forgotten, and that the store does not take', async () => {
  const store = new OxigraphStore();
  const [pending, failed] = [sent('0xaa', 1), sent('0xaa', 2)];
  await keepTransaction(store, failed);
  const query = store.query.bind(store);
  let keeping!: Promise<unknown>;
  vi.spyOn(store, 'query').mockImplementationOnce(async (...args) => {
    const found = await query(...args);
    vi.spyOn(store, 'insert').mockRejectedValueOnce(new Error('the disk is full'));
    keeping = keepAnew(store, pending).catch((error: Error) => error.message);
    return found;
  });
  await forgetRecord(store, failed);
  expect(await keeping).toBe('the disk is full');
  expect(await readAllRecords(store)).toEqual([pending]);
  await store.close();
});
