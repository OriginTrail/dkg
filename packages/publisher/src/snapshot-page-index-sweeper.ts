import { snapshotHash, type DirectorySnapshotLifecycleGate } from './workspace-snapshot-lifecycle.js';
import type { SnapshotPageIndexStore } from './workspace-snapshot-store.js';

/** Rows one pass looks at; the next pass continues after them. */
const SWEEP_BATCH = 256;

interface SnapshotPageIndexSweeperOptions {
  readonly pageIndexStore?: SnapshotPageIndexStore;
  /** Called under the exclusive lease; removes nothing while the indexed file exists. Resolves whether it did. */
  readonly removeDerivedState: (hash: string) => Promise<boolean>;
  readonly log?: (message: string) => void;
}

/**
 * Removes page-index rows whose snapshot file is gone: left by an eviction whose row deletion failed
 * or was interrupted, by a process that collects files without the index store, or by an older version.
 *
 * It cannot remove the row of a snapshot that exists or is being written. A write creates the file
 * before its row, and a page read indexes a file that it has opened; both hold a shared lease until the
 * row is stored. So once this sweep holds the exclusive lease and finds no file, no row can be on its
 * way. The lease covers one process, which is enough: only the daemon opens the index store. A row lost
 * to a second writer would be rebuilt from the file on the next paged read.
 */
export class SnapshotPageIndexSweeper {
  private cursor = '';
  constructor(
    private readonly lifecycleGate: DirectorySnapshotLifecycleGate,
    private readonly options: SnapshotPageIndexSweeperOptions,
  ) {}

  /** Best effort, it never rejects. `presentHashes` are the payloads this collection pass found. */
  async sweep(presentHashes: ReadonlySet<string>): Promise<void> {
    const { pageIndexStore, removeDerivedState, log } = this.options;
    if (!pageIndexStore?.list || !pageIndexStore.delete) return;
    // No file at all looks more like a volume that is not mounted than like a store full of orphans.
    if (presentHashes.size === 0) return;
    let removed = 0;
    try {
      const digests = await pageIndexStore.list(this.cursor, SWEEP_BATCH);
      for (const digest of digests) {
        this.cursor = digest;
        const hash = snapshotHash(digest);
        if (presentHashes.has(hash)) continue;
        // A busy digest is skipped; a later round over the rows comes back to it.
        if (await this.lifecycleGate.tryCollect(hash, () => removeDerivedState(hash))) removed += 1;
      }
      if (digests.length < SWEEP_BATCH) this.cursor = '';
    } catch (error) {
      log?.(`[SWM-SNAPSHOT-GC] page index sweep stopped: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (removed > 0) log?.(`[SWM-SNAPSHOT-GC] removed page index rows without a snapshot file: ${removed}`);
  }
}
