/**
 * config.json is written whole: to a file beside it that then replaces it. A save that fails partway, on a full disk
 * say, leaves the old config as it was. Where the file cannot be replaced it is written in place. The file calls here
 * are the real ones unless a test makes a write stop halfway, or a rename or a change of owner fail.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DkgHomeFiles, type DkgConfig } from '../src/config.js';
import { replaceConfigFile } from '../src/config-saves.js';

/**
 * `full` makes writes stop halfway; `rename` is the code every rename fails with; `foreign` refuses every change of
 * owner; `modes` are the permissions of each file right after it was written.
 */
const disk = vi.hoisted(() => ({ full: false, rename: '', foreign: false, watch: false, modes: [] as number[] }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    rename: async (from: string, to: string) => {
      if (disk.rename) throw Object.assign(new Error(`${disk.rename}: rename refused`), { code: disk.rename });
      await real.rename(from, to);
    },
    chown: async (path: string, uid: number, gid: number) => {
      if (disk.foreign) throw Object.assign(new Error('EPERM: operation not permitted, chown'), { code: 'EPERM' });
      await real.chown(path, uid, gid);
    },
    writeFile: async (...[path, data, options]: Parameters<typeof real.writeFile>) => {
      if (disk.full) {
        await real.writeFile(path, String(data).slice(0, 12), options);
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      }
      await real.writeFile(path, data, options);
      if (disk.watch) disk.modes.push((await real.stat(path as string)).mode & 0o777);
    },
  };
});

describe('saveConfig writes config.json whole', () => {
  let dir: string;
  let home: string;
  let files: DkgHomeFiles;
  let json: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dkg-config-whole-'));
    home = join(dir, 'home');
    await mkdir(home);
    files = new DkgHomeFiles(home);
    json = files.configPath;
    Object.assign(disk, { full: false, rename: '', foreign: false, watch: false, modes: [] });
  });

  afterEach(async () => {
    Object.assign(disk, { full: false, rename: '', foreign: false, watch: false });
    await rm(dir, { recursive: true, force: true });
  });

  const named = async (name: string) => ({ ...(await files.loadConfig()), name }) as DkgConfig;

  it('leaves the old config as it was when a write fails halfway, and says which file it could not save', async () => {
    await files.saveConfig(await named('first'));
    const before = await readFile(json, 'utf8');
    disk.full = true;
    const failed = await files.saveConfig(await named('second')).then(() => undefined, (err: Error & { code?: string }) => err);
    disk.full = false;
    expect(await readFile(json, 'utf8')).toBe(before);
    expect(failed?.code).toBe('ENOSPC');
    expect(failed?.message).toContain('config.json: ENOSPC: no space left on device');
    expect(await readdir(home)).toEqual(['config.json']);
    await files.saveConfig(await named('third'));
    expect((await files.loadConfig()).name).toBe('third');
  });

  it('replaces the file and keeps its permissions, the file beside it readable by its owner alone until then', async () => {
    await writeFile(json, '{}\n');
    await chmod(json, 0o640);
    const before = await stat(json);
    disk.watch = true;
    await files.saveConfig(await named('kept'));
    const after = await stat(json);
    expect(after.ino).not.toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o640);
    expect(disk.modes).toHaveLength(1);
    expect(disk.modes[0]! & 0o077).toBe(0);
    expect(await readdir(home)).toEqual(['config.json']);
  });

  it('keeps a config that is a link one, also when the file it points to is not there yet', async () => {
    const elsewhere = join(dir, 'kept-elsewhere');
    await mkdir(elsewhere);
    const target = join(elsewhere, 'config.json');
    await symlink(join('..', 'kept-elsewhere', 'config.json'), json);
    for (const name of ['made', 'replaced']) {
      await files.saveConfig(await named(name));
      expect((await lstat(json)).isSymbolicLink()).toBe(true);
      expect(JSON.parse(await readFile(target, 'utf8')).name).toBe(name);
    }
    disk.full = true;
    await expect(files.saveConfig(await named('lost'))).rejects.toThrow('no space left on device');
    expect((await lstat(json)).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(target, 'utf8')).name).toBe('replaced');
    expect(await readdir(elsewhere)).toEqual(['config.json']);
  });

  /** A config.json that is there, readable by its owner and group, and what the file is before a save. */
  const made = async () => {
    await writeFile(json, '{}\n');
    await chmod(json, 0o640);
    return stat(json);
  };
  /** The save went into the file itself: the same file, its permissions, the new name and nothing beside it. */
  const expectWrittenInPlace = async (before: Awaited<ReturnType<typeof made>>, name: string) => {
    const after = await stat(json);
    expect({ ino: after.ino, mode: after.mode & 0o777 }).toEqual({ ino: before.ino, mode: 0o640 });
    expect((await files.loadConfig()).name).toBe(name);
    expect(await readdir(home)).toEqual(['config.json']);
  };
  const onWindows = async (run: () => Promise<void>) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try { await run(); } finally { Object.defineProperty(process, 'platform', platform); }
  };

  it.each(['EBUSY', 'EXDEV'])('writes a file that cannot be replaced (%s) in place', async (code) => {
    const before = await made();
    disk.rename = code;
    await files.saveConfig(await named('mounted'));
    await expectWrittenInPlace(before, 'mounted');
  });

  it.each(['EPERM', 'EACCES'])('writes a file another program holds on Windows (%s) in place', async (code) => {
    const before = await made();
    disk.rename = code;
    await onWindows(async () => files.saveConfig(await named('held')));
    await expectWrittenInPlace(before, 'held');
  });

  it.skipIf(process.platform === 'win32').each(['EPERM', 'EACCES', 'ENOSPC'])(
    'leaves the old config when the rename fails for another reason (%s)', async (code) => {
      await made();
      disk.rename = code;
      await expect(files.saveConfig(await named('lost'))).rejects.toThrow(`config.json: ${code}: rename refused`);
      expect(await readFile(json, 'utf8')).toBe('{}\n');
      expect(await readdir(home)).toEqual(['config.json']);
    });

  it('writes a config whose owner a new file may not be given in place, so that it stays theirs', async () => {
    const before = await made();
    disk.foreign = true;
    await files.saveConfig(await named('theirs'));
    await expectWrittenInPlace(before, 'theirs');
  });

  it.skipIf(process.getuid?.() === 0)('refuses a config made read-only, as before, and leaves it', async () => {
    await made();
    await chmod(json, 0o440);
    await expect(files.saveConfig(await named('refused'))).rejects.toThrow(/Could not save .*config\.json: E(ACCES|PERM)/);
    expect(await readFile(json, 'utf8')).toBe('{}\n');
    expect((await stat(json)).mode & 0o777).toBe(0o440);
    expect(await readdir(home)).toEqual(['config.json']);
  });

  /** File calls with which no new file can be made: writing one that must not be there yet fails with `code`. */
  const noNewFiles = (code: string) => ({
    writeFile: async (path: string, data: string, options: { flag?: string }) => {
      if (options.flag === 'wx') throw Object.assign(new Error(`${code}: open refused`), { code });
      await writeFile(path, data, options);
    },
    rename,
    unlink,
  });

  it.each(['EACCES', 'EPERM', 'EROFS'])('writes a config in place where no file can be made beside it (%s)', async (code) => {
    const before = await made();
    await replaceConfigFile(json, '{"name":"sealed"}\n', { io: noNewFiles(code) });
    await expectWrittenInPlace(before, 'sealed');
  });

  it('does not write in place when the file beside it fails for another reason, or there is no config', async () => {
    await expect(replaceConfigFile(json, '{}\n', { io: noNewFiles('EACCES') })).rejects.toThrow('EACCES: open refused');
    expect(await readdir(home)).toEqual([]);
    await made();
    for (const code of ['ENOSPC', 'EIO']) {
      await expect(replaceConfigFile(json, '{"name":"lost"}\n', { io: noNewFiles(code) })).rejects.toThrow(`${code}: open refused`);
    }
    expect(await readFile(json, 'utf8')).toBe('{}\n');
  });

  it('writes two saves one after the other, the later one last', async () => {
    const config = await named('first');
    await Promise.all([files.saveConfig(config), files.saveConfig({ ...config, name: 'second' })]);
    expect((await files.loadConfig()).name).toBe('second');
    await files.saveConfig({ ...config, name: 'third' });
    expect((await files.loadConfig()).name).toBe('third');
    expect(await readdir(home)).toEqual(['config.json']);
  });
});
