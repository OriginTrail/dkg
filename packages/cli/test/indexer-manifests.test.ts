import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { indexRepository } from '../src/indexer.js';

const imports = { '#util': './util.js' };
const token = 'contract Token {}';
// Only a scan of a contracts folder reads hidden folders.
const app = ['contracts/.shared/Token.sol', 'src/lib/util.js', 'src/main.ts'].map(file => 'packages/app/' + file);
const WARNING = /^Warning \[workspace\]: source files in folders with their own package\.json were left out: (.+)\. To index a project, give it a name and list it in pnpm-workspace\.yaml\.\n$/;

describe('folders with their own package.json', () => {
  let root: string;

  async function write(path: string, content: string | object = 'export const value = 1;') {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
  }

  async function link(path: string, target: string) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await symlink(join(root, target), join(root, path), 'junction');
  }

  /** The indexed source files of each package, and what the warning names. */
  async function index(options = {}) {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const { quads } = await indexRepository(root, { legacyRootIds: true, ...options });
      const files: Record<string, string[]> = {};
      for (const { subject, predicate, object } of quads) {
        if (!predicate.endsWith('#containedIn') || !object.startsWith('pkg:')) continue;
        (files[object.slice(4)] ??= []).push(subject.slice(5));
      }
      for (const list of Object.values(files)) list.sort();
      return { files, leftOut: stderr.mock.calls.map(([line]) => WARNING.exec(String(line))?.[1] ?? line) };
    } finally { stderr.mockRestore(); }
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dkg-index-manifests-'));
    await write('pnpm-workspace.yaml', "packages: ['packages/*', 'examples/group/*', '!packages/skip', '!**/test/**']");
    await write('packages/app/package.json', { name: 'app' });
    await write('packages/app/src/main.ts');
    await write('packages/app/src/lib/util.js');
    await write('packages/app/contracts/.shared/Token.sol', token);
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it.each([
    undefined,
    { type: 'module' },
    { type: 'module', imports },
    { imports },
    { private: true, type: 'module' },
    { private: true },
    { main: './main.js' },
    { type: 'module', dependencies: { left: '^1' }, description: 'Source' },
    { name: ' ', type: 'module' },
    {},
  ])('reads src/ and contracts/ when their own manifest is %j', async manifest => {
    if (manifest) for (const dir of ['src', 'contracts']) await write(`packages/app/${dir}/package.json`, manifest);
    expect(await index()).toEqual({ files: { app }, leftOut: [] });
  });

  it('keeps a folder whose manifest has no name in the package around it', async () => {
    await write('package.json', { name: 'root' });
    await write('tools/release/package.json', { private: true, type: 'module' });
    await write('tools/release/index.js');
    const inApp = {
      'packages/app/src/esm': { private: true, type: 'module', imports },
      'packages/app/src/esm/legacy': { type: 'commonjs', main: './index.js' },
      'packages/app/src/lambda': { private: true, dependencies: { left: '^1' } },
      'packages/app/src/open': { private: 'false' },
    };
    for (const [dir, manifest] of Object.entries(inApp)) {
      await write(dir + '/package.json', manifest);
      await write(dir + '/index.js');
    }
    expect(await index()).toEqual({
      files: { app: [...app, ...Object.keys(inApp).map(dir => dir + '/index.js')].sort(), root: ['tools/release/index.js'] },
      leftOut: [],
    });
  });

  it.each([
    { type: 'module' },
    { private: true, type: 'module' },
    { private: true, dependencies: { left: '^1' } },
    { private: true },
  ])('leaves out a folder that a selector excludes when its manifest is %j', async manifest => {
    await write('package.json', { name: 'root' });
    await write('packages/test/package.json', { name: 'test' });
    // The selectors match all three, but the src/ of a selected package is always read.
    for (const dir of ['packages/skip', 'packages/app/src/test/fixture', 'packages/test/src']) {
      await write(dir + '/package.json', manifest);
      await write(dir + '/index.js');
    }
    expect(await index()).toEqual({ files: { app, test: ['packages/test/src/index.js'] }, leftOut: [] });
  });

  it.each([
    { name: 'vendor' },
    { type: 'module', imports },
  ])('never opens the manifest of an excluded folder in a folder with the manifest %j', async manifest => {
    await write('packages/app/src/vendor/package.json', manifest);
    await write('packages/app/src/vendor/test/fixture/index.js');
    const excluded = join(root, 'packages/app/src/vendor/test/fixture/package.json');
    // One leads out of the repository, which is an error where a manifest is read, one leads nowhere.
    for (const target of [fileURLToPath(import.meta.url), join(root, 'missing.json')]) {
      await symlink(target, excluded, 'file');
      expect(await index()).toEqual({ files: { app }, leftOut: [] });
      await rm(excluded);
    }
  });

  it.each([
    ['{"name":"other"}', ''],
    ['{"name":"other","type":"module","imports":{"#util":"./util.js"}}', ''],
    ['{ "type": "module", ', ' (unreadable)'],
    ['["module"]', ' (unreadable)'],
  ])('leaves out and names a folder whose manifest is %s', async (manifest, note) => {
    await write('packages/app/src/nested/package.json', manifest);
    await write('packages/app/src/nested/lib/lost.ts');
    expect(await index()).toEqual({ files: { app }, leftOut: ['packages/app/src/nested' + note] });
    for (const dir of ['src', 'contracts']) await write(`packages/app/${dir}/package.json`, manifest);
    expect(await index()).toEqual({ files: {}, leftOut: [`packages/app/contracts${note}, packages/app/src${note}`] });
    await write('pnpm-workspace.yaml', "packages: ['packages/*', '!packages/app/**']");
    expect(await index()).toEqual({ files: {}, leftOut: [] });
  });

  it("leaves out a folder that only says private, unless it is a package's own source folder", async () => {
    await write('package.json', { name: 'root' });
    // The selectors pick packages/bare, but a package needs a name.
    for (const dir of ['src', 'tools', 'packages/bare', 'packages/app/src', 'packages/app/src/plugin/src']) {
      await write(dir + '/package.json', { private: true });
      await write(dir + '/marked.js');
    }
    expect(await index()).toEqual({
      files: { app: [...app, 'packages/app/src/marked.js'].sort(), root: ['src/marked.js'] },
      leftOut: ['packages/app/src/plugin/src, packages/bare, tools'],
    });
  });

  it.each(['alpha', 'zeta'])('follows a link from %s into the source folder of another package', async name => {
    await write('packages/beta/package.json', { name: 'beta' });
    await write('packages/beta/src/package.json', { private: true });
    await write('packages/beta/src/shared/Token.sol', token);
    await write(`packages/${name}/package.json`, { name });
    await link(`packages/${name}/contracts`, 'packages/beta/src/shared');
    expect(await index()).toEqual({ files: { app, beta: ['packages/beta/src/shared/Token.sol'] }, leftOut: [] });
  });

  it('keeps a shared folder that only says private out, whatever links to it', async () => {
    await write('shared/scripts/package.json', { private: true });
    await write('shared/scripts/lib/tool.ts');
    await write('shared/solidity/package.json', { private: true });
    await write('shared/solidity/Token.sol', token);
    await write('packages/one/package.json', { name: 'one' });
    await link('packages/one/src', 'shared/scripts/lib');
    await link('packages/one/contracts', 'shared/solidity');
    const leftOut = ['shared/scripts, shared/solidity'];
    expect(await index()).toEqual({ files: { app }, leftOut });
    await write('packages/two/package.json', { name: 'two' });
    await link('packages/two/src', 'shared/scripts');
    expect(await index()).toEqual({ files: { app }, leftOut });
  });

  it.each([
    { type: 'module' },
    { type: 'module', imports },
  ])('follows a linked src/ below a folder with the manifest %j unless a selector excludes it', async manifest => {
    await write('shared/tooling/package.json', manifest);
    await write('shared/tooling/generated/tool.ts');
    await write('packages/linked/package.json', { name: 'linked' });
    await link('packages/linked/src', 'shared/tooling/generated');
    expect(await index()).toEqual({ files: { app, linked: ['packages/linked/src/tool.ts'] }, leftOut: [] });
    await write('pnpm-workspace.yaml', "packages: ['packages/*', '!shared/tooling']");
    expect(await index()).toEqual({ files: { app }, leftOut: [] });
  });

  it.each(['packages/linked', 'shared/linked'])('honors selectors for paths through the links of a package in %s', async dir => {
    await write(dir + '/package.json', { name: 'linked' });
    if (dir !== 'packages/linked') await link('packages/linked', dir);
    await link(dir + '/src', 'shared/tooling');
    await link(dir + '/contracts', 'shared/solidity');
    await write('shared/tooling/vendor/package.json', { name: 'vendor' });
    for (const file of ['tooling/index.js', 'tooling/esm/index.js', 'tooling/vendor/esm/index.js', 'solidity/Token.sol', 'solidity/esm/Token.sol']) {
      await write('shared/' + file, file.endsWith('.sol') ? token : undefined);
      await write(`shared/${dirname(file)}/package.json`, { type: 'module', imports });
    }
    const direct = [dir + '/contracts/Token.sol', dir + '/src/index.js'];
    const all = [...direct, dir + '/contracts/esm/Token.sol', dir + '/src/esm/index.js'].sort();
    for (const [excluded, linked, leftOut] of [
      [[], all, ['shared/tooling/vendor']],
      [['contracts/esm', 'src/esm', 'src/vendor/esm'], direct, []],
      // The src/ and contracts/ of a package are always read.
      [['contracts', 'src'], all, ['shared/tooling/vendor']],
      [['**'], direct, []],
    ] as const) {
      await write('pnpm-workspace.yaml', `packages: ['packages/*'${excluded.map(path => `, '!packages/linked/${path}'`).join('')}]`);
      expect(await index()).toEqual({ files: { app, linked }, leftOut });
    }
    // Another link to the package shows the same folders where no selector excludes them.
    await link('packages/other', dir);
    expect(await index()).toEqual({ files: { app, linked: all }, leftOut: ['shared/tooling/vendor'] });
  });

  it('reads a folder behind two contract links when a selector excludes the path through one', async () => {
    await write('shared/solidity/esm/package.json', { type: 'module' });
    await write('shared/solidity/esm/Token.sol', token);
    for (const name of ['first', 'second']) await link('packages/app/contracts/' + name, 'shared/solidity');
    await write('pnpm-workspace.yaml', "packages: ['packages/*', '!packages/app/contracts/first/esm']");
    expect(await index()).toEqual({ files: { app: [...app, 'shared/solidity/esm/Token.sol'] }, leftOut: [] });
  });

  it.each([
    ['packages/app/lib/Token.sol', true],
    ['packages/app/lib/notes.txt', false],
    ['node_modules/dep/Token.sol', false],
    ['missing/Token.sol', false],
  ])('names a contracts folder that only holds a link to %s: %s', async (target, isRead) => {
    if (!target.startsWith('missing/')) await write(target, token);
    await mkdir(join(root, 'packages/app/contracts/addon'), { recursive: true });
    await symlink(join(root, target), join(root, 'packages/app/contracts/addon', basename(target)), 'file');
    expect(await index()).toEqual({ files: { app: isRead ? [...app, target].sort() : app }, leftOut: [] });
    await write('packages/app/contracts/addon/package.json', { private: true });
    expect(await index()).toEqual({ files: { app }, leftOut: isRead ? ['packages/app/contracts/addon'] : [] });
  });

  it('names a folder only if the scan it ended would have read a source file there', async () => {
    await write('package.json', { name: 'root' });
    for (const [dir, file] of [
      // Contract scans read build folder names, and the root scan does so below contracts/.
      ['packages/app/contracts/addon', 'cache/Token.sol'],
      ['examples/hardhat', 'contracts/cache/Token.sol'],
      // Selectors only exclude folders that have a manifest.
      ['packages/app/src/suite', 'test/unit/index.js'],
      // These hold nothing that their scan reads, or only another package.
      ['packages/app/src/solidity', 'Token.sol'],
      ['packages/app/src/types', 'index.d.ts'],
      ['examples/notes', 'README.md'],
      ['examples/group', 'chosen/index.js'],
      // A selector excludes this one, or the only project with files in it.
      ['packages/skip', 'src/index.js'],
      ['packages/app/src/outer', 'test/plugin/index.js'],
    ] as const) {
      await write(dir + '/package.json', { name: dir.replaceAll('/', '-') });
      await write(`${dir}/${file}`, file.endsWith('.sol') ? token : undefined);
    }
    await write('examples/group/chosen/package.json', { name: 'chosen' });
    await write('packages/app/src/outer/test/plugin/package.json', { type: 'module' });
    expect(await index()).toEqual({
      files: { app, chosen: ['examples/group/chosen/index.js'] },
      leftOut: ['examples/hardhat, packages/app/contracts/addon, packages/app/src/suite'],
    });
  });

  it('names the folder that ends a link', async () => {
    for (const vendor of ['built', 'file', 'skipped', 'tree']) await write(`vendor/${vendor}/package.json`, { name: vendor });
    await write('packages/linked/package.json', { name: 'linked' });
    await write('vendor/built/dist/index.js');
    await link('packages/linked/src', 'vendor/built/dist');
    await write('vendor/tree/contracts/cache/Token.sol', token);
    await link('packages/linked/contracts', 'vendor/tree/contracts');
    await write('vendor/file/Token.sol', token);
    await symlink(join(root, 'vendor/file/Token.sol'), join(root, 'packages/app/contracts/Linked.sol'), 'file');
    // A selector excludes the only source file here, by its path in packages/test.
    await write('packages/test/package.json', { name: 'test' });
    await write('vendor/skipped/lib/esm/package.json', { type: 'module' });
    await write('vendor/skipped/lib/esm/index.js');
    await link('packages/test/src', 'vendor/skipped/lib');
    expect(await index()).toEqual({ files: { app }, leftOut: ['vendor/built, vendor/file, vendor/tree'] });
  });

  it('adds documents of every folder, but no other files', async () => {
    await write('packages/app/src/nested/package.json', { name: 'nested' });
    await write('packages/app/src/nested/index.js');
    await write('docs/logo.svg', '<svg/>');
    const repo = ['packages/app/package.json', 'packages/app/src/nested/package.json', 'pnpm-workspace.yaml'];
    expect(await index({ includeContent: true })).toEqual({ files: { app, repo }, leftOut: ['packages/app/src/nested'] });
  });

  it('names ten folders and counts the rest', async () => {
    await write('package.json', { name: 'root' });
    for (const id of 'abcdefghijkl') {
      await write(`examples/${id}/package.json`, { name: id });
      await write(`examples/${id}/index.js`);
    }
    const { leftOut } = await index();
    expect(leftOut).toEqual([[...'abcdefghij'].map(id => 'examples/' + id).join(', ') + ' and 2 more']);
  });
});
