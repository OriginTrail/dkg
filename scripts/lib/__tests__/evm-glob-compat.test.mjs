import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

// Resolve the actual EVM dependency paths to exercise the pnpm overrides.
const evm = createRequire(new URL('../../../packages/evm-module/package.json', import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dkg-glob-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'contract.js'), '');
  await writeFile(join(root, 'keep.txt'), '');
  return root;
}

test('Solidity coverage passes matches to its callback and respects exclusions', async (t) => {
  const coverage = createRequire(evm.resolve('solidity-coverage'));
  const { filesFor } = coverage('sc-istanbul/lib/util/file-matcher');
  const root = await fixture(t);
  await writeFile(join(root, 'skip.js'), '');
  const files = await promisify(filesFor)({
    root, includes: ['*.js'], excludes: ['skip.js'], relative: true,
  });
  assert.deepEqual(files, ['contract.js']);
});

// delete-empty always calls rimraf with glob disabled. The optional matcher
// can be omitted from this dependency path, even for names with brackets.
test('ABI cleanup only removes empty directories and treats names literally', async (t) => {
  const exporter = createRequire(evm.resolve('hardhat-abi-exporter'));
  const deleteEmpty = exporter('delete-empty');
  const root = await fixture(t);
  const empty = join(root, 'abi[1]');
  const keep = join(root, 'abi1');
  await mkdir(keep);
  await writeFile(join(keep, 'contract.json'), '{}');
  for (const clean of [deleteEmpty, deleteEmpty.sync]) {
    await mkdir(empty);
    await clean(root);
    assert.deepEqual((await readdir(root)).sort(), ['abi1', 'contract.js', 'keep.txt']);
    assert.deepEqual(await readdir(keep), ['contract.json']);
  }
});
