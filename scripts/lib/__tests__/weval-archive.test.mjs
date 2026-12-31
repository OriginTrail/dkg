import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

test('weval unpacks only the selected binary from a local release fixture', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dkg-weval-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Exercise the patched loader in an empty cache, without modifying the
  // installed package, contacting GitHub or executing a downloaded binary.
  const component = await realpath(fileURLToPath(new URL(
    '../../../packages/semantic-runtime/node_modules/@bytecodealliance/componentize-js',
    import.meta.url,
  )));
  const entry = createRequire(join(component, 'package.json')).resolve('@bytecodealliance/weval');
  const require = createRequire(entry);
  const loader = join(root, 'loader.mjs');
  await copyFile(entry, loader);
  await symlink(resolve(dirname(entry), '../..'), join(root, 'node_modules'), 'junction');

  const windows = process.platform === 'win32';
  const name = windows ? 'weval.exe' : 'weval';
  let archive;
  if (windows) {
    archive = require('fflate').zipSync({
      'release/weval.exe': Buffer.from('fixture'),
      'release/other.txt': Buffer.from('other'),
    });
  } else {
    const cwd = join(root, 'input');
    const file = join(root, 'release.tar');
    await mkdir(cwd);
    await writeFile(join(cwd, name), 'fixture', { mode: 0o755 });
    await writeFile(join(cwd, 'other.txt'), 'other');
    await require('tar').create({ cwd, file, prefix: 'release' }, [name, 'other.txt']);
    archive = await require('@napi-rs/lzma/xz').compress(await readFile(file));
  }
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(archive));
  const { default: getWeval } = await import(pathToFileURL(loader));
  const path = await getWeval();
  assert.equal(await readFile(path, 'utf8'), 'fixture');
  assert.deepEqual(await readdir(dirname(path)), [name]);
  if (!windows) assert.ok((await stat(path)).mode & 0o100);
  assert.equal(fetch.mock.callCount(), 1);
});
