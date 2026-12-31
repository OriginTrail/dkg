/**
 * How saves of the node config are made, whichever route, job or command makes them. They take turns: each runs once
 * those before it are done and writes the config as it stands when its turn comes, so a save that ends later never
 * writes an older copy of the config over a change that another save made and answered. And a config file a save
 * makes, or puts in place of the old one, takes the owner, group and permissions of the config file the node read (a
 * config.json made beside config.yaml with its owner let write it), so the keys a config holds are never left readable
 * by more users than before, nor by another group. The new config is written whole to a file beside the old one, which
 * it then replaces (`replaceConfigFile`), so a full disk or a process that ends halfway does not leave it cut off; only
 * a file that cannot be replaced is still written in place.
 */
import { access, chmod, chown, constants, open, readdir, readlink, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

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

/** The name of the file a save writes beside config.json: `replaceConfigFile`'s, and the one setup's save makes. */
const CONFIG_PART_NAME = /^config\.json\.tmp\.\d+\.[0-9a-z]+$/;

/**
 * Remove from the node's folder the files that saves of config.json left there when their process was killed: regular
 * files of the name a save gives them that are over an hour old, so that none a save is still writing is taken. The
 * config itself and every other file stay. Never fails: what cannot be listed or removed is left.
 */
export async function removeConfigLeftovers(home: string): Promise<void> {
  const entries = await readdir(home, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !CONFIG_PART_NAME.test(entry.name)) continue;
    const file = join(home, entry.name);
    const writtenAt = await stat(file).then((held) => held.mtimeMs, () => undefined);
    if (writtenAt !== undefined && Date.now() - writtenAt > 60 * 60_000) await unlink(file).catch(() => undefined);
  }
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
 * may not have that owner and group, it stays its owner's alone, and false is answered.
 */
async function withAccess(
  file: string,
  wanted: FileAccess,
  giveOwner: (path: string, uid: number, gid: number) => Promise<unknown> = chown,
): Promise<boolean> {
  try {
    await giveOwner(file, wanted.uid, wanted.gid);
  } catch {
    return false;
  }
  await chmod(file, wanted.mode);
  return true;
}

/** The file calls a save of the config makes: the node's own, unless a test gives others. */
export interface ConfigFileIo {
  /** Makes the file beside the config, which must not be there yet, and opens it to write. */
  open(path: string, flags: 'wx', mode?: number): Promise<{
    writeFile(data: string): Promise<unknown>;
    sync(): Promise<unknown>;
    close(): Promise<unknown>;
  }>;
  /** Writes the config file itself, where a new one cannot take its place. */
  writeFile(path: string, data: string, options: { flush: boolean }): Promise<unknown>;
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
 * Whether a rename was refused because the file cannot be replaced though it can still be written: it is mounted on its
 * own, into a container say (EBUSY, EXDEV), or, on Windows, another program holds it open (EPERM, EACCES).
 */
function replaceRefused(err: unknown): boolean {
  const code = (err as { code?: unknown }).code;
  return code === 'EBUSY' || code === 'EXDEV' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES'));
}

/**
 * Whether the file beside the config could not be made because its folder takes no new file, though the config in it
 * may still be written: a link into a folder of root's, say, or a read-only mount around a writable file.
 */
function creationRefused(err: unknown): boolean {
  const code = (err as { code?: unknown }).code;
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS';
}

/**
 * Replace the config file at `path` with `data`: written and flushed to a file beside it, which is then renamed over
 * it, so the config is at every moment either the old one or the new one, whole. A save that fails leaves the old file,
 * removes the one it made beside it and says which file it could not save; a file of that name that was there before is
 * not touched. A link stays one: the file it points to is the one replaced. A file that may not be written, one made read-only say, is refused. The new file keeps the old one's owner,
 * group and permissions; where there was none it takes those of the first of `beside` that is there
 * (`newConfigAccess`), else `newMode`, else the process's default. A new file takes the process's group (or its
 * folder's), so it is written readable by its owner alone and given the permissions only once it has the old file's
 * owner and group; a config.json that is made stays its owner's alone when it may not have those.
 *
 * A file that is there is written in place where a new one cannot take its place, so that whatever could be saved
 * before still can: when its folder takes no new file (`creationRefused`), when the rename is refused
 * (`replaceRefused`), and when the new file may not be given the old one's owner and group, so that the config stays
 * theirs. A write in place that stops halfway does leave the file cut off.
 */
export async function replaceConfigFile(
  path: string,
  data: string,
  { beside = [], newMode, io = { open, writeFile, rename, unlink } }: { beside?: readonly string[]; newMode?: number; io?: ConfigFileIo } = {},
): Promise<void> {
  const target = await writtenFile(path);
  const held = await accessOfFirst([target]);
  const wanted = held ?? (await newConfigAccess(beside));
  const part = `${target}.tmp.${process.pid}.${Date.now().toString(36)}`;
  // Set while the file beside the config is one this save made: no other file is ever removed.
  let ours = false;
  try {
    // A rename would replace a file its owner made read-only, so ask first whether it may be written.
    if (held) await access(target, constants.W_OK);
    const file = await io.open(part, 'wx', wanted ? 0o600 : newMode).catch((err: unknown) => {
      if (held && creationRefused(err)) return undefined;
      throw err;
    });
    if (file) {
      ours = true;
      try {
        await file.writeFile(data);
        await file.sync();
      } finally {
        await file.close();
      }
      const given = wanted === undefined || (await withAccess(part, wanted, io.chown));
      if (given || !held) {
        try {
          await io.rename(part, target);
          return;
        } catch (err) {
          if (!held || !replaceRefused(err)) throw err;
        }
      }
      await io.unlink(part).catch(() => undefined);
      ours = false;
    }
    await io.writeFile(target, data, { flush: true });
  } catch (err) {
    if (ours) await io.unlink(part).catch(() => undefined);
    if (err instanceof Error) err.message = `Could not save ${target}: ${err.message}`;
    throw err;
  }
}
