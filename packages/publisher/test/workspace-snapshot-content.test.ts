import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { FileWorkspacePublicSnapshotStore, workspacePublicQuadsDigest } from '../src/workspace-snapshot-store.js';
import { readSnapshotFileIdentity, readSnapshotSource } from '../src/workspace-snapshot-source.js';

// Model one filesystem tick. Only timestamps are pinned. Descriptor identity,
// size, path selection and all reads and in-place writes use the real filesystem.
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  function pin<T extends object>(info: T): T {
    if ('ctimeNs' in info) Object.assign(info, { mtimeNs: 1n, ctimeNs: 1n });
    return info;
  }
  return {
    ...fs,
    stat: async (...args: Parameters<typeof fs.stat>) => pin(await fs.stat(...args)),
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args);
      const original = file.stat.bind(file);
      file.stat = (async (...params: Parameters<typeof original>) => pin(await original(...params))) as typeof original;
      return file;
    },
  };
});
vi.mock('../src/workspace-snapshot-source.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/workspace-snapshot-source.js')>();
  return { ...actual, readSnapshotSource: vi.fn(actual.readSnapshotSource) };
});

const directories: string[] = [];
afterEach(async () => {
  vi.mocked(readSnapshotSource).mockReset();
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function fixture(format: 'nq' | 'json', padding = 0) {
  const directory = await mkdtemp(join(tmpdir(), 'snapshot-tick-'));
  directories.push(directory);
  const store = new FileWorkspacePublicSnapshotStore(directory, undefined, { gc: { enabled: false } });
  const row = { subject: 'urn:subject', predicate: 'urn:predicate', object: `"${'x'.repeat(padding)}value"`, graph: '' };
  const quads = [row];
  const digest = workspacePublicQuadsDigest(quads);
  const hash = digest.slice(7);
  const path = join(directory, hash.slice(0, 2), hash.slice(2, 4), hash);
  await store.putSnapshot({ digest, quads });
  if (format === 'json') {
    await rm(path + '.nq');
    await writeFile(path + '.json', JSON.stringify([[row.subject, row.predicate, row.object]]));
  }
  const file = path + '.' + format;
  const original = await readFile(file, 'utf8');
  const changed = original.replace('value', 'other');
  expect(changed).not.toBe(original);
  const before = await readSnapshotFileIdentity(file);
  async function edit(content = changed) {
    await writeFile(file, content);
    expect(await readSnapshotFileIdentity(file)).toEqual(before);
  }
  return { edit, original, validate: () => store.validateSnapshot(digest, digest, 1) };
}

it.each(['nq', 'json'] as const)('checks warm %s evidence against the bytes, including the final partial chunk', async format => {
  const f = await fixture(format, 150_000);
  expect(await f.validate()).toBe(true);
  await f.edit();
  expect(await f.validate()).toBe(false);
  await f.edit(f.original);
  expect(await f.validate()).toBe(true);
});

it('revalidates a repaired file even when its cached observed digest was wrong', async () => {
  const f = await fixture('nq');
  await f.edit();
  expect(await f.validate()).toBe(false);
  await f.edit(f.original);
  expect(await f.validate()).toBe(true);
});

it('rejects a same-tick edit between the full read and publication of validation evidence', async () => {
  const f = await fixture('nq');
  const read = vi.mocked(readSnapshotSource).getMockImplementation()!;
  vi.mocked(readSnapshotSource).mockImplementationOnce(async source => {
    const raw = await read(source);
    await f.edit();
    return raw;
  });
  expect(await f.validate()).toBe(false);
  await f.edit(f.original);
  expect(await f.validate()).toBe(true);
});
