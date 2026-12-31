import * as fs from 'node:fs';
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { restoreBackupSync, writeCopyLikeSync } from '../src/file-copy-access.js';

vi.mock('node:fs', async (original) => ({ ...await original<typeof fs>() }));

let dir: string;
const at = (name: string) => join(dir, name);
const modeOf = (path: string) => statSync(path).mode & 0o777;
// Modes mean nothing on Windows.
const posix = process.platform !== 'win32';
const expectMode = (path: string, mode: number) => { if (posix) expect(modeOf(path)).toBe(mode); };
const refuse = () => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); };
function file(name: string, content: string, mode: number): string {
  writeFileSync(at(name), content);
  chmodSync(at(name), mode);
  return at(name);
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'file-copy-access-')); });
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('writeCopyLikeSync', () => {
  it('writes text and bytes, replaces an existing copy and leaves the original alone', () => {
    const original = file('config', 'original', 0o644);
    writeCopyLikeSync(at('copy'), 'first', original);
    expect(readFileSync(at('copy'), 'utf8')).toBe('first');
    writeCopyLikeSync(at('copy'), Buffer.from([1, 2]), original);
    expect([...readFileSync(at('copy'))]).toEqual([1, 2]);
    expect(readFileSync(original, 'utf8')).toBe('original');
  });

  it('still writes the copy where neither the group nor the mode can be set', () => {
    vi.spyOn(fs, 'fchownSync').mockImplementation(refuse);
    vi.spyOn(fs, 'fchmodSync').mockImplementation(refuse);
    writeCopyLikeSync(at('copy'), 'content', file('config', 'original', 0o644));
    expect(readFileSync(at('copy'), 'utf8')).toBe('content');
  });

  it('leaves no half-written copy behind', () => {
    const original = file('config', 'original', 0o600);
    const write = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((copy) => { write(copy, 'con'); refuse(); });
    expect(() => writeCopyLikeSync(at('copy'), 'content', original)).toThrow('not permitted');
    expect(fs.existsSync(at('copy'))).toBe(false);
  });

  describe('permissions', () => {
    it.each([
      ['0600', 0o600, 0o022], ['0640', 0o640, 0o022], ['0644', 0o644, 0o022], ['0600', 0o600, 0], ['0644', 0o644, 0o077],
    ])('gives the copy mode %s, whatever the umask is', (_octal, mode, umask) => {
      const original = file('config', 'original', mode);
      const before = process.umask(umask);
      try {
        writeCopyLikeSync(at('copy'), 'content', original);
      } finally {
        process.umask(before);
      }
      const { uid, gid } = statSync(at('copy'));
      expectMode(at('copy'), mode);
      expect({ uid, gid }).toEqual({ uid: statSync(original).uid, gid: statSync(original).gid });
    });

    it('creates the copy for its owner alone, before group and owner are set and any content is in it', () => {
      const original = file('config', 'original', 0o640);
      const before = process.umask(0);
      const seen: unknown[] = [];
      const chown = fs.fchownSync;
      vi.spyOn(fs, 'fchownSync').mockImplementation((...args) => {
        seen.push([modeOf(at('copy')), statSync(at('copy')).size]);
        chown(...args);
      });
      try {
        writeCopyLikeSync(at('copy'), 'content', original);
      } finally {
        process.umask(before);
      }
      const ownerOnly = [posix ? 0o600 : expect.any(Number), 0];
      expect(seen).toEqual([ownerOnly, ownerOnly]);
    });

    it.each([
      ['the owner', (uid: number) => uid !== -1, 0o660], ['the owner and the group', () => true, 0o600],
    ])('when the copy cannot be given %s of the original, only users that had access get it', (_case, refused, expected) => {
      const original = file('config', 'original', 0o660);
      const chown = fs.fchownSync;
      vi.spyOn(fs, 'fchownSync').mockImplementation((copy, uid, gid) => { if (refused(uid)) refuse(); chown(copy, uid, gid); });
      writeCopyLikeSync(at('copy'), 'content', original);
      expectMode(at('copy'), expected);
      if (expected === 0o660) expect(statSync(at('copy')).gid).toBe(statSync(original).gid);
    });

    it('replaces a wider file or a link at the path instead of writing into it', () => {
      const original = file('config', 'original', 0o600);
      file('copy', 'older', 0o644);
      writeCopyLikeSync(at('copy'), 'content', original);
      expectMode(at('copy'), 0o600);

      const elsewhere = file('elsewhere', 'untouched', 0o644);
      symlinkSync(elsewhere, at('link'));
      writeCopyLikeSync(at('link'), 'content', original);
      expect(lstatSync(at('link')).isFile()).toBe(true);
      expectMode(at('link'), 0o600);
      expect(readFileSync(elsewhere, 'utf8')).toBe('untouched');
    });

    it('follows a link to the original', () => {
      symlinkSync(file('config', 'original', 0o640), at('link'));
      writeCopyLikeSync(at('copy'), 'content', at('link'));
      expectMode(at('copy'), 0o640);
    });

    it.each([
      ['0600', 0o600, 0o600], ['0640', 0o640, 0o640], ['0000', 0, 0o600], ['0666', 0o666, 0o644],
    ])('in place of a %s file, a copy of a 0644 one keeps its owner bits and gives nobody else more', (_octal, mode, expected) => {
      writeCopyLikeSync(at('copy'), 'content', file('backup', 'older', 0o644), file('rejected', 'broken', mode));
      expectMode(at('copy'), expected);
    });
  });
});

describe('restoreBackupSync', () => {
  const restore = () => restoreBackupSync(at('backup'), at('config'));
  const renames = () => vi.spyOn(fs, 'renameSync');

  it.each([['0600', 0o600], ['0660', 0o660], ['0644', 0o644]])('writes into a %s file, which stays the same file, and removes the backup', (_octal, mode) => {
    const { ino } = statSync(file('config', 'a longer live file', mode));
    file('backup', 'backup', 0o644);
    const rename = renames();
    restore();
    expect(rename).not.toHaveBeenCalled();
    expect(readFileSync(at('config'), 'utf8')).toBe('backup');
    expect(statSync(at('config')).ino).toBe(ino);
    expectMode(at('config'), mode);
    expect(fs.existsSync(at('backup'))).toBe(false);
  });

  it.each([
    ['0600', 0o600, 0o644, 0o600], ['0600', 0o600, 0o660, 0o600], ['0640', 0o640, 0o666, 0o660],
    ['0604', 0o604, 0o664, 0o604], ['0400', 0o400, 0o644, 0o600],
  ])('takes away the access of users who could not read a %s backup, before its content is in the file', (_octal, backupMode, mode, expected) => {
    const { ino } = statSync(file('config', 'live', mode));
    file('backup', 'backup', backupMode);
    const write = fs.writeFileSync;
    const seen: number[] = [];
    vi.spyOn(fs, 'writeFileSync').mockImplementation((path, ...rest) => { seen.push(modeOf(String(path))); write(path, ...rest); });
    restore();
    if (posix) expect(seen).toEqual([expected]);
    expect(readFileSync(at('config'), 'utf8')).toBe('backup');
    expect(statSync(at('config')).ino).toBe(ino);
    expectMode(at('config'), expected);
  });

  it('does not lock out the group of the file for a backup that could not be given that group', () => {
    file('config', 'live', 0o640);
    file('backup', 'backup', 0o600);
    const stat = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((path: string, options?: fs.StatSyncOptions) => {
      const found = stat(path, options);
      if (found && path === at('backup')) found.gid = Number(found.gid) + 1;
      return found;
    }) as typeof fs.statSync);
    restore();
    expect(readFileSync(at('config'), 'utf8')).toBe('backup');
    expectMode(at('config'), 0o640);
  });

  it('restores into a file whose mode only its owner can change', () => {
    file('config', 'live', 0o644);
    file('backup', 'backup', 0o600);
    vi.spyOn(fs, 'chmodSync').mockImplementation(refuse);
    restore();
    expect(readFileSync(at('config'), 'utf8')).toBe('backup');
    expect(fs.existsSync(at('backup'))).toBe(false);
  });

  it.each([
    ['the file is gone', undefined, 0o640, 0o640],
    ['a 0600 file cannot be written', 0o600, 0o644, 0o600],
    ['a file without any permission cannot be written', 0, 0o644, 0o600],
  ])('takes the backup itself when %s', (_case, mode, backupMode, expected) => {
    file('backup', 'backup', backupMode);
    if (mode !== undefined) {
      file('config', 'live', mode);
      vi.spyOn(fs, 'writeFileSync').mockImplementation(refuse);
    }
    restore();
    expect(readFileSync(at('config'), 'utf8')).toBe('backup');
    expectMode(at('config'), expected);
    expect(fs.existsSync(at('backup'))).toBe(false);
  });

  it('restores even when the backup can neither be narrowed nor removed', () => {
    file('config', 'live', 0o600);
    file('backup', 'backup', 0o644);
    vi.spyOn(fs, 'rmSync').mockImplementationOnce(refuse);
    restore();
    expect(readFileSync(at('config'), 'utf8')).toBe('backup');
    expect(fs.existsSync(at('backup'))).toBe(true);

    writeFileSync(at('config'), 'live');
    vi.spyOn(fs, 'writeFileSync').mockImplementation(refuse);
    vi.spyOn(fs, 'chmodSync').mockImplementation(refuse);
    restore();
    expect(readFileSync(at('config'), 'utf8')).toBe('backup');
  });

  it('still has the backup after a crash in the middle of the write', () => {
    file('config', 'live', 0o600);
    file('backup', 'backup', 0o600);
    const write = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((path) => { write(path, 'bac'); refuse(); });
    renames().mockImplementationOnce(refuse); // Nothing after the write ran.
    expect(restore).toThrow('not permitted');
    expect(readFileSync(at('config'), 'utf8')).toBe('bac');
    expect(readFileSync(at('backup'), 'utf8')).toBe('backup');
    restore();
    expect(readFileSync(at('config'), 'utf8')).toBe('backup');
  });

  it('leaves the file alone when the backup cannot be read', () => {
    file('config', 'live', 0o600);
    file('backup', 'backup', 0o600);
    vi.spyOn(fs, 'readFileSync').mockImplementationOnce(refuse);
    expect(restore).toThrow('not permitted');
    expect([readFileSync(at('config'), 'utf8'), readFileSync(at('backup'), 'utf8')]).toEqual(['live', 'backup']);
  });
});
