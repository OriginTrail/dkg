import { snapshotHash, type DirectorySnapshotLifecycleGate } from './workspace-snapshot-lifecycle.js';
import type { SnapshotPageIndexStore } from './workspace-snapshot-store.js';

/** Rows one pass looks at; the next pass continues after them. */
const SWEEP_BATCH = 256;

interface SnapshotPageIndexSweeperOptions {
  readonly pageIndexStore?: SnapshotPageIndexStore;
  /** Whether the file that a row describes is there now; rejects when that cannot be told. */
  readonly indexedFileExists: (hash: string) => Promise<boolean>;
  readonly log?: (message: string) => void;
}

/**
 * Removes page-index rows whose snapshot file is gone: left by an eviction whose row deletion failed
 * or was interrupted, by a process that collects files without the index store, or by an older version.
 *
 * It cannot remove the row of a snapshot that exists or is being written. A write and a page read put
 * the file first and the row second, both under one shared lease, so once this sweep holds the
 * exclusive lease and finds no file, no row can be on its way in this process. The lease does not
 * reach another process, which may write the file and its row right after that check. The row is
 * therefore deleted only as it was listed, before the check: a rewritten row carries the times of its
 * new file and stays.
 */
export class SnapshotPageIndexSweeper {
  private cursor = '';
  constructor(
    private readonly lifecycleGate: DirectorySnapshotLifecycleGate,
    private readonly options: SnapshotPageIndexSweeperOptions,
  ) {}

  /** Best effort, it never rejects. `presentHashes` are the payloads this collection pass found. */
  async sweep(presentHashes: ReadonlySet<string>): Promise<void> {
    const { pageIndexStore, indexedFileExists, log } = this.options;
    if (!pageIndexStore?.list || !pageIndexStore.deleteListed) return;
    // No file at all looks more like a volume that is not mounted than like a store full of orphans.
    if (presentHashes.size === 0) return;
    let removed = 0;
    try {
      const rows = await pageIndexStore.list(this.cursor, SWEEP_BATCH);
      for (const row of rows) {
        this.cursor = row.snapshotDigest;
        const hash = snapshotHash(row.snapshotDigest);
        if (presentHashes.has(hash)) continue;
        // A busy digest is skipped; a later round over the rows comes back to it.
        await this.lifecycleGate.tryCollect(hash, async () => {
          if (await indexedFileExists(hash)) return;
          if (await pageIndexStore.deleteListed!(row)) removed += 1;
        });
      }
      if (rows.length < SWEEP_BATCH) this.cursor = '';
    } catch (error) {
      log?.(`[SWM-SNAPSHOT-GC] page index sweep stopped: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (removed > 0) log?.(`[SWM-SNAPSHOT-GC] removed page index rows without a snapshot file: ${removed}`);
  }
}
