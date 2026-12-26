// SPDX-License-Identifier: Apache-2.0
import { assertSafeIri, canonicalizeObjectTermForHash } from '@origintrail-official/dkg-core';
import { readCurrentAssertionVersion, mergeSameVersionGraphKnowledgeAssetMetadataV1, overlayLocallyTrustedKnowledgeAssetControls } from '@origintrail-official/dkg-publisher';
import type { AtomicAssetReplacement, Quad, QueryOptions, TripleStore } from '@origintrail-official/dkg-storage';
import type { VerifiedGraphScopedAsset } from './graph-scoped-materialization.js';

/**
 * What the store holds of the replacement's version before it is written:
 * - `exact`: the rows of the replacement, term for term, so committing it would change nothing;
 * - `same-values`: every value of the replacement and no other, but not the same rows. Writing it again
 *   can repair a term, such as a time without its zone, or leave the same copy in a store that keeps
 *   a literal in its own form, or two rows with one value as one. Either way it adds no content;
 * - `other`: other content, another version, or none. Writing the replacement adds or repairs content;
 * - `unknown`: a copy of this version that the store did not let us read, or that nobody asked about.
 */
export type HeldCopy = 'exact' | 'same-values' | 'other' | 'unknown';

export interface PreparedGraphScopedReplacement {
  readonly replacement: AtomicAssetReplacement;
  readonly heldCopy: HeldCopy;
}

/** Caller owns the per-asset lock and the stale/publication outcome policy. */
export async function prepareGraphScopedReplacementUnderLock(params: {
  store: TripleStore; asset: VerifiedGraphScopedAsset; options: QueryOptions;
  assertCurrent: () => void; requireCurrentMetadata: boolean;
  /** On a same-version replay, read the stored copy and compare it with the replacement. */
  detectHeldCopy?: boolean;
}): Promise<PreparedGraphScopedReplacement | undefined> {
  const { store, asset, options, assertCurrent, requireCurrentMetadata } = params;
  assertCurrent();
  const version = await readCurrentAssertionVersion(store, asset.metaGraph, asset.ual, options);
  assertCurrent();
  if (version !== undefined && version > asset.assertionVersion) return undefined;
  let metadata = asset.metadataQuads;
  let current: Quad[] | undefined;
  if (version === asset.assertionVersion) {
    current = await readCurrentMetadata(store, asset.metaGraph, asset.ual, options);
    if (!current && requireCurrentMetadata) throw new Error('Group metadata read unavailable');
    if (current) metadata = mergeSameVersionGraphKnowledgeAssetMetadataV1(metadata, current);
    assertCurrent();
  }
  metadata = await overlayLocallyTrustedKnowledgeAssetControls(store, asset.metaGraph, asset.ual, metadata, options);
  assertCurrent();
  const replacement = { graphUri: asset.assertionGraph, graphQuads: asset.dataQuads,
    metaGraphUri: asset.metaGraph, metadataSubject: asset.ual, metadataQuads: metadata };
  let heldCopy: HeldCopy = version === asset.assertionVersion ? 'unknown' : 'other';
  if (params.detectHeldCopy && current) heldCopy = await compareHeldCopy(store, replacement, current, options);
  assertCurrent();
  return { replacement, heldCopy };
}

async function readCurrentMetadata(store: TripleStore, metaGraph: string, ual: string, options: QueryOptions): Promise<Quad[] | undefined> {
  const result = await store.query(`SELECT ?predicate ?object WHERE {
    GRAPH <${assertSafeIri(metaGraph)}> { <${assertSafeIri(ual)}> ?predicate ?object . }
  }`, options);
  if (result.type !== 'bindings' || result.bindings.some(row => !row.predicate || !row.object)) return undefined;
  return result.bindings.map(row => ({ graph: metaGraph, subject: ual, predicate: row.predicate!, object: row.object! }));
}

type Row = Omit<Quad, 'graph'>;

const termRow = ({ subject, predicate, object }: Row): string => `${subject}\0${predicate}\0${object}`;

/** A row with its object in the canonical form that the protocol hashes into a Merkle leaf. */
const valueRow = (row: Row): string => termRow({ ...row, object: canonicalizeObjectTermForHash(row.object) });

/** Whether both have the same rows in that form. A graph holds a row once, however often it is written. */
function sameRows(stored: readonly Row[], expected: readonly Row[], form: (row: Row) => string): boolean {
  const held = new Set(stored.map(form));
  const wanted = new Set(expected.map(form));
  return held.size === wanted.size && [...wanted].every(row => held.has(row));
}

/** Whether every stored row has, in that form, an expected one. */
function hasOnlyValuesOf(stored: readonly Row[], expected: readonly Row[]): boolean {
  const wanted = new Set(expected.map(valueRow));
  return stored.every(row => wanted.has(valueRow(row)));
}

/**
 * Only equal terms make a copy exact. One value can have several forms that a store keeps apart, such
 * as a time with and without `Z`, and which forms it writes in its own way differs from store to store.
 */
function compareRows(stored: readonly Row[], expected: readonly Row[]): Exclude<HeldCopy, 'unknown'> {
  if (sameRows(stored, expected, termRow)) return 'exact';
  return sameRows(stored, expected, valueRow) ? 'same-values' : 'other';
}

/**
 * Compares the stored copy of the replacement's version, the subject's metadata rows and the rows
 * of its assertion graph, with the replacement. A blank node makes it another copy.
 */
async function compareHeldCopy(
  store: TripleStore, replacement: AtomicAssetReplacement, currentMetadata: readonly Quad[], options: QueryOptions,
): Promise<HeldCopy> {
  const metadata = compareRows(currentMetadata, replacement.metadataQuads);
  if (metadata === 'other') return metadata;
  const expected = replacement.graphQuads;
  // One row more than expected tells an extra stored row from an exact copy.
  const limit = expected.length + 1;
  let stored = await readStoredRows(store, replacement.graphUri, options, limit);
  if (stored?.length === limit && hasOnlyValuesOf(stored, expected)) {
    // Second forms of the values take up the room, so a row that was not read may be an expected one, or another value.
    stored = await readStoredRows(store, replacement.graphUri, options);
  }
  if (stored === undefined) return 'unknown';
  const data = compareRows(stored, expected);
  return data === 'exact' ? metadata : data;
}

/** The rows of a graph, all of them without a `limit`, or undefined when the store does not let us read them. */
async function readStoredRows(store: TripleStore, graphUri: string, options: QueryOptions, limit?: number): Promise<Row[] | undefined> {
  try {
    const result = await store.query(
      `SELECT ?s ?p ?o WHERE { GRAPH <${assertSafeIri(graphUri)}> { ?s ?p ?o } }${limit === undefined ? '' : ` LIMIT ${limit}`}`,
      { ...options, source: `${options.source ?? 'agent.durableSync.graphScopedMaterialization'}.heldCopy` },
    );
    if (result.type !== 'bindings') return undefined;
    return result.bindings.map(({ s, p, o }) => ({ subject: s ?? '', predicate: p ?? '', object: o ?? '' }));
  } catch (error) {
    // A cancelled run stops here, whatever the store made of it. Any other refusal only means that the copy is written again.
    options.signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return undefined;
  }
}
