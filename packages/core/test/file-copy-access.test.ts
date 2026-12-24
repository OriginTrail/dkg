import * as fs from 'node:fs';
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renameWithoutWideningSync, writeCopyLikeSync } from '../src/file-copy-access.js';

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

    it('creates the copy for its owner alone, before the group is set and any content is in it', () => {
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
      expect(seen).toEqual([[posix ? 0o600 : expect.any(Number), 0]]);
    });

    it.each([
      ['0640', 0o640, 0o600], ['0660', 0o660, 0o600], ['0644', 0o644, 0o644], ['0664', 0o664, 0o644],
    ])('gives another group than the one of a %s original only what everyone gets', (_octal, mode, expected) => {
      vi.spyOn(fs, 'fchownSync').mockImplementation(refuse);
      writeCopyLikeSync(at('copy'), 'content', file('config', 'original', mode));
      expectMode(at('copy'), expected);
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

    it('takes the permissions all originals give, follows links and skips a missing original', () => {
      symlinkSync(file('config', 'original', 0o640), at('link'));
      writeCopyLikeSync(at('copy'), 'content', at('missing'), at('link'), file('backup', 'older', 0o644));
      expectMode(at('copy'), 0o640);
      writeCopyLikeSync(at('copy'), 'content', at('missing'));
      expectMode(at('copy'), 0o600);
    });
  });
});

describe('renameWithoutWideningSync', () => {
  it('moves the file over the one at the path', () => {
    renameWithoutWideningSync(file('backup', 'backup', 0o644), file('config', 'live', 0o644));
    expect(readFileSync(at('config'), 'utf8')).toBe('backup');
    expect(fs.existsSync(at('backup'))).toBe(false);
  });

  it.each([
    ['narrows a wider file', 0o644, 0o600, 0o600],
    ['keeps a narrower file narrow', 0o600, 0o644, 0o600],
    ['keeps the mode when nothing is replaced', 0o640, undefined, 0o640],
  ])('%s', (_case, from, to, expected) => {
    file('backup', 'backup', from);
    if (to !== undefined) file('config', 'live', to);
    const rename = fs.renameSync;
    let modeAtRename: number | undefined;
    vi.spyOn(fs, 'renameSync').mockImplementation((...args) => { modeAtRename = modeOf(at('backup')); rename(...args); });
    renameWithoutWideningSync(at('backup'), at('config'));
    expect(readFileSync(at('config'), 'utf8')).toBe('backup');
    if (posix) expect(modeAtRename).toBe(expected);
    expectMode(at('config'), expected);
  });
});
