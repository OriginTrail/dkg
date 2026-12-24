/**
 * How saves of the node config are made, whichever route, job or command makes them. They take turns: each runs once
 * those before it are done and writes the config as it stands when its turn comes, so a save that ends later never
 * writes an older copy of the config over a change that another save made and answered. And a config file a save
 * makes, or puts in place of the old one, takes the owner, group and permissions of the config file the node read (a
 * config.json made beside config.yaml with its owner let write it), so the keys a config holds are never left readable
 * by more users than before, nor by another group. The new config is written whole to a file beside the old one, which
 * it then replaces (`replaceConfigFile`), so a full disk or a process that ends halfway never leaves it cut off.
 */
import { chmod, chown, readlink, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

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
interface FileAccess {
  uid: number;
  gid: number;
  mode: number;
}

/** The owner, group and permissions of the first of `paths` that is there: none when none is. */
async function accessOfFirst(paths: readonly string[]): Promise<FileAccess | undefined> {
  for (const path of paths) {
    const held = await stat(path).then((file) => ({ uid: file.uid, gid: file.gid, mode: file.mode & 0o777 }), () => undefined);
    if (held !== undefined) return held;
  }
  return undefined;
}

/**
 * The owner, group and permissions a config.json made beside another config file (config.yaml, say) takes: those of
 * the first of `paths` that is there, with its owner let write it.
 */
async function newConfigAccess(paths: readonly string[]): Promise<FileAccess | undefined> {
  const access = await accessOfFirst(paths);
  return access && { ...access, mode: access.mode | 0o200 };
}

/**
 * Give `file`, written readable by its owner alone, the owner and group `access` names, then its permissions, so that
 * no other group is ever given them. A process gives a file only a group it is in, unless it runs as root: when `file`
 * may not have that owner and group, it stays its owner's alone.
 */
async function withAccess(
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

/** The file calls a save of the config makes: the node's own, unless a test gives others. */
export interface ConfigFileIo {
  writeFile(path: string, data: string, options: { mode?: number; flag?: string; flush?: boolean }): Promise<unknown>;
  rename(from: string, to: string): Promise<unknown>;
  unlink(path: string): Promise<unknown>;
  /** Gives a file an owner and a group: the node's own `chown` unless a test gives another. */
  chown?(path: string, uid: number, gid: number): Promise<unknown>;
}

/** The file a write to `path` lands in: where its links lead, also when the last of them points at no file yet. */
async function writtenFile(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (err) {
    if ((err as { code?: unknown }).code !== 'ENOENT') throw err;
  }
  const to = await readlink(path).catch(() => undefined);
  return to === undefined ? path : writtenFile(resolve(await realpath(dirname(path)), to));
}

/**
 * Replace the config file at `path` with `data`: written and flushed to a file beside it, which is then renamed over
 * it, so the config is at every moment either the old one or the new one, whole. A save that fails leaves the old file,
 * removes the one beside it and says which file it could not save. A link stays one: the file it points to is the one
 * replaced. The new file keeps the old one's owner, group and permissions; where there was none it takes those of the
 * first of `beside` that is there (`newConfigAccess`), else `newMode`, else the process's default. A new file takes the
 * process's group (or its folder's), so it is written readable by its owner alone and given the permissions only once
 * it has the old file's owner and group; when the node may not give it those, it stays its owner's alone.
 */
export async function replaceConfigFile(
  path: string,
  data: string,
  { beside = [], newMode, io = { writeFile, rename, unlink } }: { beside?: readonly string[]; newMode?: number; io?: ConfigFileIo } = {},
): Promise<void> {
  const target = await writtenFile(path);
  const access = (await accessOfFirst([target])) ?? (await newConfigAccess(beside));
  const part = `${target}.tmp.${process.pid}.${Date.now().toString(36)}`;
  try {
    await io.writeFile(part, data, { mode: access ? 0o600 : newMode, flag: 'wx', flush: true });
    if (access) await withAccess(part, access, io.chown);
    await io.rename(part, target);
  } catch (err) {
    await io.unlink(part).catch(() => undefined);
    if (err instanceof Error) err.message = `Could not save ${target}: ${err.message}`;
    throw err;
  }
}
