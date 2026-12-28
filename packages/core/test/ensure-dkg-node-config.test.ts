import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import {
  chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ensureDkgNodeConfig, readPersistedNetworkConfigName } from '../src/ensure-dkg-node-config.js';

/**
 * `full` makes writes stop halfway, as on a full disk; `rename` is the code every rename fails with; `create` the code
 * making a new file fails with; `foreign` refuses every change of owner; `readOnly` says no file may be written. The
 * file calls are the real ones otherwise, so every case runs the same on every system and for every user.
 */
const disk = vi.hoisted(() => ({ full: false, rename: '', create: '', foreign: false, readOnly: false }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    accessSync: (path: string, mode?: number) => {
      if (disk.readOnly && mode === real.constants.W_OK) {
        throw Object.assign(new Error(`EACCES: permission denied, access '${path}'`), { code: 'EACCES' });
      }
      real.accessSync(path, mode);
    },
    openSync: (...args: Parameters<typeof real.openSync>) => {
      if (disk.create && args[1] === 'wx') {
        throw Object.assign(new Error(`${disk.create}: open refused`), { code: disk.create });
      }
      return real.openSync(...args);
    },
    renameSync: (from: string, to: string) => {
      if (disk.rename) throw Object.assign(new Error(`${disk.rename}: rename refused`), { code: disk.rename });
      real.renameSync(from, to);
    },
    chownSync: (path: string, uid: number, gid: number) => {
      if (disk.foreign) throw Object.assign(new Error('EPERM: operation not permitted, chown'), { code: 'EPERM' });
      real.chownSync(path, uid, gid);
    },
    writeFileSync: (...[path, data, options]: Parameters<typeof real.writeFileSync>) => {
      if (!disk.full) return real.writeFileSync(path, data, options);
      real.writeFileSync(path, String(data).slice(0, 12), options);
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    },
  };
});

// `dkgDir()` inside ensureDkgNodeConfig resolves via `resolveDkgConfigHome`,
// where an explicit `DKG_HOME` wins — so pointing it at a temp dir lets us
// assert the written config without touching the real `~/.dkg-dev`.
const NETWORK = { networkName: 'Test Net', defaultNodeRole: 'edge', defaultContextGraphs: [] as string[] };

describe('ensureDkgNodeConfig — store-backend default (issue #960)', () => {
  let tempHome: string;
  const originalEnv = process.env.DKG_HOME;

  beforeEach(() => {
    tempHome = join(tmpdir(), `dkg-ensure-cfg-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tempHome, { recursive: true });
    process.env.DKG_HOME = tempHome;
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.DKG_HOME;
    else process.env.DKG_HOME = originalEnv;
    rmSync(tempHome, { recursive: true, force: true });
  });

  const readWritten = (): Record<string, any> =>
    JSON.parse(readFileSync(join(tempHome, 'config.json'), 'utf-8'));

  it('seeds the oxigraph-server default on a fresh install with no explicit store', () => {
    ensureDkgNodeConfig({ agentName: 'node-a', network: NETWORK, networkConfigName: 'testnet', apiPort: 9200, existing: {} });
    expect(readWritten().store).toEqual({ backend: 'oxigraph-server' });
  });

  it('persists the selected network as config.networkConfig', () => {
    ensureDkgNodeConfig({ agentName: 'node-a', network: NETWORK, networkConfigName: 'mainnet-gnosis', apiPort: 9200, existing: {} });
    expect(readWritten().networkConfig).toBe('mainnet-gnosis');
  });

  it('exposes KA publish lifecycle debug logging in fresh config and defaults it off', () => {
    ensureDkgNodeConfig({ agentName: 'node-a', network: NETWORK, networkConfigName: 'testnet', apiPort: 9200, existing: {} });
    expect(readWritten().logging).toEqual({ kaPublishLifecycleDebug: false });
  });

  it('preserves an explicit KA publish lifecycle debug logging config', () => {
    ensureDkgNodeConfig({
      agentName: 'node-a',
      network: NETWORK,
      networkConfigName: 'testnet',
      apiPort: 9200,
      existing: { logging: { kaPublishLifecycleDebug: true } },
    });
    expect(readWritten().logging).toEqual({ kaPublishLifecycleDebug: true });
  });

  it('rewrites networkConfig to the selected value even when one already exists', () => {
    writeFileSync(
      join(tempHome, 'config.json'),
      JSON.stringify({ name: 'node-a', nodeRole: 'edge', networkConfig: 'testnet' }) + '\n',
    );
    ensureDkgNodeConfig({
      agentName: 'node-a',
      network: NETWORK,
      networkConfigName: 'mainnet-base',
      apiPort: 9200,
      existing: { name: 'node-a', nodeRole: 'edge', networkConfig: 'testnet' },
    });
    expect(readWritten().networkConfig).toBe('mainnet-base');
  });

  it('does NOT flip an existing (block-less) node onto a new backend', () => {
    // Simulate an existing node: a config.json is already on disk (it had been
    // running on the oxigraph-worker runtime fallback). Re-running setup must
    // not silently switch its backend (which would force a store reset).
    writeFileSync(join(tempHome, 'config.json'), JSON.stringify({ name: 'node-a', nodeRole: 'edge' }) + '\n');
    ensureDkgNodeConfig({
      agentName: 'node-a',
      network: NETWORK,
      networkConfigName: 'testnet',
      apiPort: 9200,
      existing: { name: 'node-a', nodeRole: 'edge' },
    });
    expect(readWritten().store).toBeUndefined();
  });

  it('treats a YAML-only existing node as existing (does NOT seed)', () => {
    // loadConfig / resolveDkgConfigHome accept config.yaml as a valid config, so
    // a YAML-only node must not be misclassified as fresh and flipped.
    writeFileSync(join(tempHome, 'config.yaml'), 'name: node-a\nnodeRole: edge\n');
    ensureDkgNodeConfig({
      agentName: 'node-a',
      network: NETWORK,
      networkConfigName: 'testnet',
      apiPort: 9200,
      existing: { name: 'node-a', nodeRole: 'edge' },
    });
    expect(readWritten().store).toBeUndefined();
  });

  it('preserves an explicit existing store block (even on a fresh write)', () => {
    const store = { backend: 'blazegraph', options: { url: 'http://localhost:9999/blazegraph' } };
    ensureDkgNodeConfig({ agentName: 'node-a', network: NETWORK, networkConfigName: 'testnet', apiPort: 9200, existing: { store } });
    expect(readWritten().store).toEqual(store);
  });
});

describe('readPersistedNetworkConfigName — JSON + YAML aware', () => {
  let tempHome: string;
  beforeEach(() => {
    tempHome = join(tmpdir(), `dkg-read-net-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tempHome, { recursive: true });
  });
  afterEach(() => rmSync(tempHome, { recursive: true, force: true }));

  it('returns undefined when no config exists', () => {
    expect(readPersistedNetworkConfigName(tempHome)).toBeUndefined();
  });

  it('reads networkConfig from config.json', () => {
    writeFileSync(join(tempHome, 'config.json'), JSON.stringify({ networkConfig: 'mainnet-base' }));
    expect(readPersistedNetworkConfigName(tempHome)).toBe('mainnet-base');
  });

  it('reads networkConfig from a YAML-only node (the gap the review caught)', () => {
    writeFileSync(join(tempHome, 'config.yaml'), 'name: n\nnetworkConfig: mainnet-gnosis\n');
    expect(readPersistedNetworkConfigName(tempHome)).toBe('mainnet-gnosis');
  });

  it('prefers config.json over config.yaml when both exist', () => {
    writeFileSync(join(tempHome, 'config.json'), JSON.stringify({ networkConfig: 'testnet' }));
    writeFileSync(join(tempHome, 'config.yaml'), 'networkConfig: mainnet-base\n');
    expect(readPersistedNetworkConfigName(tempHome)).toBe('testnet');
  });

  it('returns undefined for an existing config that does not set networkConfig', () => {
    writeFileSync(join(tempHome, 'config.json'), JSON.stringify({ name: 'n', nodeRole: 'edge' }));
    expect(readPersistedNetworkConfigName(tempHome)).toBeUndefined();
  });
});

describe('ensureDkgNodeConfig — config.json is written whole', () => {
  let root: string;
  let home: string;
  let path: string;
  const originalEnv = process.env.DKG_HOME;

  beforeEach(() => {
    root = join(tmpdir(), `dkg-ensure-cfg-whole-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    path = join(home, 'config.json');
    process.env.DKG_HOME = home;
  });

  afterEach(() => {
    Object.assign(disk, { full: false, rename: '', create: '', foreign: false, readOnly: false });
    if (originalEnv === undefined) delete process.env.DKG_HOME;
    else process.env.DKG_HOME = originalEnv;
    rmSync(root, { recursive: true, force: true });
  });

  const setUp = (agentName: string) => ensureDkgNodeConfig({
    agentName, network: NETWORK, networkConfigName: 'testnet', apiPort: 9200, existing: {},
  });
  const written = (file = path): Record<string, any> => JSON.parse(readFileSync(file, 'utf-8'));

  it('leaves the old config as it was when a write fails halfway, and says which file it could not save', () => {
    setUp('first');
    const before = readFileSync(path, 'utf-8');
    disk.full = true;
    let failed: Error | undefined;
    try { setUp('second'); } catch (err) { failed = err as Error; }
    expect(readFileSync(path, 'utf-8')).toBe(before);
    expect(failed?.message).toMatch(/config\.json: ENOSPC: no space left on device/);
    expect(readdirSync(home)).toEqual(['config.json']);
  });

  it('replaces the file and keeps its permissions', () => {
    writeFileSync(path, '{}\n');
    chmodSync(path, 0o640);
    const before = statSync(path);
    setUp('node-a');
    expect(statSync(path).ino).not.toBe(before.ino);
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(written().name).toBe('node-a');
  });

  it('keeps a config that is a link one, also when the file it points to is not there yet', () => {
    const elsewhere = join(root, 'kept-elsewhere');
    mkdirSync(elsewhere);
    const target = join(elsewhere, 'config.json');
    symlinkSync(join('..', 'kept-elsewhere', 'config.json'), path);
    for (const name of ['made', 'replaced']) {
      setUp(name);
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(written(target).name).toBe(name);
    }
    expect(readdirSync(elsewhere)).toEqual(['config.json']);
  });

  /** A config.json that is there, readable by its owner and group, and what the file is before a setup. */
  const made = () => {
    writeFileSync(path, '{}\n');
    chmodSync(path, 0o640);
    return statSync(path);
  };
  /** The setup went into the file itself: the same file, its permissions, the new name and nothing beside it. */
  const expectWrittenInPlace = (before: ReturnType<typeof made>, name: string) => {
    const after = statSync(path);
    expect({ ino: after.ino, mode: after.mode & 0o777 }).toEqual({ ino: before.ino, mode: before.mode & 0o777 });
    expect(written().name).toBe(name);
    expect(readdirSync(home)).toEqual(['config.json']);
  };
  /** `run` as on another system: what a refused rename means depends on it. */
  const onPlatform = (name: NodeJS.Platform, run: () => void) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: name });
    try { run(); } finally { Object.defineProperty(process, 'platform', platform); }
  };

  it.each(['EBUSY', 'EXDEV'])('writes a file that cannot be replaced (%s) in place', (code) => {
    const before = made();
    disk.rename = code;
    setUp('mounted');
    expectWrittenInPlace(before, 'mounted');
  });

  it.each(['EPERM', 'EACCES'])('writes a file another program holds on Windows (%s) in place', (code) => {
    const before = made();
    disk.rename = code;
    onPlatform('win32', () => setUp('held'));
    expectWrittenInPlace(before, 'held');
  });

  it.each([['EPERM', 'linux'], ['EACCES', 'linux'], ['ENOSPC', 'linux'], ['ENOSPC', 'win32']] as const)(
    'leaves the old config when the rename fails for another reason (%s on %s)', (code, system) => {
      made();
      disk.rename = code;
      onPlatform(system, () => expect(() => setUp('lost')).toThrow(`config.json: ${code}: rename refused`));
      expect(readFileSync(path, 'utf-8')).toBe('{}\n');
      expect(readdirSync(home)).toEqual(['config.json']);
    });

  it('writes a config whose owner a new file may not be given in place, so that it stays theirs', () => {
    const before = made();
    disk.foreign = true;
    setUp('theirs');
    expectWrittenInPlace(before, 'theirs');
  });

  it('refuses a config that may not be written, as before, and leaves it', () => {
    made();
    chmodSync(path, 0o440);
    disk.readOnly = true;
    expect(() => setUp('refused')).toThrow(/Could not save .*config\.json: EACCES/);
    expect(readFileSync(path, 'utf-8')).toBe('{}\n');
    expect(statSync(path).mode & 0o222).toBe(0);
    expect(readdirSync(home)).toEqual(['config.json']);
  });

  it('leaves a file it did not make, one that has the name its own would take', () => {
    made();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const taken = `${path}.tmp.${process.pid}.${(1_000).toString(36)}`;
    writeFileSync(taken, 'someone else wrote this');
    try {
      expect(() => setUp('collided')).toThrow('EEXIST');
    } finally {
      now.mockRestore();
    }
    expect(readFileSync(taken, 'utf-8')).toBe('someone else wrote this');
    expect(readFileSync(path, 'utf-8')).toBe('{}\n');
  });

  it.each(['EACCES', 'EPERM', 'EROFS'])(
    'writes in place a linked config beside which no file can be made (%s)', (code) => {
      const sealed = join(root, 'sealed');
      mkdirSync(sealed);
      const target = join(sealed, 'config.json');
      writeFileSync(target, '{}\n');
      symlinkSync(target, path);
      const before = statSync(target);
      disk.create = code;
      setUp('sealed');
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(statSync(target).ino).toBe(before.ino);
      expect(written(target).name).toBe('sealed');
      expect(readdirSync(sealed)).toEqual(['config.json']);
    });

  it.each(['ENOSPC', 'EIO'])('leaves the old config when making the file beside it fails (%s)', (code) => {
    made();
    disk.create = code;
    expect(() => setUp('lost')).toThrow(`config.json: ${code}: open refused`);
    expect(readFileSync(path, 'utf-8')).toBe('{}\n');
    expect(readdirSync(home)).toEqual(['config.json']);
  });
});
