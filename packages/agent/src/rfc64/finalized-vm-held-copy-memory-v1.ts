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
 * Both reads stay small, however large the asset is. The memory belongs to one
 * process, so a restart proves everything once more.
 */
import { BoundedLruCache } from '@origintrail-official/dkg-core';
import type { ConfirmedGraphKnowledgeAssetMetadataEnvelope } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';

/** Enough for ten lanes of 1,024 such assets; the one not asked for longest goes first. */
export const FINALIZED_VM_HELD_COPY_MEMORY_MAX_ENTRIES_V1 = 10_240;

export interface FinalizedVmHeldCopyV1 {
  readonly contextGraphId: string;
  readonly ual: string;
  readonly kaId: string;
  readonly assertionVersion: string;
  readonly assertionRoot: string;
  /** The sub-graph in which the copy must be; undefined is the graph itself. */
  readonly subGraphName: string | undefined;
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

  /** Whether exactly this version was proved, and its copy was not touched since. */
  async stillHeld(
    store: TripleStore,
    copy: Readonly<FinalizedVmHeldCopyV1>,
    envelope: Readonly<ConfirmedGraphKnowledgeAssetMetadataEnvelope> | undefined,
  ): Promise<boolean> {
    const key = assetKey(copy);
    const proof = this.#proved.get(key);
    if (proof === undefined) return false;
    if (
      envelope !== undefined
      && proof === proofOf(copy, envelope)
      && await store.countQuads(envelope.assertionGraph, {
        source: 'rfc64-finalized-vm-held-copy-count',
      }) === envelope.publicTripleCount
    ) return true;
    this.#proved.delete(key);
    return false;
  }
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
    copy.subGraphName ?? null,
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
