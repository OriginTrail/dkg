// SPDX-License-Identifier: Apache-2.0

/** How many Knowledge Assets a Context Graph has, out of the node's own chain index. */
export interface IndexedContextGraphCount {
  /** What `getContextGraphKCCount` answered at `blockNumber`. */
  readonly count: bigint;
  /** The last block the index had walked. */
  readonly blockNumber: number;
}

export interface IndexedContextGraphCountReader {
  /**
   * `getContextGraphKCCount` without a chain request, from the same list that
   * answers `getContextGraphKCAt`, together with the block it is true for.
   *
   * It is as old as the index's last pass, so an asset registered since then is
   * missing from it. Only a caller that comes back to the graph anyway may use
   * it. `undefined` whenever the index can't prove an answer: it is cold,
   * stalled, or doesn't reach back to the graph's creation.
   */
  getIndexedContextGraphKCCount?(contextGraphId: bigint): Promise<IndexedContextGraphCount | undefined>;
}
