// SPDX-License-Identifier: Apache-2.0

/**
 * How a warm graph catalog revalidates once it is due. `blocking`, the
 * default, makes the caller that finds it due wait for the refresh;
 * `background` answers every caller from the warm catalog and refreshes it in
 * one background flight. Cold seeds and dirty rebuilds block either way.
 */
export type GraphSetRevalidation = 'background' | 'blocking';

/** A revalidation starts no sooner than this many times the duration of the last refresh. */
const GRAPH_SET_REVALIDATE_DURATION_FACTOR = 20;

/** The wait before the next revalidation: the interval, or twenty times the last refresh when that is longer. */
export function graphSetRevalidationDelayMs(revalidateMs: number, lastRefreshMs: number): number {
  return Math.max(revalidateMs, GRAPH_SET_REVALIDATE_DURATION_FACTOR * Math.max(0, lastRefreshMs));
}
