// SPDX-License-Identifier: Apache-2.0
import type { DurableManifestDigest } from './checkpoint/state.js';

export const DOWNLOAD_WAIT_FIRST_MS = 15 * 60_000;
export const DOWNLOAD_WAIT_MAX_MS = 60 * 60_000;

interface Wait { readonly until: number; readonly ms: number; readonly generation: string }

/**
 * The wait after a full download that a check without a result made necessary and that
 * changed nothing: the node held everything, only its store was too slow to say so.
 * Assets known to be missing are fetched during the wait as always; it only keeps the
 * next check without a result from downloading the same graph again. Each such download
 * in a row doubles it.
 */
export class DurableDownloadWait {
  private readonly waits = new Map<string, Wait>();

  /** The generation the last download found stored, as long as the wait after it lasts. */
  confirmedGeneration(contextGraphId: string): string | undefined {
    const wait = this.waits.get(contextGraphId);
    return wait && Date.now() < wait.until ? wait.generation : undefined;
  }

  /** A recovery reached the end of the graph. */
  recordCompleted(contextGraphId: string, run: {
    readonly undecided: boolean; readonly insertedDataTriples: number; readonly generation?: DurableManifestDigest;
  }): void {
    if (!run.undecided || run.insertedDataTriples > 0 || run.generation === undefined) {
      this.waits.delete(contextGraphId);
      return;
    }
    const ms = Math.min((this.waits.get(contextGraphId)?.ms ?? DOWNLOAD_WAIT_FIRST_MS / 2) * 2, DOWNLOAD_WAIT_MAX_MS);
    this.waits.set(contextGraphId, { until: Date.now() + ms, ms, generation: run.generation });
  }
}
