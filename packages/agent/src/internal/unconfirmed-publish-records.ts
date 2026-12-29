// SPDX-License-Identifier: Apache-2.0

/** The signed publish transactions whose fate is not settled yet, as `late-publish-record.ts` keeps them in the store. */

import { withKeyedLocks, type KnowledgeAssetVmPublishRequest } from '@origintrail-official/dkg-publisher';
import { deleteByPatternWithoutCount, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import type { DirectUpdateRequest } from '../late-direct-update.js';

/** Node-local: `urn:dkg:local:*` graphs are never served or synced. */
const GRAPH = 'urn:dkg:local:unconfirmed-publishes';
const UAL = `${GRAPH}:ual`;
const RECORD = `${GRAPH}:record`;
/** The record of a direct update. Releases before 10.2.7 can't settle one, and don't look for this name. */
const DIRECT_RECORD = `${GRAPH}:direct-record`;

export interface UnconfirmedPublish {
  readonly txHash: string;
  readonly signedAtMs: number;
  /** One without a name is a direct update. */
  readonly request: (KnowledgeAssetVmPublishRequest | DirectUpdateRequest) & { readonly kaUal: string };
}

const subjectOf = (txHash: string): string => `${GRAPH}:${txHash.toLowerCase()}`;

/** A publish that is signed again can have the hash of the earlier one, and is awaited anew. */
export const openKeyOf = ({ txHash, signedAtMs }: Pick<UnconfirmedPublish, 'txHash' | 'signedAtMs'>): string => `${txHash} ${signedAtMs}`;

/** By store and transaction: only this node writes these records, and not all stores can read and delete in one step. */
const locksByStore = new WeakMap<TripleStore, Map<string, Promise<void>>>();
function withRecordLock(store: TripleStore, txHash: string, task: () => Promise<void>): Promise<void> {
  const locks = locksByStore.get(store) ?? new Map<string, Promise<void>>();
  locksByStore.set(store, locks);
  return withKeyedLocks(locks, [subjectOf(txHash)], task);
}

/** By store and {@link openKeyOf}: those of {@link keepAnew} that the store has not taken yet. */
const owedByStore = new WeakMap<TripleStore, Map<string, UnconfirmedPublish>>();
const owedOf = (store: TripleStore): UnconfirmedPublish[] => [...owedByStore.get(store)?.values() ?? []];

const recordQuad = (record: UnconfirmedPublish): Quad => ({
  graph: GRAPH, subject: subjectOf(record.txHash), predicate: record.request.name === undefined ? DIRECT_RECORD : RECORD,
  // base64url: the request holds user text, and this needs no literal escaping.
  object: `"${Buffer.from(JSON.stringify(record), 'utf8').toString('base64url')}"`,
});

/** `isStillNeeded` is asked right before the insert, which waits for the lock. */
export async function keepTransaction(store: TripleStore, record: UnconfirmedPublish, isStillNeeded: () => boolean = () => true): Promise<void> {
  await withRecordLock(store, record.txHash, async () => {
    if (!isStillNeeded()) return;
    await store.insert([
      { graph: GRAPH, subject: subjectOf(record.txHash), predicate: UAL, object: `"${record.request.kaUal}"` }, recordQuad(record),
    ]);
    owedByStore.get(store)?.delete(openKeyOf(record));
  });
}

/**
 * Keep one that can be deleted by now. When the store fails, this rejects, but the transaction counts as kept for every
 * reader here, and {@link readAllRecords} stores it.
 */
export async function keepAnew(store: TripleStore, record: UnconfirmedPublish): Promise<void> {
  const owed = owedByStore.get(store) ?? new Map<string, UnconfirmedPublish>();
  owedByStore.set(store, owed);
  owed.set(openKeyOf(record), record);
  await keepTransaction(store, record);
}

const deleteRecords = (store: TripleStore, txHash: string): Promise<void> => (
  deleteByPatternWithoutCount(store, { graph: GRAPH, subject: subjectOf(txHash) }));

/** Forget every signing of the transaction: the asset is recorded with it. */
export async function forgetTransaction(store: TripleStore, txHash: string): Promise<void> {
  for (const record of owedOf(store)) {
    if (subjectOf(record.txHash) === subjectOf(txHash)) owedByStore.get(store)?.delete(openKeyOf(record));
  }
  // After an insert of one that is on its way, which would bring it back.
  await withRecordLock(store, txHash, () => deleteRecords(store, txHash));
}

/** Whether any transaction of the asset is kept, also one that is over and only waits to be forgotten. */
export async function hasUnconfirmedPublish(store: TripleStore, kaUal: string): Promise<boolean> {
  return (await readRecords(store, kaUal)).length > 0;
}

/**
 * Forget this one, and not a publish that was signed again meanwhile under the same hash. `isStillOver` is asked right
 * before the delete, which waits for the lock and for the store.
 */
export async function forgetRecord(store: TripleStore, record: UnconfirmedPublish, isStillOver: () => boolean = () => true): Promise<void> {
  const { txHash, request } = record;
  await withRecordLock(store, txHash, async () => {
    const kept = (await readRecords(store, request.kaUal)).filter((one) => one.txHash === txHash);
    if (!kept.some((one) => openKeyOf(one) === openKeyOf(record)) || !isStillOver()) return;
    owedByStore.get(store)?.delete(openKeyOf(record));
    if (kept.length === 1) await deleteRecords(store, txHash);
    else await store.delete([recordQuad(record)]);
  });
}

/** Undefined for one that this version cannot read. */
function recordOf(stored: string | undefined): UnconfirmedPublish | undefined {
  try {
    const record = JSON.parse(Buffer.from(stored!.split('"')[1]!, 'base64url').toString('utf8')) as UnconfirmedPublish;
    const isWhole = typeof record.txHash === 'string' && typeof record.signedAtMs === 'number' && typeof record.request.kaUal === 'string';
    return isWhole ? record : undefined;
  } catch {
    return undefined;
  }
}

/** Newest first. Rejects when one of them cannot be read; with `onUnreadable`, that gets the reason, and the others are returned. */
export async function readRecords(store: TripleStore, kaUal?: string, onUnreadable?: (why: string) => void): Promise<UnconfirmedPublish[]> {
  // The store can take one of them while it is asked. That one is in neither the answer nor what is owed after it.
  const owedBefore = owedOf(store);
  const found = await store.query(
    `SELECT ${kaUal ? '' : '?ual '}?record WHERE { GRAPH <${GRAPH}> { ?tx <${RECORD}>|<${DIRECT_RECORD}> ?record ; <${UAL}> ${kaUal ? `"${kaUal}"` : '?ual'} } }`,
    { source: 'agent.latePublish.records' },
  );
  const records: UnconfirmedPublish[] = [];
  for (const row of found.type === 'bindings' ? found.bindings : []) {
    const record = recordOf(row['record']);
    if (record) {
      records.push(record);
      continue;
    }
    const why = `A publish transaction that this node keeps for ${kaUal ?? row['ual']?.split('"')[1]} cannot be read`;
    if (!onUnreadable) throw new Error(why);
    onUnreadable(why);
  }
  const known = new Set(records.map(openKeyOf));
  for (const record of [...owedBefore, ...owedOf(store)]) {
    if ((kaUal && record.request.kaUal !== kaUal) || known.has(openKeyOf(record))) continue;
    known.add(openKeyOf(record));
    records.push(record);
  }
  return records.sort((a, b) => b.signedAtMs - a.signedAtMs);
}

/** The same for all assets, after another try to store what the store has not taken. One that cannot be read stops none of the others. */
export async function readAllRecords(store: TripleStore, onUnreadable: (why: string) => void = () => undefined): Promise<UnconfirmedPublish[]> {
  for (const record of owedOf(store)) {
    // It can be forgotten while another one is stored.
    await keepTransaction(store, record, () => owedByStore.get(store)?.has(openKeyOf(record)) === true).catch(() => undefined);
  }
  return readRecords(store, undefined, onUnreadable);
}
