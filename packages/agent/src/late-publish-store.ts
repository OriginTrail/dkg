// SPDX-License-Identifier: Apache-2.0

/** Where the transactions of `late-publish-record.ts` are kept: in the node's store, and in memory while that does not take one. */
import { deleteByPatternWithoutCount, type TripleStore } from '@origintrail-official/dkg-storage';
import type { KnowledgeAssetVmPublishRequest } from '@origintrail-official/dkg-publisher';
import type { DirectUpdateRequest } from './late-direct-update.js';
import type { ChainRecordedRequest } from './late-chain-recorded-publish.js';

/** Node-local: `urn:dkg:local:*` graphs are never served or synced. */
const GRAPH = 'urn:dkg:local:unconfirmed-publishes';
const UAL = `${GRAPH}:ual`;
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
  readonly request: KnowledgeAssetVmPublishRequest | DirectUpdateRequest | ChainRecordedRequest;
}

type Store = Pick<TripleStore, 'insert' | 'query' | 'deleteByPattern'>;

/** By store and transaction: those that the store did not take. They are gone after a restart. */
const inMemory = new WeakMap<object, Map<string, UnconfirmedPublish>>();

export const bareRoot = (root?: string | null): string | undefined => root?.toLowerCase().replace(/^0x/, '') || undefined;
const subjectOf = (txHash: string): string => `${GRAPH}:${txHash.toLowerCase()}`;

export async function keepTransaction(store: Store, record: UnconfirmedPublish): Promise<void> {
  const subject = subjectOf(record.txHash);
  // base64url: the request holds user text, and this needs no literal escaping.
  const encoded = Buffer.from(JSON.stringify(record), 'utf8').toString('base64url');
  const predicate = 'recordedFromChain' in record.request ? CHAIN_RECORDED : record.request.name === undefined ? DIRECT_RECORD : RECORD;
  await store.insert([
    { graph: GRAPH, subject, predicate: UAL, object: `"${record.request.kaUal}"` },
    { graph: GRAPH, subject, predicate, object: `"${encoded}"` },
  ]);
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
  const others = recordsInMemory(store, kaUal).filter(({ txHash }) => !stored.some((record) => record.txHash === txHash));
  return [...stored, ...others].sort((a, b) => b.signedAtMs - a.signedAtMs);
}

/** By store: mined transactions that this node could not record when it last tried, as when it no longer has their content. */
const minedWithoutContent = new WeakMap<object, Set<string>>();

export function noteMinedWithoutContent(store: object, txHash: string, isSo: boolean): void {
  const noted = minedWithoutContent.get(store) ?? new Set<string>();
  minedWithoutContent.set(store, noted);
  noted[isSo ? 'add' : 'delete'](txHash);
}
export const isMinedWithoutContent = (store: object, txHash: string): boolean => minedWithoutContent.get(store)?.has(txHash) === true;

/** Whether a transaction of the asset is kept because its fate is not settled yet. Reads only, also under the asset's lock. */
export async function hasUnconfirmedPublish(store: Store, kaUal: string): Promise<boolean> {
  return (await readRecords(store, kaUal)).length > 0;
}
