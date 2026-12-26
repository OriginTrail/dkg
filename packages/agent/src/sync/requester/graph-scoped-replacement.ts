// SPDX-License-Identifier: Apache-2.0
import { assertSafeIri, canonicalizeObjectTermForHash } from '@origintrail-official/dkg-core';
import { readCurrentAssertionVersion, mergeSameVersionGraphKnowledgeAssetMetadataV1, overlayLocallyTrustedKnowledgeAssetControls } from '@origintrail-official/dkg-publisher';
import type { AtomicAssetReplacement, Quad, QueryOptions, TripleStore } from '@origintrail-official/dkg-storage';
import type { VerifiedGraphScopedAsset } from './graph-scoped-materialization.js';

/**
 * What the store holds of the replacement's version before it is written:
 * - `exact`: just what the replacement would write, so committing it would change nothing;
 * - `same-values`: every value of the replacement and no other, but some in another number of rows. A
 *   store can keep two rows with one value as one, and then writing them again leaves that same copy;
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

/** A graph holds a row once, however often it is written. */
const distinctRows = (rows: readonly Row[]): Row[] => [...new Map(rows.map(row => [termRow(row), row])).values()];

/**
 * Compares `stored` with `expected`, row for row. Terms are compared in the canonical form that the
 * protocol hashes into a Merkle leaf, because every store may return a literal in its own form of
 * the same value, such as an `xsd:dateTime` with or without `.000`. Two expected rows can have one
 * canonical form, so each stored row stands for one expected row only: the check of held content
 * counts the rows too, and refuses a copy that lacks one of the two.
 */
function compareRows(stored: readonly Row[], expected: readonly Row[]): Exclude<HeldCopy, 'unknown'> {
  const byValue = (rows: readonly Row[]): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const row of rows) {
      const value = termRow({ ...row, object: canonicalizeObjectTermForHash(row.object) });
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return counts;
  };
  const held = byValue(stored);
  const wanted = byValue(expected);
  if (held.size !== wanted.size || [...wanted.keys()].some(value => !held.has(value))) return 'other';
  return [...wanted].every(([value, rows]) => held.get(value) === rows) ? 'exact' : 'same-values';
}

/**
 * Compares the stored copy of the replacement's version, the subject's metadata rows and the rows
 * of its assertion graph, with the replacement. A blank node makes it another copy.
 */
async function compareHeldCopy(
  store: TripleStore, replacement: AtomicAssetReplacement, currentMetadata: readonly Quad[], options: QueryOptions,
): Promise<HeldCopy> {
  const metadata = compareRows(currentMetadata, distinctRows(replacement.metadataQuads));
  if (metadata === 'other') return metadata;
  const expected = distinctRows(replacement.graphQuads);
  let stored: Awaited<ReturnType<TripleStore['query']>>;
  try {
    // One row more than expected tells an extra stored row from an exact copy.
    stored = await store.query(
      `SELECT ?s ?p ?o WHERE { GRAPH <${assertSafeIri(replacement.graphUri)}> { ?s ?p ?o } } LIMIT ${expected.length + 1}`,
      { ...options, source: `${options.source ?? 'agent.durableSync.graphScopedMaterialization'}.heldCopy` },
    );
  } catch (error) {
    // A cancelled run stops here, whatever the store made of it. Any other refusal only means that the copy is written again.
    options.signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return 'unknown';
  }
  if (stored.type !== 'bindings') return 'unknown';
  const data = compareRows(stored.bindings.map(({ s, p, o }) => ({ subject: s ?? '', predicate: p ?? '', object: o ?? '' })), expected);
  return data === 'exact' ? metadata : data;
}
