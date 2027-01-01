// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, mkdir, writeFile, readdir, rm, symlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { sweepOldBundles } from '../src/rfc64/bundle-retention.js';

it('protects references from every head and recent files, and deletes nothing on an incomplete walk', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bundle-retention-'));
  const dir = join(root, 'bundles', '01');
  const file = (i: number) => '01' + String(i).padStart(62, '0') + '.bundle';
  const digest = (i: number) => '0x' + file(i).slice(0, 64);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    for (let i = 1; i <= 4; i++) {
      const path = join(dir, file(i));
      await writeFile(path, 'bundle', { mode: 0o600 });
      if (i !== 4) await utimes(path, 1, 1);
    }
    await symlink(join(dir, file(1)), join(dir, file(5)));
    await expect(sweepOldBundles(root, async function* () {
      yield digest(1); throw new Error('missing bucket');
    })).rejects.toThrow('missing bucket');
    expect(await readdir(dir)).toHaveLength(5);
    const count = await sweepOldBundles(root, async function* () {
      yield digest(2); yield digest(1); yield digest(2);
    });
    expect(count).toBe(1);
    expect((await readdir(dir)).sort()).toEqual([1, 2, 4, 5].map(file));
  } finally { await rm(root, { recursive: true, force: true }); }
});
