// SPDX-License-Identifier: Apache-2.0

/** Where the transactions of `late-publish-record.ts` are kept: in the node's store, and in memory while that does not take one. */
import { deleteByPatternWithoutCount, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { withKeyedLocks, type KnowledgeAssetVmPublishRequest } from '@origintrail-official/dkg-publisher';
import type { DirectUpdateRequest } from './late-direct-update.js';
import type { ChainRecordedRequest } from './late-chain-recorded-publish.js';

/** Node-local: `urn:dkg:local:*` graphs are never served or synced. */
const GRAPH = 'urn:dkg:local:unconfirmed-publishes';
const UAL = `${GRAPH}:ual`;
export { GRAPH as UNCONFIRMED_PUBLISHES_GRAPH, UAL as UNCONFIRMED_PUBLISH_UAL };
const RECORD = `${GRAPH}:record`;
/** The record of a direct update. Releases before 10.2.7 can't settle one, and don't look for this name. */
const DIRECT_RECORD = `${GRAPH}:direct-record`;
/** The record of a publish that only the chain's version can record. Releases before 10.2.9 don't look for this name. */
const CHAIN_RECORDED = `${GRAPH}:chain-recorded`;

/** Shares are kept apart by context graph and sub-graph. */
export interface ShareGraph {
  readonly contextGraphId: string;
  readonly subGraphName?: string;
}

export interface UnconfirmedPublish {
  readonly txHash: string;
  readonly signedAtMs: number;
  /** One without a name is a direct update. */
  readonly request: (KnowledgeAssetVmPublishRequest | DirectUpdateRequest | ChainRecordedRequest) & { readonly kaUal: string };
}

/** It says what the private part is, and who may read it. */
export type DescribedRequest = Exclude<UnconfirmedPublish['request'], ChainRecordedRequest>;

type Store = Pick<TripleStore, 'insert' | 'query' | 'delete' | 'deleteByPattern'>;

/**
 * By store and signing: those that the store did not take. They are gone after a restart. `isOwed`: {@link readAllRecords}
 * stores it. The publish that signs one tries that itself, and has only a part of the record at first.
 */
const inMemory = new WeakMap<object, Map<string, { readonly record: UnconfirmedPublish; readonly isOwed: boolean }>>();
const memoryKeyOf = (txHash: string, signedAtMs: number): string => `${txHash.toLowerCase()} ${signedAtMs}`;

const subjectOf = (txHash: string): string => `${GRAPH}:${txHash.toLowerCase()}`;

/** A publish that is signed again can have the hash of the earlier one, and is awaited anew. */
export const openKeyOf = ({ txHash, signedAtMs }: Pick<UnconfirmedPublish, 'txHash' | 'signedAtMs'>): string => `${txHash} ${signedAtMs}`;

/** By store and transaction: only this node writes these records, and not all stores can read and delete in one step. */
const locksByStore = new WeakMap<object, Map<string, Promise<void>>>();
function withRecordLock(store: object, txHash: string, task: () => Promise<void>): Promise<void> {
  const locks = locksByStore.get(store) ?? new Map<string, Promise<void>>();
  locksByStore.set(store, locks);
  return withKeyedLocks(locks, [subjectOf(txHash)], task);
}

const recordQuad = (record: UnconfirmedPublish): Quad => ({
  graph: GRAPH, subject: subjectOf(record.txHash),
  predicate: 'recordedFromChain' in record.request ? CHAIN_RECORDED : record.request.name === undefined ? DIRECT_RECORD : RECORD,
  // base64url: the request holds user text, and this needs no literal escaping.
  object: `"${Buffer.from(JSON.stringify(record), 'utf8').toString('base64url')}"`,
});

/** `isStillNeeded` is asked right before the insert, which waits for the lock. */
export async function keepTransaction(store: Store, record: UnconfirmedPublish, isStillNeeded: () => boolean = () => true): Promise<void> {
  await withRecordLock(store, record.txHash, async () => {
    if (!isStillNeeded()) return;
    await store.insert([
      { graph: GRAPH, subject: subjectOf(record.txHash), predicate: UAL, object: `"${record.request.kaUal}"` }, recordQuad(record),
    ]);
    dropFromMemory(store, record.txHash, record.signedAtMs);
  });
}

/**
 * Keep one that can be deleted by now. When the store fails, this rejects, but the transaction counts as kept for every
 * reader here, and {@link readAllRecords} stores it.
 */
export async function keepAnew(store: Store, record: UnconfirmedPublish): Promise<void> {
  keepTransactionInMemory(store, record, true);
  await keepTransaction(store, record);
}

export function keepTransactionInMemory(store: object, record: UnconfirmedPublish, isOwed = false): void {
  const records = inMemory.get(store) ?? new Map<string, { record: UnconfirmedPublish; isOwed: boolean }>();
  inMemory.set(store, records.set(memoryKeyOf(record.txHash, record.signedAtMs), { record, isOwed }));
}

/** The store has it by now, or it is forgotten: one signing, or all of the hash. */
export function dropFromMemory(store: object, txHash: string, signedAtMs?: number): void {
  const records = inMemory.get(store);
  for (const [key, { record }] of records ?? []) {
    if (key === memoryKeyOf(txHash, signedAtMs ?? record.signedAtMs)) records!.delete(key);
  }
}

const deleteRecords = (store: Store, txHash: string): Promise<void> => (
  deleteByPatternWithoutCount(store, { graph: GRAPH, subject: subjectOf(txHash) }));

/** Forget every signing of the transaction: the asset is recorded with it. */
export async function forgetTransaction(store: Store, txHash: string): Promise<void> {
  dropFromMemory(store, txHash);
  // After an insert of one that is on its way, which would bring it back.
  await withRecordLock(store, txHash, () => deleteRecords(store, txHash));
}

/**
 * Forget this one, and not a publish that was signed again meanwhile under the same hash. `isStillOver` is asked right
 * before the delete, which waits for the lock and for the store.
 */
export async function forgetRecord(store: Store, record: UnconfirmedPublish, isStillOver: () => boolean = () => true): Promise<void> {
  const { txHash, signedAtMs, request } = record;
  await withRecordLock(store, txHash, async () => {
    const kept = (await readRecords(store, request.kaUal)).filter((one) => one.txHash === txHash);
    // One signing can have two records, when its first write gave an error and was done all the same.
    const goes = kept.filter((one) => one.signedAtMs === signedAtMs);
    if (goes.length === 0 || !isStillOver()) return;
    // Only this one: another can be kept in memory since the read, and waits for the lock.
    dropFromMemory(store, txHash, signedAtMs);
    if (goes.length === kept.length) await deleteRecords(store, txHash);
    else await store.delete(goes.map(recordQuad));
  });
}

/** Binds `?record` to each kept transaction, of one asset or of all. */
export const recordsPattern = (kaUal?: string): string =>
  `GRAPH <${GRAPH}> { ?tx <${RECORD}>|<${DIRECT_RECORD}>|<${CHAIN_RECORDED}> ?record ; <${UAL}> ${kaUal ? `"${kaUal}"` : '?ual'} }`;

/** Undefined for one that this version cannot read. */
function readableRecordOf(binding: string | undefined): UnconfirmedPublish | undefined {
  try {
    const record = JSON.parse(Buffer.from(binding!.split('"')[1]!, 'base64url').toString('utf8')) as UnconfirmedPublish;
    const isWhole = typeof record.txHash === 'string' && typeof record.signedAtMs === 'number' && typeof record.request.kaUal === 'string';
    return isWhole ? record : undefined;
  } catch {
    return undefined;
  }
}

const unreadable = (kaUal?: string): string => `A publish transaction that this node keeps${kaUal ? ` for ${kaUal}` : ''} cannot be read`;

/** Throws for one that this version cannot read. */
export function recordOf(binding: string, kaUal?: string): UnconfirmedPublish {
  const record = readableRecordOf(binding);
  if (!record) throw new Error(unreadable(kaUal));
  return record;
}

export const recordsInMemory = (store: object, kaUal?: string): UnconfirmedPublish[] =>
  [...inMemory.get(store)?.values() ?? []].map(({ record }) => record).filter(({ request }) => kaUal === undefined || request.kaUal === kaUal);

/** Newest first. Rejects when one of them cannot be read; with `onUnreadable`, that gets the reason, and the others are returned. */
export async function readRecords(store: Store, kaUal?: string, onUnreadable?: (why: string) => void): Promise<UnconfirmedPublish[]> {
  const before = recordsInMemory(store, kaUal);
  const found = await store.query(
    `SELECT ${kaUal ? '' : '?ual '}?record WHERE { ${recordsPattern(kaUal)} }`, { source: 'agent.latePublish.records' });
  const stored = (found.type === 'bindings' ? found.bindings : []).flatMap((row) => {
    const record = readableRecordOf(row['record']);
    if (record) return [record];
    const why = unreadable(kaUal ?? row['ual']?.split('"')[1]);
    if (!onUnreadable) throw new Error(why);
    onUnreadable(why);
    return [];
  });
  return withThoseInMemory(store, stored, before, kaUal);
}

/** The same for an asset; `undefined` when one of its transactions is kept in a form that this version does not know. */
export async function readRecordsIfAllAreKnown(store: Store, kaUal: string): Promise<UnconfirmedPublish[] | undefined> {
  const before = recordsInMemory(store, kaUal);
  const found = await store.query(
    `SELECT ?kind ?record WHERE { GRAPH <${GRAPH}> { ?tx <${UAL}> "${kaUal}" OPTIONAL { ?tx ?kind ?record FILTER(?kind != <${UAL}>) } } }`,
    { source: 'agent.latePublish.allRecords' },
  );
  const isKnown = ({ kind }: Record<string, string>): boolean => kind === RECORD || kind === DIRECT_RECORD || kind === CHAIN_RECORDED;
  if (found.type !== 'bindings' || !found.bindings.every(isKnown)) return undefined;
  return withThoseInMemory(store, found.bindings.map((row) => recordOf(row['record']!, kaUal)), before, kaUal);
}

/**
 * One can be in both when the store took it although it gave an error. `before`: what was in memory before the store was
 * asked. The store can take one meanwhile, which is then in neither its answer nor the memory.
 */
function withThoseInMemory(store: Store, stored: readonly UnconfirmedPublish[], before: readonly UnconfirmedPublish[], kaUal?: string): UnconfirmedPublish[] {
  const all = new Map<string, UnconfirmedPublish>();
  for (const record of [...before, ...recordsInMemory(store, kaUal)]) all.set(openKeyOf(record), record);
  for (const { txHash, signedAtMs } of stored) all.delete(openKeyOf({ txHash, signedAtMs }));
  return [...stored, ...all.values()].sort((a, b) => b.signedAtMs - a.signedAtMs);
}

/** The same for all assets, after another try to store what {@link keepAnew} could not. One that cannot be read stops none of the others. */
export async function readAllRecords(store: Store, onUnreadable: (why: string) => void = () => undefined): Promise<UnconfirmedPublish[]> {
  // Not a copy of the list: one that is forgotten while another is stored does not come back.
  for (const [key, { record, isOwed }] of inMemory.get(store) ?? []) {
    if (isOwed) await keepTransaction(store, record, () => inMemory.get(store)?.has(key) === true).catch(() => undefined);
  }
  return readRecords(store, undefined, onUnreadable);
}

/** Whether any transaction of the asset is kept, also one that is over and only waits to be forgotten. */
export async function hasUnconfirmedPublish(store: Store, kaUal: string): Promise<boolean> {
  return (await readRecords(store, kaUal)).length > 0;
}
