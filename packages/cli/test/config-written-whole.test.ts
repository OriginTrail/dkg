/**
 * config.json is written whole: to a file beside it that then replaces it. A save that fails partway, on a full disk
 * say, leaves the old config as it was. Where the file cannot be replaced it is written in place. The file calls here
 * are the real ones unless a test makes a write stop halfway, or a rename, a change of owner or a question whether the
 * file may be written fail. So every case runs the same on every system and for every user.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DkgHomeFiles, type DkgConfig } from '../src/config.js';
import { removeConfigLeftovers, replaceConfigFile } from '../src/config-saves.js';

/**
 * `full` makes writes stop halfway; `rename` is the code every rename fails with; `foreign` refuses every change of
 * owner; `readOnly` says no file may be written; `modes` are the permissions of each new file right after it was
 * written.
 */
const disk = vi.hoisted(() => ({
  full: false, rename: '', foreign: false, readOnly: false, watch: false, modes: [] as number[],
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const refuseIfFull = async (write: (data: string) => Promise<unknown>, data: string) => {
    if (!disk.full) return write(data);
    await write(data.slice(0, 12));
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  };
  return {
    ...real,
    access: async (path: string, mode?: number) => {
      if (disk.readOnly && mode === real.constants.W_OK) {
        throw Object.assign(new Error(`EACCES: permission denied, access '${path}'`), { code: 'EACCES' });
      }
      await real.access(path, mode);
    },
    open: async (...args: Parameters<typeof real.open>) => {
      const file = await real.open(...args);
      if (args[1] !== 'wx') return file;
      return {
        writeFile: async (data: string) => {
          await refuseIfFull((text) => file.writeFile(text), data);
          if (disk.watch) disk.modes.push((await file.stat()).mode & 0o777);
        },
        sync: () => file.sync(),
        close: () => file.close(),
      };
    },
    rename: async (from: string, to: string) => {
      if (disk.rename) throw Object.assign(new Error(`${disk.rename}: rename refused`), { code: disk.rename });
      await real.rename(from, to);
    },
    chown: async (path: string, uid: number, gid: number) => {
      if (disk.foreign) throw Object.assign(new Error('EPERM: operation not permitted, chown'), { code: 'EPERM' });
      await real.chown(path, uid, gid);
    },
    writeFile: async (...[path, data, options]: Parameters<typeof real.writeFile>) => {
      await refuseIfFull((text) => real.writeFile(path, text, options), String(data));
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
    Object.assign(disk, { full: false, rename: '', foreign: false, readOnly: false, watch: false, modes: [] });
  });

  afterEach(async () => {
    Object.assign(disk, { full: false, rename: '', foreign: false, readOnly: false, watch: false });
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
    expect({ ino: after.ino, mode: after.mode & 0o777 }).toEqual({ ino: before.ino, mode: before.mode & 0o777 });
    expect((await files.loadConfig()).name).toBe(name);
    expect(await readdir(home)).toEqual(['config.json']);
  };
  /** `run` as on another system: what a refused rename means depends on it. */
  const onPlatform = async (name: NodeJS.Platform, run: () => Promise<unknown>) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: name });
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
    await onPlatform('win32', async () => files.saveConfig(await named('held')));
    await expectWrittenInPlace(before, 'held');
  });

  it.each([['EPERM', 'linux'], ['EACCES', 'linux'], ['ENOSPC', 'linux'], ['ENOSPC', 'win32']] as const)(
    'leaves the old config when the rename fails for another reason (%s on %s)', async (code, system) => {
      await made();
      disk.rename = code;
      await onPlatform(system, async () => {
        await expect(files.saveConfig(await named('lost'))).rejects.toThrow(`config.json: ${code}: rename refused`);
      });
      expect(await readFile(json, 'utf8')).toBe('{}\n');
      expect(await readdir(home)).toEqual(['config.json']);
    });

  it('writes a config whose owner a new file may not be given in place, so that it stays theirs', async () => {
    const before = await made();
    disk.foreign = true;
    await files.saveConfig(await named('theirs'));
    await expectWrittenInPlace(before, 'theirs');
  });

  it('refuses a config that may not be written, as before, and leaves it', async () => {
    await made();
    await chmod(json, 0o440);
    disk.readOnly = true;
    await expect(files.saveConfig(await named('refused'))).rejects.toThrow(/Could not save .*config\.json: EACCES/);
    expect(await readFile(json, 'utf8')).toBe('{}\n');
    expect((await stat(json)).mode & 0o222).toBe(0);
    expect(await readdir(home)).toEqual(['config.json']);
  });

  it('leaves a file it did not make, one that has the name its own would take', async () => {
    await made();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const taken = `${json}.tmp.${process.pid}.${(1_000).toString(36)}`;
    await writeFile(taken, 'someone else wrote this');
    try {
      await expect(files.saveConfig(await named('collided'))).rejects.toThrow('EEXIST');
    } finally {
      now.mockRestore();
    }
    expect(await readFile(taken, 'utf8')).toBe('someone else wrote this');
    expect(await readFile(json, 'utf8')).toBe('{}\n');
  });

  /** File calls with which no new file can be made: making one fails with `code`. */
  const noNewFiles = (code: string) => ({
    open: async (): Promise<never> => { throw Object.assign(new Error(`${code}: open refused`), { code }); },
    writeFile,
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

  it('removes what saves of a killed process left in the folder an hour ago or more, and nothing else', async () => {
    const age = async (file: string, minutes: number) => {
      const then = new Date(Date.now() - minutes * 60_000);
      await utimes(file, then, then);
    };
    await made();
    await age(json, 120);
    // A real leftover: the save gets as far as the file beside the config, and nothing takes it away.
    const killed = async () => { throw new Error('killed here'); };
    await expect(replaceConfigFile(json, '{"name":"half"}\n', {
      io: { open, writeFile, rename: killed, unlink: async () => undefined },
    })).rejects.toThrow('killed here');
    const [left] = (await readdir(home)).filter((name) => name !== 'config.json');
    await age(join(home, left!), 61);
    const kept = ['config.json.tmp.4243.mb3k2a1z', 'config.json.tmp.bak', 'config.yaml.tmp.4242.mb3k2a1z', 'store.nq.tmp'];
    for (const name of kept) {
      await writeFile(join(home, name), 'x');
      await age(join(home, name), name === 'config.json.tmp.4243.mb3k2a1z' ? 30 : 120);
    }
    await mkdir(join(home, 'config.json.tmp.1.mb3k2a1z'));
    await age(join(home, 'config.json.tmp.1.mb3k2a1z'), 120);

    await removeConfigLeftovers(home);

    expect((await readdir(home)).sort()).toEqual(['config.json', 'config.json.tmp.1.mb3k2a1z', ...kept].sort());
    await expect(removeConfigLeftovers(join(dir, 'not-there'))).resolves.toBeUndefined();
  });
});
