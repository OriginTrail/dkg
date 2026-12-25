/**
 * Backups of files that can hold a token or a key, and restores from them. A backup is never readable by more users
 * than the file it was made from, not even while it is being written, and a restore shows its content to nobody the
 * backup kept out. On Windows a mode only says whether a file is read-only.
 */
import { chmodSync, closeSync, fchmodSync, fchownSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';

/** The group and other permissions of `mode` that `limit` gives too; the owner's stay as they are. */
const narrow = (mode: number, limit: number): number => mode & (limit | 0o700) & 0o777;

/**
 * Write `content` to a new file at `path`, in place of whatever is there. It gets the mode of `original`, and the
 * owner and group of `inPlaceOf`, whose users are the only ones besides its owner that can use it. Links are followed
 * to both.
 */
export function writeCopyLikeSync(path: string, content: string | Uint8Array, original: string, inPlaceOf = original): void {
  const users = statSync(inPlaceOf);
  let mode = narrow(statSync(original).mode, users.mode);
  // A file that stays in place would keep its own mode, and a link would send the content elsewhere.
  rmSync(path, { force: true });
  const file = openSync(path, 'wx', 0o600);
  try {
    // Only root can give a file to another owner; a group member can still give it to the group.
    try { fchownSync(file, -1, users.gid); } catch { mode &= 0o700; }
    try { fchownSync(file, users.uid, -1); } catch { /* It stays with whoever made it. */ }
    try { fchmodSync(file, mode); } catch { /* A file system without modes. */ }
    writeFileSync(file, content);
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  } finally {
    closeSync(file);
  }
}

/**
 * Put the content of `backup` into the file at `path` and remove the backup. The file is written in place, so it keeps
 * its owner, group and links, and the backup goes only once the content is on disk. Its mode stays too, except that
 * the group or all others lose their access when the backup does not let them read. When the file is gone or can't be
 * written, the backup takes its place instead, if possible without access that the file did not give.
 */
export function restoreBackupSync(backup: string, path: string): void {
  const present = statSync(path, { throwIfNoEntry: false });
  if (present) {
    const content = readFileSync(backup);
    const saved = statSync(backup);
    const readers = (saved.mode & 0o040 ? 0o070 : 0) | (saved.mode & 0o004 ? 0o007 : 0);
    const mode = narrow(present.mode, readers);
    // A backup of another group can be narrow only because its maker could not set the file's group. That says nothing
    // about who may read the content, so it takes nobody's access away.
    if (saved.gid === present.gid && mode !== (present.mode & 0o777)) {
      try { chmodSync(path, mode); } catch { /* Only the owner of the file can. */ }
    }
    try {
      writeFileSync(path, content, { flush: true });
      try { rmSync(backup); } catch { /* The file is restored; the backup may stay. */ }
      return;
    } catch {
      try { chmodSync(backup, narrow(statSync(backup).mode, present.mode)); } catch { /* A wide file beats none. */ }
    }
  }
  renameSync(backup, path);
}
