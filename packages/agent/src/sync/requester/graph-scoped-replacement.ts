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
 * - `unknown`: a copy of this version of which no more is known: the store did not let us read it, it has more
 *   rows than we read, or nobody asked for more than whether it is exact.
 */
export type HeldCopy = 'exact' | 'same-values' | 'other' | 'unknown';

/** How closely a stored copy is compared: only whether it is `exact`, or also whether the write adds or repairs `content`. */
export type HeldCopyComparison = 'exact' | 'content';

export interface PreparedGraphScopedReplacement {
  readonly replacement: AtomicAssetReplacement;
  readonly heldCopy: HeldCopy;
}

/** Caller owns the per-asset lock and the stale/publication outcome policy. */
export async function prepareGraphScopedReplacementUnderLock(params: {
  store: TripleStore; asset: VerifiedGraphScopedAsset; options: QueryOptions;
  assertCurrent: () => void; requireCurrentMetadata: boolean;
  /** On a same-version replay, read the stored copy and compare it this closely with the replacement. */
  compareHeldCopy?: HeldCopyComparison;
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
  if (params.compareHeldCopy && current) {
    const compare = params.compareHeldCopy === 'content' ? compareContent : compareExactly;
    heldCopy = await compare(store, replacement, current, options);
  }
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
 * Both compare the stored copy of the replacement's version, the subject's metadata rows and the rows
 * of its assertion graph, with the replacement. A blank node makes it another copy.
 */
type CompareHeldCopy = (
  store: TripleStore, replacement: AtomicAssetReplacement, currentMetadata: readonly Quad[], options: QueryOptions,
) => Promise<HeldCopy>;

const compareExactly: CompareHeldCopy = async (store, { graphUri, graphQuads, metadataQuads }, currentMetadata, options) => {
  if (!sameRows(currentMetadata, metadataQuads, termRow)) return 'unknown';
  // One row more than expected tells an extra stored row from an exact copy.
  const stored = await readStoredRows(store, graphUri, graphQuads.length + 1, options);
  return stored && sameRows(stored, graphQuads, termRow) ? 'exact' : 'unknown';
};

const compareContent: CompareHeldCopy = async (store, { graphUri, graphQuads, metadataQuads }, currentMetadata, options) => {
  const metadata = compareRows(currentMetadata, metadataQuads);
  if (metadata === 'other') return metadata;
  // Room for every value in two forms, and one row more. The read stays in proportion to the replacement, however large the copy is.
  const limit = 2 * graphQuads.length + 1;
  const stored = await readStoredRows(store, graphUri, limit, options);
  // With nothing but forms of expected values in a full read, a row beyond it may be one that seems to be missing, or another value.
  if (!stored || (stored.length === limit && hasOnlyValuesOf(stored, graphQuads))) return 'unknown';
  const data = compareRows(stored, graphQuads);
  return data === 'exact' ? metadata : data;
};

/** At most `limit` rows of a graph, or undefined when the store does not let us read them. */
async function readStoredRows(store: TripleStore, graphUri: string, limit: number, options: QueryOptions): Promise<Row[] | undefined> {
  try {
    const result = await store.query(
      `SELECT ?s ?p ?o WHERE { GRAPH <${assertSafeIri(graphUri)}> { ?s ?p ?o } } LIMIT ${limit}`,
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
