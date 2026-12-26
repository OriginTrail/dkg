// SPDX-License-Identifier: Apache-2.0

/** Where a Context Graph's list of Knowledge Assets ends in the node's own chain index. */
export interface IndexedContextGraphCount {
  /**
   * How many assets the index lists: what `getContextGraphKCCount` answered at
   * `blockNumber`, unless an endpoint left out an event when the index read it.
   */
  readonly count: bigint;
  /**
   * The asset at position `count - 1` of that list; absent when it is empty.
   *
   * The index lists the chain's assets in the chain's order, with gaps at worst,
   * and every gap moves the assets after it to a lower position. So when the
   * chain has this asset at this position too, nothing before it is missing.
   */
  readonly lastKaId?: bigint;
  /** The last block the index had walked. */
  readonly blockNumber: number;
}

export interface IndexedContextGraphCountReader {
  /**
   * `getContextGraphKCCount` without a chain request, with the last asset it
   * counts and the block it is true for. A caller that has compared the two with
   * the chain can pass the answer to `getContextGraphKCAt`, which then takes
   * positions from the same list.
   *
   * It is as old as the index's last pass, so an asset registered since then is
   * missing from it. Only a caller that comes back to the graph anyway may use
   * it. `undefined` whenever the index can't prove an answer: it is cold,
   * stalled, or doesn't reach back to the graph's creation.
   */
  getIndexedContextGraphKCCount?(contextGraphId: bigint): Promise<IndexedContextGraphCount | undefined>;
}
