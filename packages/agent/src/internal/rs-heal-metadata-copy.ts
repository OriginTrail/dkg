// SPDX-License-Identifier: Apache-2.0
import { assertSafeIri, isSafeIri } from '@origintrail-official/dkg-core';
import { isStoreOperationTimeoutError, type QueryOptions, type TripleStore } from '@origintrail-official/dkg-storage';

const DKG = 'http://dkg.io/ontology/';
/** Subjects named in one copy. */
const SUBJECTS_PER_COPY = 200;

export const RS_HEAL_WAIT_FIRST_MS = 60 * 60_000;
export const RS_HEAL_WAIT_MAX_MS = 24 * 60 * 60_000;
/** Assets that wait at once for one node; past it the oldest wait is dropped, which only means an earlier try. */
const RS_HEAL_WAIT_MAX_ASSETS = 5_000;

interface Wait { readonly until: number; readonly ms: number }
const waitsByAgent = new WeakMap<object, Map<string, Wait>>();

export const rsHealWaitKey = (contextGraphId: string, onChainId: string, ual: string): string => `${contextGraphId}\0${onChainId}\0${ual}`;

/** Whether the last tries for this asset ran into the store's time limit, so that the next one comes later. */
export function rsHealWaits(agent: object, key: string): boolean {
  return (waitsByAgent.get(agent)?.get(key)?.until ?? 0) > Date.now();
}

/**
 * Note how a try ended. A store that needed too long for this asset needs as long
 * the next time, so each such try doubles the time to the next one; any other
 * error, like a success, leaves the asset to the next pass.
 */
export function noteRsHealTry(agent: object, key: string, error?: unknown): number | undefined {
  const waits = waitsByAgent.get(agent) ?? new Map<string, Wait>();
  waitsByAgent.set(agent, waits);
  const before = waits.get(key);
  waits.delete(key);
  if (!isStoreOperationTimeoutError(error)) return undefined;
  const ms = Math.min((before?.ms ?? RS_HEAL_WAIT_FIRST_MS / 2) * 2, RS_HEAL_WAIT_MAX_MS);
  waits.set(key, { until: Date.now() + ms, ms });
  for (const oldest of waits.keys()) {
    if (waits.size <= RS_HEAL_WAIT_MAX_ASSETS) break;
    waits.delete(oldest);
  }
  return ms;
}

/**
 * Copy the metadata of one older asset into its scoped graph, with the names of its
 * subjects: the asset, the parts that point at it (`partOf`) and its numbered parts,
 * whose rows need not point at it (at most one for each root).
 * The store looks up each name; it never goes through the whole metadata graph.
 *
 * `update()` is not an atomic transaction on every supported HTTP store. The
 * completion marker goes first, the metadata is copied without it, and it is
 * set again only after the whole copy. Any partial copy therefore remains
 * visible to the next heal. Proofs don't read the marker.
 */
export async function copyStrandedMetadata(input: {
  readonly store: TripleStore;
  /** Runs a server-side update that writes the scoped metadata graph only. */
  readonly update: (sparql: string) => Promise<void>;
  readonly queryOptions: QueryOptions;
  readonly legacyMeta: string;
  readonly scopedMeta: string;
  readonly ual: string;
  readonly rootCount: number;
  readonly version: { readonly blockNumber: number; readonly txIndex: number };
  readonly canApply: () => boolean;
}): Promise<void> {
  const { store, update, canApply, rootCount, version } = input;
  const ual = assertSafeIri(input.ual), legacyMeta = assertSafeIri(input.legacyMeta), scopedMeta = assertSafeIri(input.scopedMeta);
  const parts = await store.query(`SELECT ?part WHERE { GRAPH <${legacyMeta}> { ?part <${DKG}partOf> <${ual}> } }`, input.queryOptions);
  if (!canApply()) return;
  if (parts.type !== 'bindings') throw new Error('RS heal could not read the parts of an asset');
  const subjects = new Set([ual]);
  for (const row of parts.bindings) {
    const part = row['part']?.replace(/^<|>$/g, '') ?? '';
    if (part.startsWith(`${ual}/`) && isSafeIri(part)) subjects.add(part);
  }
  for (let number = 0; number <= rootCount; number += 1) subjects.add(`${ual}/${number}`);

  await update(`DELETE WHERE { GRAPH <${scopedMeta}> { <${ual}> <${DKG}materializedVersion> ?oldVersion } }`);
  const names = [...subjects].map(subject => `<${subject}>`);
  for (let start = 0; start < names.length; start += SUBJECTS_PER_COPY) {
    if (!canApply()) return;
    await update(`INSERT { GRAPH <${scopedMeta}> { ?s ?p ?o } } WHERE { GRAPH <${legacyMeta}> { `
      + `VALUES ?s { ${names.slice(start, start + SUBJECTS_PER_COPY).join(' ')} } ?s ?p ?o . FILTER(?p != <${DKG}materializedVersion>) } }`);
  }
  if (!canApply()) return;
  await update(`INSERT DATA { GRAPH <${scopedMeta}> { <${ual}> <${DKG}materializedVersion> "${version.blockNumber}:${version.txIndex}" } }`);
}
