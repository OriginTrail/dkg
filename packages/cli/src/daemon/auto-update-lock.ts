// The auto-update lock: one update at a time per node, also across
// processes (the daemon's updater and a `dkg update` run share `releases/`).
//
// `releases/.update.lock` is created exclusively and holds `pid:time:random`.
// It is stale when its token is older than UPDATE_LOCK_STALE_MS, when its
// holder has exited, or, for an empty or malformed token, when the file itself
// is older than that. A stale lock is removed only while holding the reclaim
// guard, and only if it is still the file that was inspected, so a lock that
// another updater has just put in its place survives.

import { join } from 'node:path';
import type { Stats } from 'node:fs';
import { _autoUpdateIo } from './manifest.js';

/** A lock older than this is stale: by its token's time, or by the file's age when the token has none. */
const UPDATE_LOCK_STALE_MS = 15 * 60 * 1000;
/** A reclaim guard older than this was left by a process that died holding it. */
const RECLAIM_GUARD_STALE_MS = 60 * 1000;
/** Looks at the lock per acquire: a lock in the way can go or be replaced while we look. */
const LOCK_ROUNDS = 3;

let _lockToken: string | null = null;

export async function acquireUpdateLock(log: (msg: string) => void): Promise<boolean> {
  const lockPath = join(_autoUpdateIo.releasesDir(), ".update.lock");
  try {
    await _autoUpdateIo.mkdir(_autoUpdateIo.releasesDir(), { recursive: true });
  } catch (err: any) {
    log(`Auto-update: could not acquire lock (${err?.code ?? err?.message}), skipping`);
    return false;
  }
  for (let round = 0; round < LOCK_ROUNDS; round++) {
    const created = createUpdateLock(lockPath, log);
    const step = created === "exists" ? await inspectUpdateLock(lockPath, log) : created;
    if (step !== "again") return step;
  }
  log("Auto-update: the update lock kept changing, skipping");
  return false;
}

export async function releaseUpdateLock(): Promise<void> {
  const { releasesDir, readFileSync, unlinkSync } = _autoUpdateIo;
  const lockPath = join(releasesDir(), ".update.lock");
  try {
    if (!_lockToken) return;
    const raw = String(readFileSync(lockPath, "utf-8")).trim();
    if (raw !== _lockToken) return;
    unlinkSync(lockPath);
  } catch {
    /* ok */
  }
  _lockToken = null;
}

/** Creates the lock with our token in it; "exists" when another lock is in the way. */
function createUpdateLock(lockPath: string, log: (msg: string) => void): boolean | "exists" {
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
  let fd: number;
  try {
    fd = _autoUpdateIo.openSync(lockPath, "wx");
  } catch (err: any) {
    if (err?.code === "EEXIST") return "exists";
    log(`Auto-update: could not acquire lock (${err?.code ?? err?.message}), skipping`);
    return false;
  }
  const failure = writeLockToken(fd, token);
  if (failure) {
    // The file is ours but our token never landed (for example ENOSPC on a
    // full disk). Remove it, or every later attempt reads an empty lock.
    try { _autoUpdateIo.unlinkSync(lockPath); } catch {}
    log(`Auto-update: could not acquire lock (${failure.code ?? failure.message}), skipping`);
    return false;
  }
  _lockToken = token;
  return true;
}

/** Writes the token and closes the file once. Returns the first error, so a failed write is the one reported. */
function writeLockToken(fd: number, token: string): any {
  let failure: any = null;
  try {
    _autoUpdateIo.writeFileSync(fd, token);
  } catch (err) {
    failure = err;
  } finally {
    try { _autoUpdateIo.closeSync(fd); } catch (err) { failure ??= err; }
  }
  return failure;
}

/** Decides about a lock in the way: ours, held, too new to judge (fail closed), or stale and removed. */
async function inspectUpdateLock(lockPath: string, log: (msg: string) => void): Promise<boolean | "again"> {
  let seen: Stats;
  let raw: string;
  try {
    // Stat first: if the file is replaced before the read, we judge the new
    // token, and the check before any removal still compares the older file.
    seen = await _autoUpdateIo.stat(lockPath);
    raw = String(_autoUpdateIo.readFileSync(lockPath, "utf-8")).trim();
  } catch (err: any) {
    if (err?.code === "ENOENT") return "again"; // released while we looked
    log("Auto-update: could not acquire lock (EEXIST), skipping");
    return false;
  }
  const [pidPart, timePart] = raw.split(":");
  const lockPid = parseInt(pidPart ?? "", 10);
  const tokenTime = parseInt(timePart ?? "", 10);
  // An empty or malformed token has no time: judge it by the file's age.
  const lockTime = tokenTime || seen.mtimeMs;
  if (Date.now() - lockTime > UPDATE_LOCK_STALE_MS) {
    const removed = await removeStaleUpdateLock(lockPath, seen, log);
    if (removed === "removed" && !tokenTime) {
      log(`Auto-update: removed a stale ${raw ? "malformed" : "empty"} update lock (last written ${new Date(lockTime).toISOString()}), retrying`);
    }
    return removed === "failed" ? false : "again";
  }
  if (lockPid === process.pid) {
    _lockToken = raw;
    return true;
  }
  if (lockPid) {
    try {
      process.kill(lockPid, 0);
      log("Auto-update: another update process holds the lock, skipping");
      return false;
    } catch {
      // Lock holder is dead, remove stale lock
      return (await removeStaleUpdateLock(lockPath, seen, log)) === "failed" ? false : "again";
    }
  }
  // A fresh lock with no owner may still be mid-write: fail closed.
  log("Auto-update: could not acquire lock (EEXIST), skipping");
  return false;
}

/**
 * Removes a stale lock, but only if it is still the file inspected (same
 * inode, size and modification time). "changed" when another updater replaced
 * it or it went away, so the caller looks again; "failed" is logged, and the
 * caller fails closed instead of retrying forever.
 */
async function removeStaleUpdateLock(
  lockPath: string,
  seen: Stats,
  log: (msg: string) => void,
): Promise<"removed" | "changed" | "failed"> {
  const guard = `${lockPath}.reclaim`;
  if (!(await takeReclaimGuard(guard, log))) return "failed";
  try {
    // Check and unlink back to back: nothing else in this process runs in
    // between, and the guard keeps other processes' reclaimers out.
    const now = _autoUpdateIo.statSync(lockPath);
    if (now.ino !== seen.ino || now.size !== seen.size || now.mtimeMs !== seen.mtimeMs) return "changed";
    _autoUpdateIo.unlinkSync(lockPath);
    return "removed";
  } catch (err: any) {
    if (err?.code === "ENOENT") return "changed";
    log(`Auto-update: could not remove a stale update lock (${err?.code ?? err?.message}), skipping`);
    return "failed";
  } finally {
    await _autoUpdateIo.rm(guard, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Takes the guard that lets one process at a time remove a stale lock. It is a
 * directory, so taking it writes no file content and a full disk cannot leave
 * it half made; one older than RECLAIM_GUARD_STALE_MS is removed and taken.
 * False (logged) while another process holds it, or on a file error.
 */
async function takeReclaimGuard(guard: string, log: (msg: string) => void): Promise<boolean> {
  const { mkdir, rm, stat } = _autoUpdateIo;
  try {
    try {
      await mkdir(guard);
      return true;
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
    }
    const madeAt = (await stat(guard)).mtimeMs;
    if (Date.now() - madeAt <= RECLAIM_GUARD_STALE_MS) {
      log("Auto-update: another update process is clearing a stale update lock, skipping");
      return false;
    }
    // Left by a process that died holding it.
    log(`Auto-update: removed a leftover update lock guard (made ${new Date(madeAt).toISOString()})`);
    await rm(guard, { recursive: true, force: true });
    await mkdir(guard);
    return true;
  } catch (err: any) {
    log(`Auto-update: could not remove a stale update lock (${err?.code ?? err?.message}), skipping`);
    return false;
  }
}
