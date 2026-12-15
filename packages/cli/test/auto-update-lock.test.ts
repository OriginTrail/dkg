import {
  existsSync as fileExists, mkdirSync, mkdtempSync, readdirSync, readFileSync as readFileText, rmSync, utimesSync,
  writeFileSync as writeFileText,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireUpdateLock, releaseReclaimGuard, releaseUpdateLock, takeReclaimGuard,
} from '../src/daemon/auto-update-lock.js';
import { _autoUpdateIo } from '../src/daemon/manifest.js';

// Real files in a temporary releases directory; only failures and delays go through the seam.
const origIo = { ..._autoUpdateIo };
const OTHER_PID = 424242;
const NOV_27 = new Date('2026-11-27T15:24:15Z');
let dir: string;
let lockPath: string;
let guard: string;
let logs: string[];
const log = (msg: string) => { logs.push(msg); };

beforeEach(() => {
  Object.assign(_autoUpdateIo, origIo);
  dir = mkdtempSync(join(tmpdir(), 'dkg-update-lock-'));
  lockPath = join(dir, '.update.lock');
  guard = `${lockPath}.reclaim`;
  logs = [];
  _autoUpdateIo.releasesDir = () => dir;
});

afterEach(async () => {
  vi.restoreAllMocks();
  Object.assign(_autoUpdateIo, origIo, { releasesDir: () => dir });
  await releaseUpdateLock(); // forget the token a passing test took
  Object.assign(_autoUpdateIo, origIo);
  rmSync(dir, { recursive: true, force: true });
});

function writeLock(content: string, lastWritten: Date): void {
  writeFileText(lockPath, content);
  utimesSync(lockPath, lastWritten, lastWritten);
}

/** Whole seconds, so a coarse file-system clock keeps the exact time. */
function minutesAgo(minutes: number): Date {
  return new Date(Math.floor((Date.now() - minutes * 60_000) / 1000) * 1000);
}

function holdsLock(): boolean {
  return fileExists(lockPath) && readFileText(lockPath, 'utf-8').startsWith(`${process.pid}:`);
}

function lockHolder(state: 'alive' | 'exited') {
  const realKill = process.kill.bind(process);
  return vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
    if (pid !== OTHER_PID) return realKill(pid, signal);
    if (state === 'alive') return true;
    throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
  }) as typeof process.kill);
}

function fsError(code: string, syscall: string): Error {
  return Object.assign(new Error(`${code}: ${syscall} failed`), { code });
}

/** Another updater process clears the old lock and puts its own in place. */
function otherUpdaterTakesOver(): string {
  const token = `${OTHER_PID}:${Date.now()}:bbbbbbbb`;
  rmSync(lockPath, { force: true });
  writeFileText(lockPath, token);
  return token;
}

/** A reclaim guard as another process leaves it: the directory with that process's owner entry. */
function guardOwnedBy(owner: string, madeAt: Date): void {
  mkdirSync(join(guard, owner), { recursive: true });
  utimesSync(join(guard, owner), madeAt, madeAt);
  utimesSync(guard, madeAt, madeAt);
}

describe('acquireUpdateLock: creating the lock', () => {
  it('removes the lock it created when writing the token fails, so the next attempt takes it', async () => {
    const closed: number[] = [];
    _autoUpdateIo.closeSync = ((fd: number) => { closed.push(fd); origIo.closeSync(fd); }) as any;
    _autoUpdateIo.writeFileSync = (() => { throw fsError('ENOSPC', 'write'); }) as any;

    expect(await acquireUpdateLock(log)).toBe(false);
    expect(fileExists(lockPath)).toBe(false);
    expect(closed).toHaveLength(1);
    expect(logs).toEqual(['Auto-update: could not acquire lock (ENOSPC), skipping']);

    _autoUpdateIo.writeFileSync = origIo.writeFileSync;
    expect(await acquireUpdateLock(log)).toBe(true);
    expect(holdsLock()).toBe(true);
    await releaseUpdateLock();
    expect(fileExists(lockPath)).toBe(false);
  });

  it('removes the lock it created when closing it fails, without closing it twice', async () => {
    const closed: number[] = [];
    _autoUpdateIo.closeSync = ((fd: number) => {
      closed.push(fd);
      origIo.closeSync(fd);
      throw fsError('EIO', 'close');
    }) as any;

    expect(await acquireUpdateLock(log)).toBe(false);
    expect(fileExists(lockPath)).toBe(false);
    expect(closed).toHaveLength(1);
    expect(logs).toEqual(['Auto-update: could not acquire lock (EIO), skipping']);
  });

  it('reports the write error when closing fails as well, closing once and removing the lock', async () => {
    const closed: number[] = [];
    _autoUpdateIo.writeFileSync = (() => { throw fsError('ENOSPC', 'write'); }) as any;
    _autoUpdateIo.closeSync = ((fd: number) => {
      closed.push(fd);
      origIo.closeSync(fd);
      throw fsError('EIO', 'close');
    }) as any;

    expect(await acquireUpdateLock(log)).toBe(false);
    expect(fileExists(lockPath)).toBe(false);
    expect(closed).toHaveLength(1);
    expect(logs).toEqual(['Auto-update: could not acquire lock (ENOSPC), skipping']);
  });
});

describe('acquireUpdateLock: a lock in the way', () => {
  it.each([
    ['an empty', 'empty', ''],
    ['a malformed', 'malformed', 'not-a-lock-token'],
  ])('clears %s lock last written over 15 minutes ago, logs it once and takes the lock', async (_label, kind, content) => {
    writeLock(content, NOV_27);

    expect(await acquireUpdateLock(log)).toBe(true);
    expect(holdsLock()).toBe(true);
    expect(readdirSync(dir)).toEqual(['.update.lock']);
    expect(logs).toEqual([
      `Auto-update: removed a stale ${kind} update lock (last written 2026-11-27T15:24:15.000Z), retrying`,
    ]);
  });

  it('keeps failing closed on an empty lock written in the last 15 minutes, which may be mid-write', async () => {
    writeLock('', minutesAgo(14));

    expect(await acquireUpdateLock(log)).toBe(false);
    expect(readFileText(lockPath, 'utf-8')).toBe('');
    expect(logs).toEqual(['Auto-update: could not acquire lock (EEXIST), skipping']);
  });

  it('still takes over a lock whose token is older than 15 minutes, even from a live holder', async () => {
    const kill = lockHolder('alive');
    writeLock(`${OTHER_PID}:${Date.now() - 16 * 60_000}:abcd1234`, new Date());

    expect(await acquireUpdateLock(log)).toBe(true);
    expect(holdsLock()).toBe(true);
    expect(kill).not.toHaveBeenCalledWith(OTHER_PID, 0);
    expect(logs).toEqual([]);
  });

  it('still takes over a fresh lock whose holder has exited', async () => {
    const kill = lockHolder('exited');
    writeLock(`${OTHER_PID}:${Date.now()}:abcd1234`, new Date());

    expect(await acquireUpdateLock(log)).toBe(true);
    expect(kill).toHaveBeenCalledWith(OTHER_PID, 0);
    expect(holdsLock()).toBe(true);
    expect(logs).toEqual([]);
  });

  it('still skips while a live holder has a fresh lock', async () => {
    lockHolder('alive');
    const token = `${OTHER_PID}:${Date.now()}:abcd1234`;
    writeLock(token, new Date());

    expect(await acquireUpdateLock(log)).toBe(false);
    expect(readFileText(lockPath, 'utf-8')).toBe(token);
    expect(logs).toEqual(['Auto-update: another update process holds the lock, skipping']);
  });

  it('takes the lock when its holder releases it during the check', async () => {
    lockHolder('alive');
    writeLock(`${OTHER_PID}:${Date.now()}:abcd1234`, new Date());
    _autoUpdateIo.stat = (async (path: string) => {
      rmSync(lockPath, { force: true });
      return origIo.stat(path);
    }) as any;

    expect(await acquireUpdateLock(log)).toBe(true);
    expect(holdsLock()).toBe(true);
    expect(logs).toEqual([]);
  });

  it('fails closed without retrying when a stale lock cannot be removed, and releases the guard', async () => {
    let unlinks = 0;
    _autoUpdateIo.unlinkSync = (() => { unlinks += 1; throw fsError('EACCES', 'unlink'); }) as any;
    writeLock('', NOV_27);

    expect(await acquireUpdateLock(log)).toBe(false);
    expect(unlinks).toBe(1);
    expect(readdirSync(dir)).toEqual(['.update.lock']);
    expect(logs).toEqual(['Auto-update: could not remove a stale update lock (EACCES), skipping']);
  });

  it('gives up after a few rounds when the lock keeps changing', async () => {
    writeLock('', NOV_27);
    _autoUpdateIo.statSync = (() => ({ ino: -1, size: -1, mtimeMs: -1 })) as any;

    expect(await acquireUpdateLock(log)).toBe(false);
    expect(readFileText(lockPath, 'utf-8')).toBe('');
    expect(readdirSync(dir)).toEqual(['.update.lock']);
    expect(logs).toEqual(['Auto-update: the update lock kept changing, skipping']);
  });
});

describe('acquireUpdateLock: another updater replacing a stale lock', () => {
  it('keeps the lock another updater takes while this one waits on a delayed stat of the old lock', async () => {
    lockHolder('alive');
    writeLock('', NOV_27);
    let otherToken = '';
    _autoUpdateIo.stat = (async (path: string) => {
      const oldLock = await origIo.stat(path);
      if (!otherToken) {
        otherToken = otherUpdaterTakesOver();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return oldLock;
    }) as any;

    expect(await acquireUpdateLock(log)).toBe(false);
    expect(readFileText(lockPath, 'utf-8')).toBe(otherToken);
    expect(logs).toEqual(['Auto-update: another update process holds the lock, skipping']);
  });

  it('keeps the lock another updater takes after this one read the old lock', async () => {
    lockHolder('alive');
    writeLock('', NOV_27);
    let otherToken = '';
    _autoUpdateIo.readFileSync = ((...args: any[]) => {
      const content = origIo.readFileSync(...args);
      if (!otherToken) otherToken = otherUpdaterTakesOver();
      return content;
    }) as any;
    const unlink = vi.spyOn(_autoUpdateIo, 'unlinkSync');

    expect(await acquireUpdateLock(log)).toBe(false);
    expect(unlink).not.toHaveBeenCalled();
    expect(readFileText(lockPath, 'utf-8')).toBe(otherToken);
    expect(logs).toEqual(['Auto-update: another update process holds the lock, skipping']);
  });
});

describe('reclaim guard', () => {
  it('leaves a stale lock alone while another process holds the guard', async () => {
    writeLock('', NOV_27);
    guardOwnedBy('other-owner', new Date());

    expect(await acquireUpdateLock(log)).toBe(false);
    expect(readFileText(lockPath, 'utf-8')).toBe('');
    expect(readdirSync(guard)).toEqual(['other-owner']);
    expect(readdirSync(dir).sort()).toEqual(['.update.lock', '.update.lock.reclaim']);
    expect(logs).toEqual(['Auto-update: another update process is clearing a stale update lock, skipping']);
  });

  it('removes a guard left by a process that died while removing a stale lock', async () => {
    writeLock('', NOV_27);
    const madeAt = minutesAgo(2);
    guardOwnedBy('dead-owner', madeAt);

    expect(await acquireUpdateLock(log)).toBe(true);
    expect(holdsLock()).toBe(true);
    expect(readdirSync(dir)).toEqual(['.update.lock']);
    expect(logs).toEqual([
      `Auto-update: removed a leftover update lock guard (made ${madeAt.toISOString()})`,
      'Auto-update: removed a stale empty update lock (last written 2026-11-27T15:24:15.000Z), retrying',
    ]);
  });

  it('takes a guard left without an owner entry', async () => {
    writeLock('', NOV_27);
    mkdirSync(guard);

    expect(await acquireUpdateLock(log)).toBe(true);
    expect(holdsLock()).toBe(true);
    expect(readdirSync(dir)).toEqual(['.update.lock']);
    expect(logs).toEqual([
      'Auto-update: removed a stale empty update lock (last written 2026-11-27T15:24:15.000Z), retrying',
    ]);
  });

  it('lets only one of two processes clearing the same leftover guard take it', async () => {
    guardOwnedBy('dead-owner', minutesAgo(2));
    // Both see the leftover guard as old; the second acts on that view only
    // after the first has cleared it and taken the guard (or after 2 s).
    let firstTook!: () => void;
    const tookGuard = new Promise<void>((resolve) => {
      firstTook = resolve;
      setTimeout(resolve, 2_000);
    });
    let ageChecks = 0;
    _autoUpdateIo.stat = (async (path: string) => {
      const seen = await origIo.stat(path);
      if (path.startsWith(guard) && ageChecks++ > 0) await tookGuard;
      return seen;
    }) as any;

    const contenders = [takeReclaimGuard(guard, log), takeReclaimGuard(guard, log)];
    for (const contender of contenders) void contender.then((owner) => { if (owner) firstTook(); });
    const owners = (await Promise.all(contenders)).filter((owner): owner is string => Boolean(owner));

    expect(owners).toHaveLength(1);
    expect(readdirSync(guard)).toEqual(owners);
    expect([...logs].sort()).toEqual([
      'Auto-update: another update process is clearing a stale update lock, skipping',
      expect.stringMatching(/^Auto-update: removed a leftover update lock guard \(made /),
    ]);
    await releaseReclaimGuard(guard, owners[0]!);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('releases only its own guard', async () => {
    const owner = await takeReclaimGuard(guard, log);
    expect(owner).toBeTruthy();
    // Its entry was cleared as abandoned, and another process took the guard.
    rmSync(guard, { recursive: true });
    guardOwnedBy('other-owner', new Date());

    await releaseReclaimGuard(guard, owner!);
    expect(readdirSync(guard)).toEqual(['other-owner']);
  });

  it('fails closed, leaving nothing behind, when the guard cannot be made, and recovers on the next attempt', async () => {
    writeLock('', NOV_27);
    _autoUpdateIo.mkdir = (async (path: string, ...rest: any[]) => {
      if (path.startsWith(guard)) throw fsError('ENOSPC', 'mkdir');
      return origIo.mkdir(path, ...rest);
    }) as any;

    expect(await acquireUpdateLock(log)).toBe(false);
    expect(readdirSync(dir)).toEqual(['.update.lock']);
    expect(logs).toEqual(['Auto-update: could not remove a stale update lock (ENOSPC), skipping']);

    _autoUpdateIo.mkdir = origIo.mkdir;
    expect(await acquireUpdateLock(log)).toBe(true);
    expect(holdsLock()).toBe(true);
  });
});
