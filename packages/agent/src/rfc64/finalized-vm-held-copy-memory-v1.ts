// SPDX-License-Identifier: Apache-2.0

/**
 * The finalized versions this node was shown to hold, kept between the heads
 * of a catalog lane.
 *
 * Before a head commits, every finalized asset which the lane can't supply must
 * be held, and the proof reads the whole asset and computes its root. An exact
 * version never changes, so doing that again for each new head and each attempt
 * proves nothing new: for a few hundred ordinary assets it takes seconds, and
 * for a single one of 20,000 triples as well.
 *
 * What is remembered is the asset's confirmed record as it was at the proof,
 * together with the version and root that the chain named. The answer counts
 * only while the record is still the same and the graph has as many triples; a
 * copy that was removed, or replaced by another version, is proved anew. Other
 * content of the same size beside an untouched record would not be noticed.
 * Both reads stay small, however large the asset is, and one request asks for
 * many assets: an author may have hundreds of them, and all are asked for
 * while the graph's shares wait. The memory belongs to one process, so a
 * restart proves everything once more.
 */
import { BoundedLruCache, assertSafeIri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
import {
  GRAPH_KNOWLEDGE_ASSET_ENVELOPE_PREDICATES,
  parseConfirmedGraphKnowledgeAssetMetadataEnvelope,
  type ConfirmedGraphKnowledgeAssetMetadataEnvelope,
} from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';

/** Enough for ten lanes of 1,024 such assets; the one not asked for longest goes first. */
export const FINALIZED_VM_HELD_COPY_MEMORY_MAX_ENTRIES_V1 = 10_240;
/** Assets whose records are read in one request. */
const ASSETS_PER_REQUEST_V1 = 100;
/** Triples counted in one request: a store may read each of them, and a request has a time limit. A larger asset is counted alone. */
const TRIPLES_PER_COUNT_V1 = 2_000_000;
/** Assets counted in one request. On Blazegraph the time grows with the square of the counts: a hundred take two seconds, five times twenty a quarter of one. */
const COUNTS_PER_REQUEST_V1 = 20;

export interface FinalizedVmHeldCopyV1 {
  readonly contextGraphId: string;
  readonly ual: string;
  readonly kaId: string;
  readonly assertionVersion: string;
  readonly assertionRoot: string;
  /** The sub-graph in which the copy must be; undefined is the graph itself. */
  readonly subGraphName: string | undefined;
  /** The copy may be in any sub-graph: its own confirmed record says in which. */
  readonly anySubGraph: boolean;
}

export class FinalizedVmHeldCopyMemoryV1 {
  readonly #proved: BoundedLruCache<string, string>;

  constructor(maxEntries = FINALIZED_VM_HELD_COPY_MEMORY_MAX_ENTRIES_V1) {
    this.#proved = new BoundedLruCache(maxEntries);
  }

  /** The stored content was read and has the root which the chain names. */
  remember(
    copy: Readonly<FinalizedVmHeldCopyV1>,
    envelope: Readonly<ConfirmedGraphKnowledgeAssetMetadataEnvelope>,
  ): void {
    this.#proved.set(assetKey(copy), proofOf(copy, envelope));
  }

  /**
   * Those of these copies, all in one context graph, whose exact version was
   * proved before and which were not touched since.
   */
  async stillHeld<Copy extends Readonly<FinalizedVmHeldCopyV1>>(
    store: TripleStore,
    copies: readonly Copy[],
    signal?: AbortSignal,
  ): Promise<ReadonlySet<Copy>> {
    const held = new Set<Copy>();
    const proved = copies.filter((copy) => this.#proved.get(assetKey(copy)) !== undefined);
    for (let start = 0; start < proved.length; start += ASSETS_PER_REQUEST_V1) {
      const part = proved.slice(start, start + ASSETS_PER_REQUEST_V1);
      const records = await readConfirmedRecords(store, part, signal);
      const unchanged = part.flatMap((copy) => {
        const envelope = records.get(copy.ual);
        return envelope !== undefined && this.#proved.get(assetKey(copy)) === proofOf(copy, envelope)
          ? [{ copy, envelope }]
          : [];
      });
      for (const group of withinCountLimit(unchanged)) {
        const counts = await countGraphs(store, group.map(({ envelope }) => envelope.assertionGraph), signal);
        group.forEach(({ copy, envelope }, index) => {
          if (counts[index] === envelope.publicTripleCount) held.add(copy);
        });
      }
      for (const copy of part) if (!held.has(copy)) this.#proved.delete(assetKey(copy));
    }
    return held;
  }
}

/** The confirmed records of these assets of one graph; one that is absent or invalid is left out. */
async function readConfirmedRecords(
  store: TripleStore,
  copies: readonly Readonly<FinalizedVmHeldCopyV1>[],
  signal: AbortSignal | undefined,
): Promise<Map<string, ConfirmedGraphKnowledgeAssetMetadataEnvelope>> {
  const { contextGraphId } = copies[0]!;
  const subjects = copies.map(({ ual }) => `<${assertSafeIri(ual)}>`).join(' ');
  const predicates = GRAPH_KNOWLEDGE_ASSET_ENVELOPE_PREDICATES.map((predicate) => `<${predicate}>`).join(' ');
  // sparql-scan-allow: R4 -- exact meta graph; subjects and predicates are bound by finite VALUES lists
  const result = await store.query(
    `SELECT ?ual ?predicate ?object WHERE { GRAPH <${assertSafeIri(contextGraphMetaUri(contextGraphId))}> { VALUES ?ual { ${subjects} } VALUES ?predicate { ${predicates} } ?ual ?predicate ?object } }`,
    { source: 'rfc64-finalized-vm-held-copy-records', signal },
  );
  if (result.type !== 'bindings') throw new Error('held copy record SELECT expected a bindings result');
  const rows = new Map<string, { predicate: string; object: string }[]>();
  for (const { ual, predicate, object } of result.bindings) {
    if (ual === undefined || predicate === undefined || object === undefined) {
      throw new Error('held copy record SELECT returned an incomplete binding');
    }
    const ofAsset = rows.get(ual) ?? [];
    ofAsset.push({ predicate, object });
    rows.set(ual, ofAsset);
  }
  const records = new Map<string, ConfirmedGraphKnowledgeAssetMetadataEnvelope>();
  for (const { ual } of copies) {
    const stored = parseConfirmedGraphKnowledgeAssetMetadataEnvelope(rows.get(ual) ?? [], { contextGraphId, ual });
    if (stored.state === 'confirmed') records.set(ual, stored.envelope);
  }
  return records;
}

/** In groups that one request can count, by their number and by the size that each record names. */
function* withinCountLimit<Item extends { readonly envelope: Readonly<ConfirmedGraphKnowledgeAssetMetadataEnvelope> }>(
  items: readonly Item[],
): Generator<readonly Item[]> {
  let group: Item[] = [];
  let triples = 0;
  for (const item of items) {
    if (group.length === COUNTS_PER_REQUEST_V1
      || (group.length > 0 && triples + item.envelope.publicTripleCount > TRIPLES_PER_COUNT_V1)) {
      yield group;
      group = [];
      triples = 0;
    }
    group.push(item);
    triples += item.envelope.publicTripleCount;
  }
  if (group.length > 0) yield group;
}

/** The number of triples in each of these graphs, each counted by itself as `countQuads` does. */
async function countGraphs(
  store: TripleStore,
  graphs: readonly string[],
  signal: AbortSignal | undefined,
): Promise<readonly (number | undefined)[]> {
  const counts = graphs.map((graph, index) =>
    `{ SELECT (COUNT(*) AS ?c${index}) WHERE { GRAPH <${assertSafeIri(graph)}> { ?s ?p ?o } } }`);
  const result = await store.query(`SELECT * WHERE { ${counts.join(' UNION ')} }`, {
    source: 'rfc64-finalized-vm-held-copy-count', signal,
  });
  if (result.type !== 'bindings') throw new Error('held copy count SELECT expected a bindings result');
  return graphs.map((_graph, index) => {
    const digits = result.bindings.map((row) => row[`c${index}`]).find((cell) => cell)?.match(/\d+/)?.[0];
    return digits === undefined ? undefined : Number(digits);
  });
}

function assetKey(copy: Readonly<FinalizedVmHeldCopyV1>): string {
  return JSON.stringify([copy.contextGraphId, copy.ual]);
}

function proofOf(
  copy: Readonly<FinalizedVmHeldCopyV1>,
  envelope: Readonly<ConfirmedGraphKnowledgeAssetMetadataEnvelope>,
): string {
  const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
  return JSON.stringify([
    copy.kaId,
    copy.assertionVersion,
    copy.assertionRoot,
    (copy.anySubGraph ? envelope.subGraphName : copy.subGraphName) ?? null,
    envelope.batchId.toString(),
    envelope.assertionVersion,
    hex(envelope.merkleRoot),
    envelope.subGraphName ?? null,
    envelope.assertionGraph,
    envelope.publicTripleCount,
    envelope.privateTripleCount,
    envelope.privateMerkleRoot === undefined ? null : hex(envelope.privateMerkleRoot),
  ]);
}
