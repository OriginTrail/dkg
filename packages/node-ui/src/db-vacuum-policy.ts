// When the node-ui.db prune returns free pages to the OS with a VACUUM.

// SQLite reports reusable-but-not-yet-reclaimed pages via freelist_count.
// With the default 4 KiB page size this is roughly 4 MiB, large enough
// to avoid VACUUM churn on idle nodes but small enough to retry a failed
// V15 FTS-drop reclamation immediately on the next prune.
export const VACUUM_FREE_PAGE_THRESHOLD = 1_000;

// A VACUUM copies every live page into a new file, and better-sqlite3 runs it
// synchronously, so the daemon is blocked for the whole copy: about a minute
// for a 2 GB node-ui.db, long enough for its store requests to time out. Free
// pages cost only disk, because SQLite reuses them for new rows. So a VACUUM
// runs only when at least this share of the file is free, and the routine
// prune of a large database (a few MB freed of gigabytes) never rewrites it.
export const VACUUM_FREE_SHARE_THRESHOLD = 0.25;

/**
 * Whether returning `freePages` of a `totalPages` node-ui.db to the OS is worth
 * a VACUUM. `force` (a large log-volume delete) waives only the page floor: the
 * free share must still be large, since the copy's cost follows the live pages.
 */
export function shouldVacuumNodeUiDb(freePages: number, totalPages: number, force: boolean): boolean {
  if (!(freePages > 0) || !(totalPages > 0)) return false;
  if (!force && freePages <= VACUUM_FREE_PAGE_THRESHOLD) return false;
  return freePages >= totalPages * VACUUM_FREE_SHARE_THRESHOLD;
}
