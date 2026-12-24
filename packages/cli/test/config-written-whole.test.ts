/**
 * config.json is written whole: to a file beside it that then replaces it. A save that fails partway, on a full disk
 * say, leaves the old config as it was. `writeFile` here is the real one unless a test makes it stop halfway.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DkgHomeFiles, type DkgConfig } from '../src/config.js';

/** `full` makes the next write stop halfway; `modes` are the permissions of each file right after it was written. */
const disk = vi.hoisted(() => ({ full: false, watch: false, modes: [] as number[] }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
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
    Object.assign(disk, { full: false, watch: false, modes: [] });
  });

  afterEach(async () => {
    Object.assign(disk, { full: false, watch: false });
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

  it('writes two saves one after the other, the later one last', async () => {
    const config = await named('first');
    await Promise.all([files.saveConfig(config), files.saveConfig({ ...config, name: 'second' })]);
    expect((await files.loadConfig()).name).toBe('second');
    await files.saveConfig({ ...config, name: 'third' });
    expect((await files.loadConfig()).name).toBe('third');
    expect(await readdir(home)).toEqual(['config.json']);
  });
});
