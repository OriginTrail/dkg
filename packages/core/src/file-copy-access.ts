/**
 * Copies of files that can hold a token or a key: a copy is never readable by more users than the file it was made
 * from, not even while it is being written. On Windows a mode only says whether a file is read-only.
 */
import { chmodSync, closeSync, fchmodSync, fchownSync, openSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';

/**
 * Write `content` to a new file at `path`, in place of whatever is there. It gets the owner and group of the first of
 * `originals` that exists (links are followed) and only the permissions that all of them give; when none exists, only
 * its owner can use it.
 */
export function writeCopyLikeSync(path: string, content: string | Uint8Array, ...originals: string[]): void {
  const found = originals.flatMap((original) => statSync(original, { throwIfNoEntry: false }) ?? []);
  const mode = found.reduce((common, original) => common & original.mode, found.length > 0 ? 0o777 : 0o600);
  // A file that stays in place would keep its own mode, and a link would send the content elsewhere.
  rmSync(path, { force: true });
  const file = openSync(path, 'wx', mode & 0o600);
  try {
    if (found.length > 0) giveAccess(file, found[0].uid, found[0].gid, mode);
    writeFileSync(file, content);
  } finally {
    closeSync(file);
  }
}

/** Open a file that only its owner can use yet to the users `mode` names. */
function giveAccess(file: number, uid: number, gid: number, mode: number): void {
  let allowed = mode;
  try {
    fchownSync(file, uid, gid);
  } catch {
    // It has another group than the original, so that group gets only what everyone gets.
    const everyone = mode & 0o007;
    allowed = (mode & 0o700) | (everyone << 3) | everyone;
  }
  try {
    fchmodSync(file, allowed);
  } catch {
    // A file system without modes: the file stays as it was created.
  }
}

/** Rename `from` over `to`, first taking from it the permissions that the file it replaces does not give. */
export function renameWithoutWideningSync(from: string, to: string): void {
  const mode = statSync(from).mode & 0o777;
  const allowed = mode & (statSync(to, { throwIfNoEntry: false })?.mode ?? mode);
  if (allowed !== mode) chmodSync(from, allowed);
  renameSync(from, to);
}
