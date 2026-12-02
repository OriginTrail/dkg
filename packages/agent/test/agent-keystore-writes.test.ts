/**
 * Keystore writes take one lock per keystore file: writes to one file run one
 * at a time, so no entry is lost to an overlapping read-modify-write; writes
 * to another file do not wait for them; and a failed write does not hold up
 * the next one. The file system is replaced so that a read can be held open.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readAgentKeystore, writeKeystoreEntry, generateCustodialAgent } from '../src/agent-keystore.js';

const disk = vi.hoisted(() => ({
  files: new Map<string, string>(),
  heldReads: new Map<string, Promise<void>>(),
  failingWrites: new Set<string>(),
  reads: [] as string[],
  unreadable: new Set<string>(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: async (path: string) => {
      disk.reads.push(path);
      if (disk.unreadable.has(path)) throw Object.assign(new Error('read denied'), { code: 'EACCES' });
      await disk.heldReads.get(path);
      const data = disk.files.get(path);
      if (data === undefined) throw Object.assign(new Error(`no such file: ${path}`), { code: 'ENOENT' });
      return data;
    },
    writeFile: async (path: string, data: string) => {
      if (disk.failingWrites.delete(path)) throw new Error('write failed');
      disk.files.set(path, data);
    },
    mkdir: async () => undefined,
    chmod: async () => undefined,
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

const entriesOf = (path: string) => JSON.parse(disk.files.get(path) ?? '{}') as Record<string, { authToken: string }>;
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(() => {
  disk.files.clear();
  disk.heldReads.clear();
  disk.failingWrites.clear();
  disk.reads.length = 0;
  disk.unreadable.clear();
});

describe('keystore writes', () => {
  it('writes one file one entry at a time, without waiting on other files', async () => {
    const release = holdReads('/keystores/a.json');
    const first = writeKeystoreEntry('/keystores/a.json', '0xA1', { authToken: 'a1' });
    const second = writeKeystoreEntry('/keystores/a.json', '0xA2', { authToken: 'a2' });

    // Another file is written while the first one is held.
    await writeKeystoreEntry('/keystores/b.json', '0xB1', { authToken: 'b1' });
    expect(entriesOf('/keystores/b.json')).toEqual({ '0xb1': { authToken: 'b1' } });

    // The second write to the held file has not even read it yet.
    await settle();
    expect(disk.reads.filter((path) => path === '/keystores/a.json')).toHaveLength(1);

    release();
    await Promise.all([first, second]);
    expect(entriesOf('/keystores/a.json')).toEqual({
      '0xa1': { authToken: 'a1' },
      '0xa2': { authToken: 'a2' },
    });
  });

  it.each(['{broken', '[]', 'null', '{"0xa1":null}', '{"0xa1":{"authToken":42}}',
    '{"0xa1":{"workspaceEncryptionKeys":{}}}', '{"0xa1":{"workspaceEncryptionKeys":[null]}}', '{"0xA1":{},"0xa1":{}}'])(
    'refuses malformed existing bytes without replacing them (%s)', async before => {
      const path = '/keystores/a.json';
      disk.files.set(path, before);
      await expect(readAgentKeystore(path)).rejects.toThrow(/keystore/i);
      await expect(writeKeystoreEntry(path, '0xA2', { authToken: 'new' })).rejects.toThrow(/keystore/i);
      expect(disk.files.get(path)).toBe(before);
      // A refusal releases the file lock; a repaired file can be updated.
      disk.files.set(path, '{"0xa1":{"authToken":"retained"}}');
      await writeKeystoreEntry(path, '0xA2', { authToken: 'new' });
      expect(entriesOf(path)).toEqual({ '0xa1': { authToken: 'retained' }, '0xa2': { authToken: 'new' } });
    },
  );

  it('distinguishes a missing file from an unreadable preserved file', async () => {
    const path = '/keystores/a.json';
    expect(await readAgentKeystore(path)).toEqual({});
    const before = '{"0xa1":{"authToken":"retained"}}';
    disk.files.set(path, before);
    disk.unreadable.add(path);
    await expect(readAgentKeystore(path)).rejects.toThrow(/keystore/i);
    await expect(writeKeystoreEntry(path, '0xA2', { authToken: 'new' })).rejects.toThrow(/keystore/i);
    expect(disk.files.get(path)).toBe(before);
  });

  it('normalizes address spelling once before a read-modify-write', async () => {
    const path = '/keystores/a.json';
    disk.files.set(path, '{"0xA1":{"authToken":"old"},"0xB1":{"authToken":"other"}}');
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
      const path = '/keystores/enrollment.json';
      disk.files.set(path, JSON.stringify({ '0xa1': entry }));
      await expect(readAgentKeystore(path)).resolves.toHaveProperty('0xa1');
      delete enrollment[field];
      const invalid = JSON.stringify({ '0xa1': entry });
      disk.files.set(path, invalid);
      await expect(readAgentKeystore(path)).rejects.toMatchObject({ reason: 'shape' });
      await expect(writeKeystoreEntry(path, '0xa2', {})).rejects.toMatchObject({ reason: 'shape' });
      expect(disk.files.get(path)).toBe(invalid);
    },
  );

  it('lets the next write to a file run after one fails', async () => {
    disk.failingWrites.add('/keystores/a.json');
    const failed = writeKeystoreEntry('/keystores/a.json', '0xA1', { authToken: 'a1' });
    const next = writeKeystoreEntry('/keystores/a.json', '0xA2', { authToken: 'a2' });
    await expect(failed).rejects.toThrow('write failed');
    await next;
    expect(entriesOf('/keystores/a.json')).toEqual({ '0xa2': { authToken: 'a2' } });
  });
});
