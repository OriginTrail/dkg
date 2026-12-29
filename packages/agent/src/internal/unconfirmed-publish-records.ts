// SPDX-License-Identifier: Apache-2.0

/** The signed publish transactions whose fate is not settled yet, as `late-publish-record.ts` keeps them in the store. */

import { withKeyedLocks, type KnowledgeAssetVmPublishRequest } from '@origintrail-official/dkg-publisher';
import { deleteByPatternWithoutCount, type TripleStore } from '@origintrail-official/dkg-storage';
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
export const openKeyOf = ({ txHash, signedAtMs }: UnconfirmedPublish): string => `${txHash} ${signedAtMs}`;

/** By store and transaction: only this node writes these records, and not all stores can read and delete in one step. */
const locksByStore = new WeakMap<TripleStore, Map<string, Promise<void>>>();
function withRecordLock(store: TripleStore, txHash: string, task: () => Promise<void>): Promise<void> {
  const locks = locksByStore.get(store) ?? new Map<string, Promise<void>>();
  locksByStore.set(store, locks);
  return withKeyedLocks(locks, [subjectOf(txHash)], task);
}

export async function keepTransaction(store: TripleStore, record: UnconfirmedPublish): Promise<void> {
  const subject = subjectOf(record.txHash);
  // base64url: the request holds user text, and this needs no literal escaping.
  const encoded = Buffer.from(JSON.stringify(record), 'utf8').toString('base64url');
  await withRecordLock(store, record.txHash, () => store.insert([
    { graph: GRAPH, subject, predicate: UAL, object: `"${record.request.kaUal}"` },
    { graph: GRAPH, subject, predicate: record.request.name === undefined ? DIRECT_RECORD : RECORD, object: `"${encoded}"` },
  ]));
}

export async function forgetTransaction(store: TripleStore, txHash: string): Promise<void> {
  await deleteByPatternWithoutCount(store, { graph: GRAPH, subject: subjectOf(txHash) });
}

/** Whether any transaction of the asset is kept, also one that is over and only waits to be forgotten. */
export async function hasUnconfirmedPublish(store: TripleStore, kaUal: string): Promise<boolean> {
  return (await readRecords(store, kaUal)).length > 0;
}

/**
 * Forget this one, unless a publish that was signed again meanwhile is kept under the same hash. `isStillOver` is asked
 * right before the delete, which waits for the lock and for the store.
 */
export async function forgetRecord(
  store: TripleStore, { txHash, signedAtMs, request }: UnconfirmedPublish, isStillOver: () => boolean = () => true,
): Promise<void> {
  await withRecordLock(store, txHash, async () => {
    const kept = (await readRecords(store, request.kaUal)).find((record) => record.txHash === txHash);
    if (kept?.signedAtMs === signedAtMs && isStillOver()) await forgetTransaction(store, txHash);
  });
}

/** Newest first. */
export async function readRecords(store: TripleStore, kaUal?: string): Promise<UnconfirmedPublish[]> {
  const found = await store.query(
    `SELECT ?record WHERE { GRAPH <${GRAPH}> { ?tx <${RECORD}>|<${DIRECT_RECORD}> ?record ; <${UAL}> ${kaUal ? `"${kaUal}"` : '?ual'} } }`,
    { source: 'agent.latePublish.records' },
  );
  if (found.type !== 'bindings') return [];
  return found.bindings
    .map((row) => JSON.parse(Buffer.from(row['record']!.split('"')[1]!, 'base64url').toString('utf8')) as UnconfirmedPublish)
    .sort((a, b) => b.signedAtMs - a.signedAtMs);
}
