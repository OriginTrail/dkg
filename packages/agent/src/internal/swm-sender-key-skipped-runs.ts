// SPDX-License-Identifier: Apache-2.0
/**
 * Messages of a gap too long to save a key for each: `from` to `until`
 * (exclusive), none of them opened yet, and the chain key of the first.
 */
export type SwmSenderKeySkippedRun = { from: number; until: number; chainKey: Uint8Array };

/** The runs after message `index`, whose successor has `nextChainKey`, has been used up. */
export function withoutSkippedMessage(
  runs: readonly SwmSenderKeySkippedRun[], index: number, nextChainKey: Uint8Array,
): SwmSenderKeySkippedRun[] {
  return runs.flatMap(run => index < run.from || index >= run.until ? [run] : [
    { ...run, until: index },
    { from: index + 1, until: run.until, chainKey: nextChainKey },
  ].filter(({ from, until }) => from < until));
}
