// SPDX-License-Identifier: Apache-2.0

/** Where the transactions of `late-publish-record.ts` are kept: in the node's store, and in memory while that does not take one. */
import { deleteByPatternWithoutCount, type TripleStore } from '@origintrail-official/dkg-storage';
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

type Store = Pick<TripleStore, 'insert' | 'query' | 'deleteByPattern'>;

/** By store and transaction: those that the store did not take. They are gone after a restart. */
const inMemory = new WeakMap<object, Map<string, UnconfirmedPublish>>();

const subjectOf = (txHash: string): string => `${GRAPH}:${txHash.toLowerCase()}`;

/** A publish that is signed again can have the hash of the earlier one, and is awaited anew. */
export const openKeyOf = ({ txHash, signedAtMs }: UnconfirmedPublish): string => `${txHash} ${signedAtMs}`;

/** By store and transaction: only this node writes these records, and not all stores can read and delete in one step. */
const locksByStore = new WeakMap<object, Map<string, Promise<void>>>();
function withRecordLock(store: object, txHash: string, task: () => Promise<void>): Promise<void> {
  const locks = locksByStore.get(store) ?? new Map<string, Promise<void>>();
  locksByStore.set(store, locks);
  return withKeyedLocks(locks, [subjectOf(txHash)], task);
}

export async function keepTransaction(store: Store, record: UnconfirmedPublish): Promise<void> {
  const subject = subjectOf(record.txHash);
  // base64url: the request holds user text, and this needs no literal escaping.
  const encoded = Buffer.from(JSON.stringify(record), 'utf8').toString('base64url');
  const predicate = 'recordedFromChain' in record.request ? CHAIN_RECORDED : record.request.name === undefined ? DIRECT_RECORD : RECORD;
  await withRecordLock(store, record.txHash, () => store.insert([
    { graph: GRAPH, subject, predicate: UAL, object: `"${record.request.kaUal}"` },
    { graph: GRAPH, subject, predicate, object: `"${encoded}"` },
  ]));
}

export function keepTransactionInMemory(store: object, record: UnconfirmedPublish): void {
  const records = inMemory.get(store) ?? new Map<string, UnconfirmedPublish>();
  inMemory.set(store, records.set(record.txHash.toLowerCase(), record));
}

/** The store has it by now. */
export const dropFromMemory = (store: object, txHash: string): void => { inMemory.get(store)?.delete(txHash.toLowerCase()); };

export async function forgetTransaction(store: Store, txHash: string): Promise<void> {
  dropFromMemory(store, txHash);
  await deleteByPatternWithoutCount(store, { graph: GRAPH, subject: subjectOf(txHash) });
}

/**
 * Forget this one, unless a publish that was signed again meanwhile is kept under the same hash. `isStillOver` is asked
 * right before the delete, which waits for the lock and for the store.
 */
export async function forgetRecord(
  store: Store, { txHash, signedAtMs, request }: UnconfirmedPublish, isStillOver: () => boolean = () => true,
): Promise<void> {
  await withRecordLock(store, txHash, async () => {
    const kept = (await readRecords(store, request.kaUal)).find((record) => record.txHash === txHash);
    if (kept?.signedAtMs === signedAtMs && isStillOver()) await forgetTransaction(store, txHash);
  });
}

/** Binds `?record` to each kept transaction, of one asset or of all. */
export const recordsPattern = (kaUal?: string): string =>
  `GRAPH <${GRAPH}> { ?tx <${RECORD}>|<${DIRECT_RECORD}>|<${CHAIN_RECORDED}> ?record ; <${UAL}> ${kaUal ? `"${kaUal}"` : '?ual'} }`;

export const recordOf = (binding: string): UnconfirmedPublish =>
  JSON.parse(Buffer.from(binding.split('"')[1]!, 'base64url').toString('utf8')) as UnconfirmedPublish;

export const recordsInMemory = (store: object, kaUal?: string): UnconfirmedPublish[] =>
  [...inMemory.get(store)?.values() ?? []].filter(({ request }) => kaUal === undefined || request.kaUal === kaUal);

/** Newest first. */
export async function readRecords(store: Store, kaUal?: string): Promise<UnconfirmedPublish[]> {
  const found = await store.query(`SELECT ?record WHERE { ${recordsPattern(kaUal)} }`, { source: 'agent.latePublish.records' });
  const stored = found.type !== 'bindings' ? [] : found.bindings.map((row) => recordOf(row['record']!));
  // One can be in both when the store took it although it gave an error.
  const others = recordsInMemory(store, kaUal).filter(({ txHash, signedAtMs }) => !stored.some((record) => record.txHash === txHash && record.signedAtMs === signedAtMs));
  return [...stored, ...others].sort((a, b) => b.signedAtMs - a.signedAtMs);
}

/** Whether a transaction of the asset is kept because its fate is not settled yet. Reads only, also under the asset's lock. */
export async function hasUnconfirmedPublish(store: Store, kaUal: string): Promise<boolean> {
  return (await readRecords(store, kaUal)).length > 0;
}
