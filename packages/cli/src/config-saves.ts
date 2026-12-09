/**
 * How saves of the node config are made, whichever route, job or command makes them. They take turns: each runs once
 * those before it are done and writes the config as it stands when its turn comes, so a save that ends later never
 * writes an older copy of the config over a change that another save made and answered. And a config file a save
 * makes, or puts in place of the old one, takes the owner, group and permissions of the config file the node read (a
 * config.json made beside config.yaml with its owner let write it), so the keys a config holds are never left readable
 * by more users than before, nor by another group.
 */
import { chmod, chown, stat } from 'node:fs/promises';

/** The last save to start: the next one runs once it is done. */
let last: Promise<unknown> = Promise.resolve();

/**
 * Run `save` once every save before it is done, failed or not; until it ends, no other save writes the config. A save
 * that waits for its own turn never ends, so `save` writes the config itself rather than through another saver.
 */
export function inConfigSaveTurn<T>(save: () => Promise<T>): Promise<T> {
  const turn = last.then(save, save);
  last = turn.catch(() => undefined);
  return turn;
}

/** A file's owner, group and permissions. */
export interface FileAccess {
  uid: number;
  gid: number;
  mode: number;
}

/** The owner, group and permissions of the first of `paths` that is there: none when none is. */
export async function accessOfFirst(paths: readonly string[]): Promise<FileAccess | undefined> {
  for (const path of paths) {
    const held = await stat(path).then((file) => ({ uid: file.uid, gid: file.gid, mode: file.mode & 0o777 }), () => undefined);
    if (held !== undefined) return held;
  }
  return undefined;
}

/**
 * The owner, group and permissions a config.json made beside another config file (config.yaml, say) takes: those of
 * the first of `paths` that is there, with its owner let write it, as the saves after it write config.json in place.
 */
export async function newConfigAccess(paths: readonly string[]): Promise<FileAccess | undefined> {
  const access = await accessOfFirst(paths);
  return access && { ...access, mode: access.mode | 0o200 };
}

/**
 * Give `file`, written readable by its owner alone, the owner and group `access` names, then its permissions, so that
 * no other group is ever given them. A process gives a file only a group it is in, unless it runs as root: when `file`
 * may not have that owner and group, it stays its owner's alone.
 */
export async function withAccess(
  file: string,
  access: FileAccess,
  giveOwner: (path: string, uid: number, gid: number) => Promise<unknown> = chown,
): Promise<void> {
  try {
    await giveOwner(file, access.uid, access.gid);
  } catch {
    return;
  }
  await chmod(file, access.mode);
}
