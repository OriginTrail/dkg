/**
 * Keystore writes take one lock per keystore file: writes to one file run one
 * at a time, so no entry is lost to an overlapping read-modify-write; writes
 * to another file do not wait for them; and a failed write does not hold up
 * the next one. Each write replaces the file atomically (a synced owner-only
 * temp file renamed over it, then the directory synced), so a write that fails
 * or is cut short leaves the previous keystore whole and loadable. The files
 * live in a real directory; the file system is wrapped so that a read can be
 * held open or refused, a rename can fail, and syncs and renames are recorded.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAgentKeystore, writeKeystoreEntry, generateCustodialAgent } from '../src/agent-keystore.js';

const disk = vi.hoisted(() => ({
  heldReads: new Map<string, Promise<void>>(),
  failingSyncs: new Set<string>(),
  failingRenames: new Set<string>(),
  reads: [] as string[],
  unreadable: new Set<string>(),
  events: [] as string[],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: async (path: string, encoding: BufferEncoding) => {
      disk.reads.push(path);
      if (disk.unreadable.has(path)) throw Object.assign(new Error('read denied'), { code: 'EACCES' });
      await disk.heldReads.get(path);
      return actual.readFile(path, encoding);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (disk.failingSyncs.delete(String(args[0]))) throw Object.assign(new Error('sync failed'), { code: 'EIO' });
        await sync();
        disk.events.push(`sync ${String(args[0])}`);
      };
      return handle;
    },
    rename: async (from: string, to: string) => {
      if (disk.failingRenames.delete(to)) throw new Error('write failed');
      await actual.rename(from, to);
      disk.events.push(`rename ${to}`);
    },
  };
});

/** Hold every read of `path` until the returned function is called. */
function holdReads(path: string): () => void {
  let release!: () => void;
  disk.heldReads.set(path, new Promise<void>((resolve) => { release = resolve; }));
  return () => {
    disk.heldReads.delete(path);
    release();
  };
}

let dir: string;
const entriesOf = (path: string) =>
  JSON.parse(existsSync(path) ? readFileSync(path, 'utf8') : '{}') as Record<string, { authToken: string }>;
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const leftovers = () => readdirSync(dir).filter((name) => name.endsWith('.tmp'));
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The sync of the temp file that a write to `path` creates beside it. */
const tempSynced = (path: string) => expect.stringMatching(new RegExp(`^sync ${escaped(path)}\\.[0-9a-f]{24}\\.tmp$`));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dkg-keystore-writes-'));
  disk.heldReads.clear();
  disk.failingRenames.clear();
  disk.failingSyncs.clear();
  disk.reads.length = 0;
  disk.unreadable.clear();
  disk.events.length = 0;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const syncsDirectory = process.platform !== 'win32';

describe('keystore writes', () => {
  it('writes one file one entry at a time, without waiting on other files', async () => {
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    const release = holdReads(a);
    const first = writeKeystoreEntry(a, '0xA1', { authToken: 'a1' });
    const second = writeKeystoreEntry(a, '0xA2', { authToken: 'a2' });

    // Another file is written while the first one is held.
    await writeKeystoreEntry(b, '0xB1', { authToken: 'b1' });
    expect(entriesOf(b)).toEqual({ '0xb1': { authToken: 'b1' } });

    // The second write to the held file has not even read it yet.
    await settle();
    expect(disk.reads.filter((path) => path === a)).toHaveLength(1);

    release();
    await Promise.all([first, second]);
    expect(entriesOf(a)).toEqual({
      '0xa1': { authToken: 'a1' },
      '0xa2': { authToken: 'a2' },
    });
  });

  it.each(['{broken', '[]', 'null', '{"0xa1":null}', '{"0xa1":{"authToken":42}}',
    '{"0xa1":{"workspaceEncryptionKeys":{}}}', '{"0xa1":{"workspaceEncryptionKeys":[null]}}', '{"0xA1":{},"0xa1":{}}'])(
    'refuses malformed existing bytes without replacing them (%s)', async before => {
      const path = join(dir, 'a.json');
      writeFileSync(path, before);
      await expect(readAgentKeystore(path)).rejects.toThrow(/keystore/i);
      await expect(writeKeystoreEntry(path, '0xA2', { authToken: 'new' })).rejects.toThrow(/keystore/i);
      expect(readFileSync(path, 'utf8')).toBe(before);
      // A refusal releases the file lock; a repaired file can be updated.
      writeFileSync(path, '{"0xa1":{"authToken":"retained"}}');
      await writeKeystoreEntry(path, '0xA2', { authToken: 'new' });
      expect(entriesOf(path)).toEqual({ '0xa1': { authToken: 'retained' }, '0xa2': { authToken: 'new' } });
    },
  );

  it('distinguishes a missing file from an unreadable preserved file', async () => {
    const path = join(dir, 'a.json');
    expect(await readAgentKeystore(path)).toEqual({});
    const before = '{"0xa1":{"authToken":"retained"}}';
    writeFileSync(path, before);
    disk.unreadable.add(path);
    await expect(readAgentKeystore(path)).rejects.toThrow(/keystore/i);
    await expect(writeKeystoreEntry(path, '0xA2', { authToken: 'new' })).rejects.toThrow(/keystore/i);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('normalizes address spelling once before a read-modify-write', async () => {
    const path = join(dir, 'a.json');
    writeFileSync(path, '{"0xA1":{"authToken":"old"},"0xB1":{"authToken":"other"}}');
    expect(await readAgentKeystore(path)).toEqual({ '0xa1': { authToken: 'old' }, '0xb1': { authToken: 'other' } });
    await writeKeystoreEntry(path, '0xa1', { authToken: 'updated' });
    expect(entriesOf(path)).toEqual({ '0xa1': { authToken: 'updated' }, '0xb1': { authToken: 'other' } });
  });

  it.each(['version', 'enrollmentId', 'agentAddress', 'targetPeerId', 'encryptionKeyAlgorithm', 'encryptionKeyId', 'publicEncryptionKey', 'expiresAt'])(
    'rejects a custody enrollment without %s at the parser boundary', async field => {
      const key = generateCustodialAgent('fixture').workspaceEncryptionKeys[0];
      const enrollment: Record<string, unknown> = {
        version: 1, enrollmentId: 'id', agentAddress: 'address', targetPeerId: 'peer',
        encryptionKeyAlgorithm: 'X25519', encryptionKeyId: key.encryptionKeyId,
        publicEncryptionKey: key.publicEncryptionKey, expiresAt: Date.now(),
      };
      const entry = { workspaceEncryptionKeys: [{ ...key, custodyAuthorization: { enrollment, custodyProof: 'proof' } }] };
      const path = join(dir, 'enrollment.json');
      writeFileSync(path, JSON.stringify({ '0xa1': entry }));
      await expect(readAgentKeystore(path)).resolves.toHaveProperty('0xa1');
      delete enrollment[field];
      const invalid = JSON.stringify({ '0xa1': entry });
      writeFileSync(path, invalid);
      await expect(readAgentKeystore(path)).rejects.toMatchObject({ reason: 'shape' });
      await expect(writeKeystoreEntry(path, '0xa2', {})).rejects.toMatchObject({ reason: 'shape' });
      expect(readFileSync(path, 'utf8')).toBe(invalid);
    },
  );

  it('lets the next write to a file run after one fails', async () => {
    const a = join(dir, 'a.json');
    disk.failingRenames.add(a);
    const failed = writeKeystoreEntry(a, '0xA1', { authToken: 'a1' });
    const next = writeKeystoreEntry(a, '0xA2', { authToken: 'a2' });
    await expect(failed).rejects.toThrow('write failed');
    await next;
    expect(entriesOf(a)).toEqual({ '0xa2': { authToken: 'a2' } });
    expect(leftovers()).toEqual([]);
  });
});

describe('keystore replacement', () => {
  it('keeps the previous keystore whole and loadable when a write fails between the temp write and the rename', async () => {
    const path = join(dir, 'agent-keystore.json');
    await writeKeystoreEntry(path, '0xA1', { authToken: 'kept' });
    const before = readFileSync(path, 'utf8');
    disk.events.length = 0;
    disk.failingRenames.add(path);

    await expect(writeKeystoreEntry(path, '0xA2', { authToken: 'unsaved' })).rejects.toThrow('write failed');
    // The new bytes had reached a synced temp file when the replace failed.
    expect(disk.events).toEqual([tempSynced(path)]);
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(await readAgentKeystore(path)).toEqual({ '0xa1': { authToken: 'kept' } });
    expect(leftovers()).toEqual([]);

    await writeKeystoreEntry(path, '0xA2', { authToken: 'saved' });
    expect(entriesOf(path)).toEqual({ '0xa1': { authToken: 'kept' }, '0xa2': { authToken: 'saved' } });
  });

  it('reads and writes past a temp file left by an interrupted write', async () => {
    const path = join(dir, 'agent-keystore.json');
    await writeKeystoreEntry(path, '0xA1', { authToken: 'kept' });
    // A crash after the temp file was created and before the rename leaves it behind, here torn.
    writeFileSync(`${path}.${'ab'.repeat(12)}.tmp`, '{"0xa1":{"authToken":"newer', { mode: 0o600 });

    expect(await readAgentKeystore(path)).toEqual({ '0xa1': { authToken: 'kept' } });
    await writeKeystoreEntry(path, '0xA2', { authToken: 'next' });
    expect(entriesOf(path)).toEqual({ '0xa1': { authToken: 'kept' }, '0xa2': { authToken: 'next' } });
  });

  it('keeps the replacement visible to subsequent writes even when directory sync fails where supported', async () => {
    const path = join(dir, 'agent-keystore.json');
    if (syncsDirectory) disk.failingSyncs.add(dir);
    const write = writeKeystoreEntry(path, '0xA1', { authToken: 'saved' });
    if (syncsDirectory) {
      await expect(write).rejects.toMatchObject({ name: 'PrivateFileReplacedError', cause: { code: 'EIO' } });
    } else {
      await expect(write).resolves.toBeUndefined();
    }
    expect(disk.events).toEqual([tempSynced(path), `rename ${path}`]);
    expect(entriesOf(path)['0xa1'].authToken).toBe('saved');
    await writeKeystoreEntry(path, '0xA2', { authToken: 'next' });
    expect(entriesOf(path)).toEqual({ '0xa1': { authToken: 'saved' }, '0xa2': { authToken: 'next' } });
    expect(leftovers()).toEqual([]);
  });

  it('syncs the temp file before replacement and the directory afterwards where supported', async () => {
    const path = join(dir, 'agent-keystore.json');
    writeFileSync(path, '{"0xa1":{"authToken":"kept"}}');
    if (process.platform !== 'win32') chmodSync(path, 0o644);

    await writeKeystoreEntry(path, '0xA2', { authToken: 'new' });
    expect(disk.events).toEqual([tempSynced(path), `rename ${path}`, ...(syncsDirectory ? [`sync ${dir}`] : [])]);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(entriesOf(path)).toEqual({ '0xa1': { authToken: 'kept' }, '0xa2': { authToken: 'new' } });
    expect(leftovers()).toEqual([]);
  });
});

describe('keystore load refusals', () => {
  const address = `0x${'ab'.repeat(20)}`;
  it.each([
    ['an unreadable file', undefined, 'read', 'the file cannot be read (EACCES)',
      'Make it a regular file that the user running the node can read, then start the node again.'],
    ['bytes that are not JSON', '{"0xa1":{"authToken":"dkg_at_secret"', 'syntax', 'the file is not valid JSON',
      'Repair it in place, keeping every entry, then start the node again.'],
    ['JSON that is not one object', '["dkg_at_secret"]', 'shape', 'the file is not one JSON object keyed by agent address',
      'Repair it in place, keeping every entry'],
    ['an entry in the wrong format', JSON.stringify({ [address]: { authToken: 'dkg_at_secret', privateKey: 7 } }), 'shape',
      `the entry for ${address} is not in the expected format`, 'Repair it in place, keeping every entry'],
    ['an address listed twice', JSON.stringify({ [address]: { authToken: 'dkg_at_secret' }, [`0x${'AB'.repeat(20)}`]: {} }),
      'shape', `the entry for ${address} appears twice, under spellings that differ only in letter case`,
      'Repair it in place, keeping every entry'],
  ] as const)('names the file, the problem and the way out for %s, never its contents', async (_, bytes, reason, problem, remedy) => {
    const path = join(dir, 'agent-keystore.json');
    writeFileSync(path, bytes ?? '{"0xa1":{"authToken":"dkg_at_secret"}}');
    if (bytes === undefined) disk.unreadable.add(path);

    const refusal = await readAgentKeystore(path).then(() => undefined, (error: Error) => error);
    expect(refusal).toMatchObject({ name: 'AgentKeystoreReadError', reason });
    expect(refusal?.message).toContain(`keystore: ${reason} failure at ${path}: ${problem}. `);
    expect(refusal?.message).toContain(remedy);
    expect(refusal?.message).toContain('Do not delete it: the node would then run without the keys and tokens it holds.');
    expect(refusal?.message).not.toContain('dkg_at_secret');
  });

  it.each(['', '\n', '\u0000'.repeat(64)])('offers a copy or removal for a keystore left with no data (%j)', async bytes => {
    const path = join(dir, 'agent-keystore.json');
    writeFileSync(path, bytes);
    const advice = `keystore: syntax failure at ${path}: the file holds no data. It holds no keys or tokens. `
      + 'Put back a copy of it if you have one; otherwise remove it and start the node again';
    await expect(readAgentKeystore(path)).rejects.toMatchObject({ reason: 'syntax', message: expect.stringContaining(advice) });
    await expect(writeKeystoreEntry(path, '0xA1', { authToken: 'new' })).rejects.toMatchObject({ reason: 'syntax' });
    expect(readFileSync(path, 'utf8')).toBe(bytes);
  });
});
