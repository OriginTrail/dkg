import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { validateWritableQuads } from '../src/daemon/knowledge-asset-quad-validation.js';
import { indexRepository } from '../src/indexer.js';

async function write(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, 'utf-8');
}

describe('indexRepository', () => {
  let repoRoot = '';

  it('uses the target owner when root and member import one file outside scan routes', async () => {
    await write(join(repoRoot, 'package.json'), '{"name":"root"}');
    await write(join(repoRoot, 'src/main.ts'), "import '../packages/app/test/helper';");
    await write(join(repoRoot, 'packages/app/src/main.ts'), "import '../test/helper';");
    await write(join(repoRoot, 'packages/app/test/helper.ts'), 'export const helper = true;');
    const { quads } = await indexRepository(repoRoot);
    const imports = quads.filter(row => row.predicate.endsWith('#imports') && row.object.endsWith('test/helper.ts'));
    expect(imports.map(row => row.object)).toEqual(Array(2).fill('file:packages/app/test/helper.ts'));
  });

  it.each(['', '  \t'])('rejects a blank repository ID %j', async repositoryId => {
    await expect(indexRepository(repoRoot, { repositoryId })).rejects.toThrow('--repository-id');
  });

  it('keeps writable legacy fragment paths and connects documents to the selected namespace', async () => {
    await write(join(repoRoot, 'package.json'), '{"name":"root"}');
    await write(join(repoRoot, 'README.md'), '# Root');
    await write(join(repoRoot, 'docs/a#b.md'), '# Release');
    await write(join(repoRoot, 'src/a#b.ts'), 'export function feature() {}');
    await write(join(repoRoot, 'src/link.ts'), "import './a#b';");
    const { quads } = await indexRepository(repoRoot, { includeContent: true, legacyRootIds: true });
    expect(quads).toEqual(expect.arrayContaining([
      expect.objectContaining({ subject: 'file:README.md', object: 'pkg:repo' }),
      expect.objectContaining({ subject: 'file:docs/a#b.md', object: 'pkg:repo' }),
      expect.objectContaining({ subject: 'file:src/link.ts', object: 'file:src/a#b.ts' }),
      expect.objectContaining({ subject: 'symbol:src/a#b.ts/fn/feature' }),
    ]));
    expect(validateWritableQuads('index', quads)).toBeNull();
    const { quads: scoped } = await indexRepository(repoRoot, { includeContent: true, repositoryId: 'project' });
    const root = scoped.find(q => q.subject.startsWith('pkg:./') && q.object.endsWith('#Package'));
    expect(root).toBeDefined();
    expect(scoped.some(q => q.subject.endsWith('/README.md') && q.predicate.endsWith('#containedIn')
      && q.object === root!.subject)).toBe(true);
    expect(validateWritableQuads('index', scoped)).toBeNull();
  });

  it('preserves unprefixed documents without a root manifest in compatibility mode', async () => {
    await write(join(repoRoot, 'README.md'), '# Root');
    const { quads } = await indexRepository(repoRoot, { legacyRootIds: true, includeContent: true });
    expect(quads.some(row => row.subject === 'file:README.md' && row.object.endsWith('#Document'))).toBe(true);
  });

  it('skips a file-backed selector match while discovering its directory sibling', async () => {
    await write(join(repoRoot, 'pnpm-workspace.yaml'), "packages: ['packages/*/*']");
    await write(join(repoRoot, 'fixture.txt'), 'plain file');
    await symlink(join(repoRoot, 'fixture.txt'), join(repoRoot, 'packages/file'), 'file');
    await write(join(repoRoot, 'packages/team/valid/package.json'), '{"name":"valid"}');
    await write(join(repoRoot, 'packages/team/valid/src/mod.ts'), 'export const ok = true;');
    const { quads } = await indexRepository(repoRoot);
    expect(quads.some(row => row.subject === 'file:packages/team/valid/src/mod.ts'
      && row.predicate.endsWith('#containedIn') && row.object === 'pkg:valid')).toBe(true);
  });

  it('separates named repositories indexed successively at the same mount point', async () => {
    await write(join(repoRoot, 'pnpm-workspace.yaml'), "packages: ['.']");
    await write(join(repoRoot, 'src/index.ts'), "import './data.json';");
    await write(join(repoRoot, 'src/data.json'), '{}');
    const ids = async (name: string) => {
      await write(join(repoRoot, 'package.json'), JSON.stringify({ name }));
      const { quads } = await indexRepository(repoRoot, { includeContent: true });
      const pkg = quads.find(q => q.object.endsWith('#Package'))!.subject;
      const module = quads.find(q => q.subject.endsWith('/src/index.ts') && q.object === pkg)!.subject;
      const doc = quads.find(q => q.subject.endsWith('/src/data.json') && q.object.endsWith('#Document'))!.subject;
      expect(quads.some(q => q.subject === module && q.predicate.endsWith('#imports') && q.object === doc)).toBe(true);
      return [pkg, module, doc];
    };
    const first = await ids('alpha');
    const second = await ids('beta');
    expect(second.every(id => !first.includes(id))).toBe(true);
    expect(await ids('alpha')).toEqual(first);
  });

  it('retains unowned source aliases in a manifest-free workspace and stops at a nested package', async () => {
    const dir = join(repoRoot, 'isolated-alias');
    await write(join(dir, 'pnpm-workspace.yaml'), "packages: ['packages/*']");
    await write(join(dir, 'packages/app/package.json'), '{"name":"@acme/app"}');
    await write(join(dir, 'shared/main.ts'), 'export const entry = 1;');
    await write(join(dir, 'shared/other/package.json'), '{"name":"other"}');
    await write(join(dir, 'shared/other/skip.ts'), 'export const ignored = 1;');
    await symlink(join(dir, 'shared'), join(dir, 'packages/app/src'), 'junction');
    const { quads } = await indexRepository(dir);
    expect(quads.filter(q => q.subject === 'file:shared/main.ts' && q.object === 'pkg:@acme/app')).toHaveLength(1);
    expect(quads.some(q => q.subject.includes('skip.ts'))).toBe(false);
  });

  it('forwards stable and legacy namespaces through the index command output', async () => {
    const { Command } = await import('commander');
    const { registerIndexCommand } = await import('../src/commands/index-command.js');
    const { readFile } = await import('node:fs/promises');
    async function run(dir: string, ...flags: string[]) {
      await write(join(dir, 'package.json'), '{"name":"acme"}');
      await write(join(dir, 'src/main.ts'), "import './feature+flag'; import '../schema.json';");
      await write(join(dir, 'schema.json'), '{}');
      await write(join(dir, 'README.md'), '# Stable document');
      await write(join(dir, 'src/feature+flag.ts'), 'export function flag() {}');
      const command = new Command();
      registerIndexCommand(command);
      const out = join(dir, 'out.json');
      await command.parseAsync(['index', dir, ...flags, '--output', out], { from: 'user' });
      return JSON.parse(await readFile(out, 'utf8')) as Awaited<ReturnType<typeof indexRepository>>['quads'];
    }
    const second = await mkdtemp(join(tmpdir(), 'dkg-index-cli-'));
    try {
      const targets = async (dir: string, id = 'acme/repo') => {
        const rows = await run(dir, '--repository-id', id, '--include-content');
        const modules = rows.filter(q => q.predicate.endsWith('#containedIn') && q.subject.startsWith('file:'));
        const imports = rows.filter(q => q.predicate.endsWith('#imports'));
        expect(imports).toHaveLength(2);
        const target = modules.find(row => row.subject.endsWith('.ts') && imports.some(edge => edge.object === row.subject))!;
        const document = modules.find(row => row.subject.endsWith('/README.md'))!;
        const json = modules.find(row => row.subject.endsWith('/schema.json'))!;
        expect(imports.map(edge => edge.object)).toContain(json.subject);
        expect(document.object).toBe(target.object);
        return { module: target.subject, package: target.object, document: document.subject, json: json.subject };
      };
      const clean = join(repoRoot, 'isolated-cli');
      const first = await targets(clean);
      expect(await targets(second)).toEqual(first);
      const different = await targets(second, 'acme/other');
      expect(different.module).not.toBe(first.module);
      expect(different.package).not.toBe(first.package);
      expect(different.document).not.toBe(first.document);
      expect(different.json).not.toBe(first.json);
      await write(join(clean, 'src/a b.ts'), 'export function spaced() {}');
      await write(join(clean, 'src/a%20b.ts'), 'export function encoded() {}');
      const legacy = await run(clean, '--legacy-root-ids');
      for (const [key, path, fn] of [['src/a%20b.ts', 'a%20b.ts', 'encoded'], ['/src/a%20b.ts', 'a b.ts', 'spaced']] as const) {
        expect(legacy.some(q => q.subject === 'file:' + key && q.predicate.endsWith('#path')
          && q.object === JSON.stringify(join('src', path)))).toBe(true);
        expect(legacy.some(q => q.subject === 'symbol:' + key + '/fn/' + fn)).toBe(true);
      }
      expect(legacy.some(q => q.subject === 'file:src/main.ts' && q.object === 'file:src/feature+flag.ts')).toBe(true);
      expect(legacy.some(q => q.subject.startsWith('symbol:src/feature+flag.ts/'))).toBe(true);
      expect(validateWritableQuads('index', legacy)).toBeNull();
    } finally { await rm(second, { recursive: true, force: true }); }
  });

  it('links imports through a selected symlink to the unique canonical module', async () => {
    await write(join(repoRoot, 'package.json'), '{"name":"host"}');
    await write(join(repoRoot, 'src/entry.ts'), "import '../packages/link/src/main';");
    await write(join(repoRoot, 'modules/real/package.json'), '{"name":"real"}');
    await write(join(repoRoot, 'modules/real/src/main.ts'), 'export const x = 1;');
    await symlink(join(repoRoot, 'modules/real'), join(repoRoot, 'packages/link'), 'junction');
    await write(join(repoRoot, 'pnpm-workspace.yaml'), "packages: ['modules/real', 'packages/link']");
    const { quads } = await indexRepository(repoRoot);
    const module = 'file:modules/real/src/main.ts';
    expect(quads.filter(q => q.subject === module && q.object.endsWith('#CodeModule'))).toHaveLength(1);
    expect(quads.some(q => q.subject === module && q.object === 'pkg:real')).toBe(true);
    expect(quads.filter(q => q.subject.endsWith('/entry.ts') && q.predicate.endsWith('#imports')).map(q => q.object))
      .toEqual([module]);
  });

  it('links JSON imports to repository-specific documents', async () => {
    const other = await mkdtemp(join(tmpdir(), 'dkg-indexer-other-'));
    try {
      const targets = [];
      for (const dir of [repoRoot, other]) {
        await write(join(dir, 'pnpm-workspace.yaml'), "packages: ['packages/*']");
        await write(join(dir, 'packages/app/package.json'), '{"name":"@acme/app"}');
        await write(join(dir, 'packages/app/src/data.json'), '{"value":1}');
        await write(join(dir, 'packages/app/src/main.ts'), "import data from './data.json';");
        const { quads } = await indexRepository(dir, { includeContent: true });
        const document = quads.find(q => q.subject.endsWith('/src/data.json') && q.object.endsWith('#Document'));
        expect(document).toBeDefined();
        expect(quads.filter(q => q.subject.endsWith('/src/main.ts') && q.predicate.endsWith('#imports'))
          .map(q => q.object)).toEqual([document!.subject]);
        const basic = await indexRepository(dir);
        expect(basic.quads.some(q => q.subject === document!.subject && q.object.endsWith('#Document'))).toBe(false);
        expect(basic.quads.filter(q => q.subject.endsWith('/src/main.ts') && q.predicate.endsWith('#imports'))
          .map(q => q.object)).toEqual([document!.subject]);
        targets.push(document!.subject);
      }
      expect(targets[0]).not.toEqual(targets[1]);
    } finally { await rm(other, { recursive: true, force: true }); }
  });

  it('emits writable module, symbol and import IRIs for a root file with reserved characters', async () => {
    await write(join(repoRoot, 'package.json'), '{"name":"owner"}');
    await write(join(repoRoot, 'a #1%.ts'), 'export function run() {}');
    await write(join(repoRoot, 'main.ts'), "import './a #1%';");
    const { quads } = await indexRepository(repoRoot);
    const module = quads.find(q => q.subject.endsWith('/a%20%231%25.ts') && q.object.endsWith('#CodeModule'))!.subject;
    expect(quads.some(q => q.subject === 'symbol:' + module.slice(5) + '/fn/run')).toBe(true);
    expect(quads.some(q => q.predicate.endsWith('#imports') && q.object === module)).toBe(true);
    expect(validateWritableQuads('index', quads)).toBeNull();
  });

  it('distinguishes exact parent exclusions from descendant patterns', async () => {
    await write(join(repoRoot, 'packages/outer/package.json'), '{"name":"outer"}');
    await write(join(repoRoot, 'packages/outer/inner/package.json'), '{"name":"inner"}');
    await write(join(repoRoot, 'packages/outer/inner/src/child.ts'), 'export const child = true;');
    for (const exclusion of ['packages/outer', 'packages/outer/**']) {
      await write(join(repoRoot, 'pnpm-workspace.yaml'),
        `packages: ['packages/outer', 'packages/outer/inner', '!${exclusion}']`);
      const { quads } = await indexRepository(repoRoot);
      expect(quads.filter(q => q.object.endsWith('#Package')).map(q => q.subject))
        .toEqual(exclusion === 'packages/outer' ? ['pkg:inner'] : ['pkg:outer']);
      expect(quads.some(q => q.subject.endsWith('/child.ts'))).toBe(exclusion === 'packages/outer');
    }
  });

  it('mirrors the declared package source directory under a workspace rooted at src', async () => {
    const member = 'src/plugins/app';
    await write(join(repoRoot, 'pnpm-workspace.yaml'), "packages: ['src/plugins/*']");
    await write(join(repoRoot, member, 'package.json'), '{"name":"plugin"}');
    await write(join(repoRoot, member, 'src/main.ts'), 'export const feature = true;');
    await write(join(repoRoot, member, 'test/main.test.ts'), 'export const check = true;');
    await write(join(repoRoot, 'test/plugins/app/src/main.test.ts'), 'export const unrelated = true;');
    const { quads } = await indexRepository(repoRoot);
    expect(quads.filter(q => q.predicate.endsWith('#testFile') && q.subject === 'file:' + member + '/src/main.ts')
      .map(q => q.object)).toEqual(['file:' + member + '/test/main.test.ts']);
  });

  it.each([true, false])('keeps historical root IDs independent of a linked member owner (legacy %s)', async legacyRootIds => {
    await write(join(repoRoot, 'package.json'), '{"name":"root"}');
    await write(join(repoRoot, 'pnpm-workspace.yaml'), "packages: ['.', 'packages/library']");
    await write(join(repoRoot, 'index.ts'), "import './src/main';");
    const lib = join(repoRoot, 'packages/library');
    await write(join(lib, 'package.json'), '{"name":"library"}');
    await write(join(lib, 'lib/main.ts'), 'export function main() {}');
    await symlink(join(lib, 'lib'), join(repoRoot, 'src'), 'junction');
    const { quads } = await indexRepository(repoRoot, { legacyRootIds });
    const path = legacyRootIds ? 'src/main.ts' : 'packages/library/lib/main.ts';
    expect(quads.filter(q => q.object.endsWith('#CodeModule') && q.subject.endsWith('/main.ts'))
      .map(q => q.subject)).toEqual(['file:' + path]);
    expect(quads.some(q => q.subject === 'file:' + path && q.predicate.endsWith('#containedIn') && q.object === 'pkg:library')).toBe(true);
    expect(quads.some(q => q.subject === 'symbol:' + path + '/fn/main' && q.object.endsWith('#Function'))).toBe(true);
    expect(quads.filter(q => q.predicate.endsWith('#imports') && q.subject.endsWith('index.ts'))
      .map(q => q.object)).toEqual(['file:' + path]);
  });

  it('keeps logical sibling tests writable even for a redirected workspace src', async () => {
    const dir = join(repoRoot, 'packages/redirect');
    await write(join(dir, 'package.json'), '{"name":"redirect"}');
    for (const ext of ['ts', 'js', 'py']) {
      await write(join(dir, 'lib/code/sample file.' + ext), 'value = 1');
      await write(join(dir, 'test/sample file.test.' + ext), 'check = 1');
    }
    await symlink(join(dir, 'lib/code'), join(dir, 'src'), 'junction');
    for (const legacyRootIds of [true, false]) {
      const { quads } = await indexRepository(repoRoot, { legacyRootIds });
      expect(validateWritableQuads('index', quads)).toBeNull();
      for (const ext of ['ts', 'js', 'py']) {
        const target = 'file:/packages/redirect/test/sample%20file.test.' + ext;
        expect(quads.some(q => q.subject === target && q.object.endsWith('#CodeModule'))).toBe(false);
        expect(quads.filter(q => q.subject.endsWith('/sample%20file.' + ext) && q.predicate.endsWith('#testFile'))
          .map(q => q.object)).toEqual([target]);
      }
    }
  });

  it('never links a Python entry point as its own test', async () => {
    await write(join(repoRoot, 'package.json'), '{"name":"app"}');
    await write(join(repoRoot, 'entry.py'), 'value = 1');
    const links = async () => (await indexRepository(repoRoot)).quads.filter(q =>
      q.subject.endsWith('/entry.py') && q.predicate.endsWith('#testFile'));
    expect(await links()).toEqual([]);
    await write(join(repoRoot, 'entry_test.py'), 'check = 1');
    const test = (await indexRepository(repoRoot)).quads.find(q =>
      q.subject.endsWith('/entry_test.py') && q.object.endsWith('#CodeModule'));
    expect(test).toBeDefined();
    expect((await links()).map(q => q.object)).toEqual([test!.subject]);
  });

  it('links a root source to the exact emitted test module', async () => {
    await write(join(repoRoot, 'package.json'), '{"name":"app"}');
    await write(join(repoRoot, 'src/sample file.ts'), 'export const value = 1;');
    await write(join(repoRoot, 'src/sample file.test.ts'), 'export const check = true;');
    const { quads } = await indexRepository(repoRoot);
    const modules = quads.filter(q => q.object.endsWith('#CodeModule'));
    const test = modules.find(q => q.subject.endsWith('/sample%20file.test.ts'));
    expect(test).toBeDefined();
    expect(quads.filter(q => q.subject.endsWith('/sample%20file.ts') && q.predicate.endsWith('#testFile'))
      .map(q => q.object)).toEqual([test!.subject]);
  });

  it('uses the physical owner for symlinked source roots and indexes child entry points', async () => {
    const pkg = join(repoRoot, 'packages/alias');
    await write(join(pkg, 'package.json'), '{"name":"alias"}');
    await write(join(pkg, 'index.ts'), "import './src/main'; import '../app/src/main';");
    await symlink(join(repoRoot, 'packages/app/src'), join(pkg, 'src'), 'junction');
    await symlink(pkg, join(repoRoot, 'packages/link'), 'junction');
    await write(join(repoRoot, 'packages/app/src/importer.ts'), "import '../../link/src/main';");
    for (const selectors of ["'packages/link','packages/app'", "'packages/app','packages/link'"]) {
      await write(join(repoRoot, 'pnpm-workspace.yaml'), 'packages: [' + selectors + ']');
      const { quads } = await indexRepository(repoRoot);
      const module = 'file:packages/app/src/main.ts';
      expect(quads.filter(q => q.subject.endsWith('/main.ts') && q.predicate.endsWith('#containedIn')))
        .toMatchObject([{ subject: module, object: 'pkg:@acme/app' }]);
      const imports = quads.filter(q => q.subject === 'file:packages/alias/index.ts' && q.predicate.endsWith('#imports'));
      expect(imports.map(q => q.object)).toEqual([module, module]);
      const chained = quads.filter(q => q.subject.endsWith('/importer.ts') && q.predicate.endsWith('#imports'));
      expect(chained.map(q => q.object)).toEqual([module]);
    }
  });

  it.each(['missing.json', 'package.json'])('isolates a broken nested manifest pointing at %s', async target => {
    const nested = join(repoRoot, 'packages/app/src/broken');
    await write(join(nested, 'lost.ts'), 'export const ignored = 1;');
    await symlink(join(nested, target), join(nested, 'package.json'), 'file');
    await write(join(repoRoot, 'packages/healthy/package.json'), '{"name":"healthy"}');
    await write(join(repoRoot, 'packages/healthy/src/ok.ts'), 'export const value = 1;');
    const { quads } = await indexRepository(repoRoot);
    const modules = quads.filter(q => q.object.endsWith('#CodeModule')).map(q => q.subject);
    expect(modules).toContain('file:packages/app/src/main.ts');
    expect(modules).toContain('file:packages/healthy/src/ok.ts');
    expect(modules.some(id => id.endsWith('/lost.ts'))).toBe(false);
  });

  it('rejects a selected package whose src root links outside the repository', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'dkg-outside-src-'));
    try {
      await write(join(outside, 'other.ts'), 'export const external = 1;');
      const src = join(repoRoot, 'packages/app/src');
      await rm(src, { recursive: true });
      await symlink(outside, src, 'junction');
      await expect(indexRepository(repoRoot)).rejects.toThrow(/repository-relative/);
    } finally { await rm(outside, { recursive: true, force: true }); }
  });

  it('indexes a standalone package once, including root files and excluding dependencies', async () => {
    await rm(join(repoRoot, 'pnpm-workspace.yaml'));
    await rm(join(repoRoot, 'packages'), { recursive: true });
    await write(join(repoRoot, 'package.json'), JSON.stringify({ name: 'single' }));
    await write(join(repoRoot, 'index.js'), 'export function start() {}');
    await write(join(repoRoot, 'src/lib.ts'), 'export function helper() {}');
    await write(join(repoRoot, 'node_modules/other/index.js'), 'function ignored() {}');
    const result = await indexRepository(repoRoot);
    expect(result.packageCount).toBe(1);
    expect(result.moduleCount).toBe(2);
    expect(result.quads.some(q => q.predicate.endsWith('#name') && q.object === '"single"')).toBe(true);
    expect(JSON.stringify(result.quads)).not.toContain('node_modules');
  });

  it.each([
    { manifest: { private: true }, workspace: undefined, expected: './' },
    { manifest: { private: true }, workspace: 'packages:\n', expected: './' },
    { manifest: { name: 'single' }, workspace: 'onlyBuiltDependencies:\n  - esbuild\n', expected: 'single' },
  ])('indexes an unnamed or settings-only project as $expected', async ({ manifest, workspace, expected }) => {
    await rm(join(repoRoot, 'packages'), { recursive: true });
    const config = join(repoRoot, 'pnpm-workspace.yaml');
    if (workspace) await write(config, workspace);
    else await rm(config);
    await write(join(repoRoot, 'package.json'), JSON.stringify(manifest));
    await write(join(repoRoot, 'index.ts'), 'export function entry() {}');
    await write(join(repoRoot, 'src/index.ts'), 'export function nested() {}');
    const result = await indexRepository(repoRoot);
    expect(result.packageCount).toBe(1);
    expect(result.moduleCount).toBe(2);
    const owner = result.quads.find(q => q.object.endsWith('#Package'))!.subject;
    expect(owner).toMatch(/^pkg:\.\/[0-9a-f]{64}$/);
    const label = expected === './' ? 'root' : expected;
    expect(result.quads.some(q => q.subject === owner && q.predicate.endsWith('#name') && q.object === JSON.stringify(label))).toBe(true);
    for (const file of ['index.ts', 'src/index.ts']) {
      expect(result.quads).toContainEqual(expect.objectContaining({
        subject: expect.stringMatching(new RegExp('^file:[.]/[0-9a-f]{64}/' + file + '$')), predicate: 'https://ontology.dkg.io/devgraph#containedIn', object: owner,
      }));
    }
  });

  it('indexes a recursively selected child once and honors negative selectors', async () => {
    await write(join(repoRoot, 'pnpm-workspace.yaml'), "packages: ['src/**', 'src/*/*', '!src/ignore/**']");
    for (const child of ['nested/lib', 'only/deep/lib', 'ignore/lib']) {
      await write(join(repoRoot, 'src', child, 'package.json'), JSON.stringify({ name: child }));
      await write(join(repoRoot, 'src', child, 'src/main.ts'), 'export const x = 1;');
    }
    const { quads } = await indexRepository(repoRoot);
    const rows = quads.filter(q => q.subject.endsWith('/main.ts') && q.predicate.endsWith('#containedIn'));
    expect(rows).toHaveLength(2);
    for (const child of ['nested/lib', 'only/deep/lib']) {
      expect(rows).toContainEqual(expect.objectContaining({ subject: 'file:src/' + child + '/src/main.ts', object: 'pkg:' + child }));
    }
  });

  it('links TSX sibling and colocated Python tests without ever linking a module to itself', async () => {
    await write(join(repoRoot, 'package.json'), '{"name":"root"}');
    for (const path of ['src/card.tsx', 'src/card.spec.tsx', 'test/card.test.tsx', 'src/task.py', 'src/task_test.py', 'src/lone.py']) {
      await write(join(repoRoot, path), 'value = 1');
    }
    const { quads } = await indexRepository(repoRoot, { repositoryId: 'client' });
    const links = quads.filter(q => q.predicate.endsWith('#testFile'));
    expect(links.some(q => q.subject.endsWith('/src/card.tsx') && q.object.endsWith('/test/card.test.tsx'))).toBe(true);
    expect(links.some(q => q.subject.endsWith('/src/task.py') && q.object.endsWith('/src/task_test.py'))).toBe(true);
    expect(links.some(q => q.subject === q.object || q.subject.endsWith('/lone.py'))).toBe(false);
  });

  it('applies package exclusions at manifest boundaries on checked source links', async () => {
    await write(join(repoRoot, 'pnpm-workspace.yaml'), "packages: ['packages/linked-app', '!shared/common']");
    await write(join(repoRoot, 'packages/linked-app/package.json'), '{"name":"app"}');
    await write(join(repoRoot, 'shared/common/tool.ts'), 'export const x = 1;');
    await symlink(join(repoRoot, 'shared/common'), join(repoRoot, 'packages/linked-app/src'), 'junction');
    const scan = async () => (await indexRepository(repoRoot)).quads.filter(q =>
      q.subject.endsWith('/tool.ts') && q.object.endsWith('#CodeModule'));
    expect(await scan()).toHaveLength(1);
    await write(join(repoRoot, 'shared/common/package.json'), '{"name":"excluded"}');
    expect(await scan()).toHaveLength(0);
  });

  it.each([true, false])('links imports to exact module subjects under a redirected contracts root (legacy %s)', async legacyRootIds => {
    await write(join(repoRoot, 'package.json'), '{"name":"app"}');
    await write(join(repoRoot, 'vendor/contracts/Token.sol'), 'import { Helper } from "../shared/Helper.sol"; contract Token {}');
    await symlink(join(repoRoot, 'vendor/contracts'), join(repoRoot, 'contracts'), 'junction');
    await write(join(repoRoot, 'shared/Helper.sol'), 'contract Helper {}');
    await write(join(repoRoot, 'vendor/shared/Helper.sol'), 'contract Wrong {}');
    await write(join(repoRoot, 'src/caller.js'), 'import "./target.js";');
    await write(join(repoRoot, 'src/target.js'), 'export const x = 1;');
    await write(join(repoRoot, 'src/caller.py'), 'from .target import x');
    await write(join(repoRoot, 'src/target.py'), 'x = 1');
    const { quads } = await indexRepository(repoRoot, { legacyRootIds, repositoryId: legacyRootIds ? undefined : 'tools' });
    const modules = quads.filter(row => row.object.endsWith('#CodeModule')).map(row => row.subject);
    for (const [caller, target] of [['Token.sol', 'shared/Helper.sol'], ['caller.js', 'src/target.js'], ['caller.py', 'src/target.py']]) {
      const destination = modules.find(uri => uri.endsWith(target) && !uri.includes('vendor/'));
      expect(destination).toBeDefined();
      expect(quads.filter(row => row.subject.endsWith(caller) && row.predicate.endsWith('#imports'))
        .map(row => row.object)).toEqual([destination]);
    }
  });

  it('retains legacy logical source paths, imports and regex Solidity fragments', async () => {
    await write(join(repoRoot, 'pnpm-workspace.yaml'), "packages: ['.']");
    await write(join(repoRoot, 'package.json'), '{"name":"app"}');
    await write(join(repoRoot, 'shared/source/tool.ts'), "import '../index'; import './theme.css'; export function tool() {}");
    await write(join(repoRoot, 'shared/source/theme.css'), '.title {}');
    await write(join(repoRoot, 'index.ts'), "import './src/tool';");
    await symlink(join(repoRoot, 'shared/source'), join(repoRoot, 'src'), 'junction');
    await write(join(repoRoot, 'contracts/a#b.sol'), 'contract Token {}');
    const { quads } = await indexRepository(repoRoot, { legacyRootIds: true });
    expect(quads.some(q => q.subject === 'file:index.ts' && q.object === 'file:src/tool.ts')).toBe(true);
    expect(quads.some(q => q.subject === 'symbol:src/tool.ts/fn/tool')).toBe(true);
    const imports = quads.filter(q => q.subject === 'file:src/tool.ts' && q.predicate.endsWith('#imports'));
    expect(imports.map(q => q.object).sort()).toEqual(['file:index.ts', 'file:src/theme.css']);
    expect(quads.some(q => q.subject === 'file:shared/source/tool.ts')).toBe(false);
    expect(quads.some(q => q.subject === 'file:src/tool.ts' && q.object === 'file:index.ts')).toBe(true);
    expect(quads.some(q => q.subject === 'file:contracts/a#b.sol')).toBe(true);
    expect(quads.some(q => q.subject === 'symbol:contracts/a#b.sol/contract/Token')).toBe(true);
    expect(validateWritableQuads('index', quads)).toBeNull();
  });

  it('normalizes trailing slashes for workspace includes and excludes', async () => {
    await write(join(repoRoot, 'pnpm-workspace.yaml'), "packages: ['packages/*/', '!./packages/skip/']");
    for (const name of ['keep', 'skip']) {
      await write(join(repoRoot, 'packages', name, 'package.json'), JSON.stringify({ name }));
      await write(join(repoRoot, 'packages', name, 'src/main.ts'), 'export const value = 1;');
    }
    const { quads } = await indexRepository(repoRoot);
    expect(quads.some(q => q.subject === 'file:packages/keep/src/main.ts')).toBe(true);
    expect(quads.some(q => q.subject.includes('/skip/') || q.subject === 'pkg:skip')).toBe(false);
  });

  it('keeps writable workspace paths stable and escapes only invalid IRIs', async () => {
    await write(join(repoRoot, 'pnpm-workspace.yaml'), "packages: ['packages/*']");
    await write(join(repoRoot, 'packages/app/package.json'), '{"name":"app"}');
    const dir = 'packages/app/src/';
    await write(join(repoRoot, dir, 'index.ts'), "import './feature+flag';");
    const files = [['feature+flag.ts', dir + 'feature+flag.ts', 'flag'],
      ['a b.ts', '/' + dir + 'a%20b.ts', 'spaced'], ['a%20b.ts', dir + 'a%20b.ts', 'encoded']] as const;
    for (const [file, , fn] of files) await write(join(repoRoot, dir, file), 'export function ' + fn + '() {}');
    for (const { quads } of [await indexRepository(repoRoot), await indexRepository(repoRoot)]) {
      for (const [file, key, fn] of files) {
        expect(quads.some(row => row.subject === 'file:' + key && row.predicate.endsWith('#path')
          && row.object === JSON.stringify(join(dir, file)))).toBe(true);
        expect(quads.some(row => row.subject === 'symbol:' + key + '/fn/' + fn)).toBe(true);
      }
      expect(quads.some(row => row.predicate.endsWith('#imports') && row.object === 'file:' + dir + 'feature+flag.ts')).toBe(true);
      expect(validateWritableQuads('index', quads)).toBeNull();
    }
  });

  it.each([true, false])('respects physical ownership of a source link into lib/ (selected %s)', async selected => {
    const app = join(repoRoot, 'packages/consumer');
    const lib = join(repoRoot, 'packages/lib');
    await write(join(repoRoot, 'pnpm-workspace.yaml'), selected ? "packages: ['packages/*']" : "packages: ['packages/consumer']");
    await write(join(app, 'package.json'), '{"name":"consumer"}');
    await write(join(app, 'index.ts'), "import './src/tool';");
    await write(join(lib, 'package.json'), '{"name":"lib"}');
    await write(join(lib, 'lib/tool.ts'), 'export function tool() {}');
    await symlink(join(lib, 'lib'), join(app, 'src'), 'junction');
    const { quads } = await indexRepository(repoRoot);
    const target = 'file:packages/lib/lib/tool.ts';
    const definitions = quads.filter(row => row.subject === target && row.predicate.endsWith('#containedIn'));
    expect(definitions.map(row => row.object)).toEqual(selected ? ['pkg:lib'] : []);
    if (selected) expect(quads.some(row => row.subject === 'file:packages/consumer/index.ts'
      && row.predicate.endsWith('#imports') && row.object === target)).toBe(true);
  });

  it('chooses one owner for competing aliases independently of selector order', async () => {
    await write(join(repoRoot, 'shared/code.ts'), 'export const x = 1;');
    for (const name of ['alpha', 'beta']) {
      await write(join(repoRoot, name, 'package.json'), JSON.stringify({ name }));
      await write(join(repoRoot, name, 'index.ts'), "import './src/code';");
      await symlink(join(repoRoot, 'shared'), join(repoRoot, name, 'src'), 'junction');
    }
    for (const patterns of [['alpha', 'beta'], ['beta', 'alpha']]) {
      await write(join(repoRoot, 'pnpm-workspace.yaml'), 'packages: ' + JSON.stringify(patterns));
      const { quads } = await indexRepository(repoRoot);
      expect(quads.filter(q => q.subject === 'file:shared/code.ts' && q.predicate.endsWith('#containedIn')))
        .toMatchObject([{ object: 'pkg:alpha' }]);
      expect(quads.filter(q => q.object === 'file:shared/code.ts' && q.predicate.endsWith('#imports'))).toHaveLength(2);
    }
  });

  it('uses matching glob rules for hidden packages and permits explicit selection', async () => {
    await write(join(repoRoot, 'packages/.tools/package.json'), '{"name":"tools"}');
    await write(join(repoRoot, 'packages/.tools/tool.ts'), 'export function tool() {}');
    const config = join(repoRoot, 'pnpm-workspace.yaml');
    await write(join(repoRoot, 'packages/visible/package.json'), '{"name":"visible"}');
    await write(join(repoRoot, 'packages/visible/show.ts'), 'export const visible = true;');
    await write(config, "packages: ['packages/*']");
    const visible = await indexRepository(repoRoot);
    expect(visible.quads).toContainEqual(expect.objectContaining({ subject: 'file:packages/visible/show.ts', object: 'pkg:visible' }));
    expect(visible.quads.some(q => q.subject === 'pkg:tools' || q.subject.includes('.tools/'))).toBe(false);
    await write(config, "packages: ['packages/*', '!packages/*']");
    expect((await indexRepository(repoRoot)).packageCount).toBe(0);
    await write(config, "packages: ['packages/.tools']");
    const { quads } = await indexRepository(repoRoot);
    expect(quads).toContainEqual(expect.objectContaining({ subject: 'file:packages/.tools/tool.ts', object: 'pkg:tools' }));
  });

  it('applies exclusions before scanning regardless of their position in an inline list', async () => {
    await write(join(repoRoot, 'packages/skip/package.json'), '{"name":"excluded"}');
    await write(join(repoRoot, 'packages/skip/src/only.ts'), 'export function hidden() {}');
    await symlink(join(repoRoot, 'packages/skip'), join(repoRoot, 'packages/alias'), 'junction');
    for (const selectors of ["'packages/*', '!packages/skip'", "'!packages/s*', 'packages/*', 'packages/skip'"]) {
      await write(join(repoRoot, 'pnpm-workspace.yaml'), 'packages: [' + selectors + ']');
      const result = await indexRepository(repoRoot);
      expect(result.packageCount).toBe(1);
      expect(JSON.stringify(result.quads)).not.toMatch(/excluded|packages\/skip|hidden/);
    }
  });

  it.each(['', 'same-private-name'])('scopes standalone definitions and references for package %s', async name => {
    const sibling = await mkdtemp(join(dirname(repoRoot), 'dkg-source-'));
    try {
      await rm(join(repoRoot, 'pnpm-workspace.yaml'));
      const ids = [];
      for (const root of [repoRoot, sibling]) {
        await write(join(root, 'package.json'), JSON.stringify({ private: true, name }));
        await write(join(root, 'src/index.ts'), 'import { value } from "./util"; export function start() { return value; }');
        await write(join(root, 'src/util.ts'), 'export const value = 1;');
        const { quads } = await indexRepository(root);
        const owner = quads.find(q => q.object.endsWith('#Package'))!.subject;
        const prefix = owner.slice(4) + '/';
        const file = 'file:' + prefix + 'src/index.ts';
        expect(quads.filter(q => q.subject === file && q.predicate.endsWith('#containedIn')).map(q => q.object)).toEqual([owner]);
        expect(quads.some(q => q.subject === file && q.object === 'file:' + prefix + 'src/util.ts')).toBe(true);
        expect(quads.some(q => q.subject === 'symbol:' + prefix + 'src/index.ts/fn/start')).toBe(true);
        ids.push(file);
      }
      expect(new Set(ids).size).toBe(2);
    } finally { await rm(sibling, { recursive: true, force: true }); }
  });

  it('honors inline package selectors and ignores unrelated YAML lists', async () => {
    await write(join(repoRoot, 'pnpm-workspace.yaml'), "packages: ['packages/app']\nonlyBuiltDependencies:\n  - esbuild\n");
    await write(join(repoRoot, 'esbuild/package.json'), '{"name":"ignore-me"}');
    await write(join(repoRoot, 'package.json'), '{"name":"root"}');
    const result = await indexRepository(repoRoot);
    expect(result.packageCount).toBe(2);
    expect(result.quads.some(q => q.subject === 'pkg:ignore-me')).toBe(false);
    expect(result.quads.some(q => q.subject === 'pkg:@acme/app')).toBe(true);
  });

  it('keeps root identities and resolves imports and package links across the workspace boundary', async () => {
    const config = join(repoRoot, 'pnpm-workspace.yaml');
    await rm(config);
    await write(join(repoRoot, 'package.json'), '{"name":"root","dependencies":{"@acme/app":"workspace:*"}}');
    await write(join(repoRoot, 'entry.ts'), 'import "./helper"; import "./packages/app/src/main"; export function entry() {}');
    await write(join(repoRoot, 'helper.ts'), 'export const helper = 1;');
    await write(join(repoRoot, 'packages/app/package.json'), '{"name":"@acme/app","dependencies":{"root":"workspace:*"}}');
    await write(join(repoRoot, 'packages/app/src/main.ts'), 'import "../../../entry";');
    const standalone = await indexRepository(repoRoot);
    await write(config, "packages: ['packages/*']");
    const { quads } = await indexRepository(repoRoot);
    const owner = standalone.quads.find(q => q.object.endsWith('#Package'))!.subject;
    const prefix = owner.slice(4) + '/';
    const module = 'file:' + prefix + 'entry.ts';
    const child = 'file:packages/app/src/main.ts';
    const edge = (subject: string, relation: string, object: string) =>
      expect(quads.some(q => q.subject === subject && q.predicate.endsWith('#' + relation) && q.object === object)).toBe(true);
    edge(owner, 'dependsOn', 'pkg:@acme/app');
    edge('pkg:@acme/app', 'dependsOn', owner);
    edge(module, 'imports', child);
    edge(child, 'imports', module);
    for (const graph of [standalone.quads, quads]) {
      expect(graph.some(q => q.subject === module && q.object === 'file:' + prefix + 'helper.ts')).toBe(true);
      expect(graph.some(q => q.subject === 'symbol:' + prefix + 'entry.ts/fn/entry')).toBe(true);
    }
  });

  it('rejects malformed selectors without broadening the scan to the entire repository', async () => {
    await write(join(repoRoot, 'pnpm-workspace.yaml'), 'packages: packages/*\n');
    await expect(indexRepository(repoRoot)).rejects.toThrow('package selectors');
  });

  it('stops at nested manifests and indexes selected packages exactly once', async () => {
    const config = join(repoRoot, 'pnpm-workspace.yaml');
    await rm(config);
    await write(join(repoRoot, 'package.json'), '{"name":"parent"}');
    await write(join(repoRoot, 'entry.ts'), 'export function entry() {}');
    await write(join(repoRoot, 'src/child/package.json'), '{"name":"other"}');
    await write(join(repoRoot, 'src/child/src/ignore.ts'), 'throw 1');
    const implicit = await indexRepository(repoRoot);
    expect(implicit).toMatchObject({ packageCount: 1, moduleCount: 1 });
    await write(config, "packages: ['.']");
    expect(await indexRepository(repoRoot)).toEqual(implicit);
    await write(config, "packages: ['.', 'packages/*', 'packages/app']");
    const multi = await indexRepository(repoRoot, { solidityAst: true });
    expect(multi).toMatchObject({ packageCount: 2, moduleCount: 5, contractCount: 1 });
    const owner = implicit.quads.find(q => q.object.endsWith('#Package'))!.subject;
    expect(multi.quads.filter(q => q.predicate.endsWith('#containedIn') && q.subject.startsWith('file:'))
      .map(q => [q.subject, q.object])).toEqual([
      ['file:' + owner.slice(4) + '/entry.ts', owner],
      ['file:packages/app/src/main.ts', 'pkg:@acme/app'],
      ['file:packages/app/src/util.js', 'pkg:@acme/app'],
      ['file:packages/app/src/tool.py', 'pkg:@acme/app'],
      ['file:packages/app/contracts/Test.sol', 'pkg:@acme/app'],
    ]);
  });

  it.each(['mjs', 'cjs'])('retains the mirrored sibling fallback for .%s', async ext => {
    const dir = join(repoRoot, 'packages/app');
    await write(join(dir, 'src/main.' + ext), 'const example = 1;');
    await write(join(dir, 'test/main.' + ext), 'check();');
    const links = async () => (await indexRepository(repoRoot)).quads
      .filter(row => row.subject === 'file:packages/app/src/main.' + ext && row.predicate.endsWith('#testFile'))
      .map(row => row.object);
    expect(await links()).toEqual(['file:packages/app/test/main.' + ext]);
    await write(join(dir, 'test/main.test.' + ext), 'check();');
    expect(await links()).toEqual(['file:packages/app/test/main.test.' + ext]);
  });

  it.each([{}, { sideEffects: false }, { sideEffects: ['*.css'] }])(
    'keeps module scopes with %o in the selected owner and excludes nested projects', async metadata => {
    await write(join(repoRoot, 'pnpm-workspace.yaml'), "packages: ['.', 'src', 'packages/app', 'packages/app/src', 'packages/*']");
    await write(join(repoRoot, 'package.json'), JSON.stringify({
      private: true, dependencies: { root: '^1', linked: 'workspace:*', external: '^2' },
    }));
    await write(join(repoRoot, 'src/package.json'), '{"type":"module"}');
    await write(join(repoRoot, 'src/entry.js'), 'export const value = true');
    await write(join(repoRoot, 'packages/app/package.json'), '{"name":"root"}');
    await write(join(repoRoot, 'packages/app/src/package.json'), JSON.stringify({ type: 'commonjs', ...metadata }));
    await write(join(repoRoot, 'packages/app/src/separate/package.json'), '{"private":true}');
    await write(join(repoRoot, 'packages/app/src/separate/no.ts'), 'export const hidden = true');
    const { quads, packageCount } = await indexRepository(repoRoot);
    expect(packageCount).toBe(2);
    const edges = (subject: string, suffix: string) => quads
      .filter(q => q.subject === subject && q.predicate.endsWith('#' + suffix)).map(q => q.object);
    const owner = quads.find(q => q.object.endsWith('#Package') && q.subject !== 'pkg:root')!.subject;
    expect(edges('file:' + owner.slice(4) + '/src/entry.js', 'containedIn')).toEqual([owner]);
    expect(edges('file:packages/app/src/main.ts', 'containedIn')).toEqual(['pkg:root']);
    expect(edges('file:packages/app/src/separate/no.ts', 'containedIn')).toEqual([]);
    expect(edges(owner, 'dependsOn')).toEqual(['pkg:root', 'pkg:linked']);
    expect(edges('pkg:root', 'dependsOn')).toEqual([]);
  });

  async function filesOf(owner: string) {
    const { quads } = await indexRepository(repoRoot);
    return quads.filter(q => q.predicate.endsWith('#containedIn') && q.object === owner)
      .map(q => q.subject.replace(/^file:/, '')).sort();
  }
  const imports = { '#util': './util.js' };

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
  ])('indexes src/ and contracts/ when their own manifest is %j', async manifest => {
    const files = ['contracts/Test.sol', 'src/main.ts', 'src/tool.py', 'src/util.js'].map(file => 'packages/app/' + file);
    if (manifest) {
      for (const dir of ['src', 'contracts']) {
        await write(join(repoRoot, 'packages/app', dir, 'package.json'), JSON.stringify(manifest));
      }
    }
    expect(await filesOf('pkg:@acme/app')).toEqual(files);
  });

  it('indexes linked source folders whose manifest only says private', async () => {
    await write(join(repoRoot, 'shared/source/package.json'), '{"private":true}');
    // The first package's link leads into the source folder that the second one declares.
    for (const [name, target] of [['first', 'shared/source/inner'], ['second', 'shared/source']] as const) {
      await write(join(repoRoot, 'packages', name, 'package.json'), JSON.stringify({ name }));
      await write(join(repoRoot, target, name + '.ts'), 'export const value = 1;');
      await symlink(join(repoRoot, target), join(repoRoot, 'packages', name, 'src'), 'junction');
    }
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(await filesOf('pkg:first')).toEqual(['shared/source/inner/first.ts']);
      expect(await filesOf('pkg:second')).toEqual(['shared/source/second.ts']);
      expect(stderr).not.toHaveBeenCalled();
    } finally { stderr.mockRestore(); }
  });

  it('keeps folders with an unnamed manifest in the package around them at any depth', async () => {
    await write(join(repoRoot, 'package.json'), '{"name":"root"}');
    for (const [dir, manifest] of Object.entries({
      'packages/app/src/esm': { private: true, type: 'module', imports },
      'packages/app/src/esm/legacy': { type: 'commonjs', main: './index.js' },
      'packages/app/src/lambda': { private: true, dependencies: { left: '^1' } },
      'tools/release': { private: true, type: 'module' },
    })) {
      await write(join(repoRoot, dir, 'package.json'), JSON.stringify(manifest));
      await write(join(repoRoot, dir, 'lib/index.js'), 'export const value = 1;');
    }
    const { quads } = await indexRepository(repoRoot, { legacyRootIds: true });
    const owner = (dir: string) => quads.filter(q => q.subject === 'file:' + dir + '/lib/index.js'
      && q.predicate.endsWith('#containedIn')).map(q => q.object);
    for (const dir of ['esm', 'esm/legacy', 'lambda']) expect(owner('packages/app/src/' + dir)).toEqual(['pkg:@acme/app']);
    expect(owner('tools/release')).toEqual(['pkg:root']);
  });

  it.each([
    '{"name":"other"}',
    '{"name":"other","type":"module","imports":{"#util":"./util.js"}}',
    '{ "type": "module", ',
    '["module"]',
  ])('leaves out a source folder whose manifest is %s', async manifest => {
    await write(join(repoRoot, 'packages/app/src/package.json'), manifest);
    expect(await filesOf('pkg:@acme/app')).toEqual(['packages/app/contracts/Test.sol']);
    await rm(join(repoRoot, 'packages/app/src/package.json'));
    await write(join(repoRoot, 'packages/app/src/nested/package.json'), manifest);
    await write(join(repoRoot, 'packages/app/src/nested/lib/lost.ts'), 'export const lost = 1;');
    expect(await filesOf('pkg:@acme/app')).toEqual(
      ['contracts/Test.sol', 'src/main.ts', 'src/tool.py', 'src/util.js'].map(file => 'packages/app/' + file));
  });

  it('names the folders with source files that their manifest keeps out', async () => {
    await write(join(repoRoot, 'package.json'), '{"name":"root"}');
    await write(join(repoRoot, 'pnpm-workspace.yaml'), "packages: ['packages/*', 'examples/group/*', '!packages/skip']");
    for (const [dir, manifest] of Object.entries({
      'packages/skip': '{"name":"skip"}',
      'examples/group/chosen': '{"name":"chosen"}',
      'packages/app/src/scope': '{"type":"module","imports":{}}',
      'packages/app/src/plugin': '{"name":"plugin"}',
      'packages/app/src/marker': '{"private":true}',
      'examples/demo': '{ "name": ',
    })) {
      await write(join(repoRoot, dir, 'package.json'), manifest);
      await write(join(repoRoot, dir, 'src/index.ts'), 'export const value = 1;');
    }
    // Nothing is lost here: one folder has no source files, the other only a selected package.
    await write(join(repoRoot, 'examples/notes/package.json'), '{"name":"notes"}');
    await write(join(repoRoot, 'examples/notes/README.md'), '# Notes');
    await write(join(repoRoot, 'examples/group/package.json'), '{"name":"group"}');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await indexRepository(repoRoot);
      expect(stderr.mock.calls.map(([line]) => String(line))).toEqual([
        expect.stringContaining(': examples/demo (unreadable), packages/app/src/marker, packages/app/src/plugin. '),
      ]);
      stderr.mockClear();
      for (let i = 0; i < 9; i++) {
        await write(join(repoRoot, 'examples', 'app' + i, 'package.json'), JSON.stringify({ name: 'app' + i }));
        await write(join(repoRoot, 'examples', 'app' + i, 'index.js'), 'export const value = 1;');
      }
      await indexRepository(repoRoot);
      expect(stderr.mock.calls.map(([line]) => String(line))).toEqual([
        expect.stringMatching(/: examples\/app0, .*, examples\/demo \(unreadable\) and 2 more\. /),
      ]);
    } finally { stderr.mockRestore(); }
  });

  it('keeps shared repository IDs stable across directories and supports pre-namespace root links', async () => {
    const other = await mkdtemp(join(tmpdir(), 'index-moved-'));
    try {
      for (const root of [repoRoot, other]) {
        await write(join(root, 'package.json'), '{"name":"acme"}');
        await write(join(root, 'src/moved.ts'), 'export function start() {}');
      }
      const roots = async (root: string, options: { repositoryId?: string; legacyRootIds?: boolean }) =>
        (await indexRepository(root, options)).quads.filter(q => q.subject.endsWith('src/moved.ts') && q.predicate.endsWith('#containedIn'))
          .map(q => [q.subject, q.object]);
      const stable = { repositoryId: 'acme/project' };
      const refs = await roots(repoRoot, stable);
      expect(refs).toHaveLength(1);
      expect(await roots(other, stable)).toEqual(refs);
      expect(await roots(other, { repositoryId: 'unrelated/project' })).not.toEqual(refs);
      expect(await roots(other, { legacyRootIds: true })).toEqual([['file:src/moved.ts', 'pkg:acme']]);
      await expect(roots(other, { ...stable, legacyRootIds: true })).rejects.toThrow('--repository-id');
    } finally { await rm(other, { recursive: true, force: true }); }
  });

  it('gives the same unnamed root one owner in either alias order and distinguishes other repositories', async () => {
    const sibling = await mkdtemp(join(dirname(repoRoot), 'dkg-unnamed-'));
    try {
      for (const dir of [repoRoot, sibling]) {
        await write(join(dir, 'package.json'), '{"private":true,"dependencies":{"linked":"workspace:*"}}');
        await write(join(dir, 'entry.ts'), 'export const x = 1;');
      }
      await symlink(repoRoot, join(repoRoot, 'alias'), 'junction');
      const owners = [];
      for (const selectors of ["'alias', '.'", "'.', 'alias'"]) {
        await write(join(repoRoot, 'pnpm-workspace.yaml'), 'packages: [' + selectors + ']');
        const result = await indexRepository(repoRoot);
        expect(result.packageCount).toBe(1);
        const owner = result.quads.find(q => q.object.endsWith('#Package'))!.subject;
        owners.push(owner);
        expect(result.quads.filter(q => q.subject === 'file:' + owner.slice(4) + '/entry.ts' && q.predicate.endsWith('#containedIn'))
          .map(q => q.object)).toEqual([owner]);
        expect(result.quads.some(q => q.subject === owner && q.object === 'pkg:linked')).toBe(true);
      }
      expect(owners[0]).toBe(owners[1]);
      const other = await indexRepository(sibling);
      expect(other.quads.find(q => q.object.endsWith('#Package'))!.subject).not.toBe(owners[0]);
    } finally { await rm(sibling, { recursive: true, force: true }); }
  });

  it.each(['.', 'nested'])('rejects a manifest symlink escaping the repository when selecting %s', async selector => {
    const sibling = await mkdtemp(join(dirname(repoRoot), 'dkg-manifest-'));
    try {
      await write(join(repoRoot, 'package.json'), '{"name":"root"}');
      await write(join(repoRoot, 'nested/file.ts'), 'export const x = 1');
      await write(join(sibling, 'package.json'), '{"name":"outside"}');
      await symlink(join(sibling, 'package.json'), join(repoRoot, 'nested/package.json'), 'file');
      await write(join(repoRoot, 'pnpm-workspace.yaml'), "packages: ['" + selector + "']");
      await expect(indexRepository(repoRoot)).rejects.toThrow('package selectors');
    } finally { await rm(sibling, { recursive: true, force: true }); }
  });

  it.each(['outside', 'outside/*'])('checks the real path of selector %s', async selector => {
    const sibling = await mkdtemp(join(dirname(repoRoot), 'dkg-link-'));
    try {
      await write(join(sibling, 'package.json'), '{"name":"outside"}');
      await write(join(sibling, 'nested/package.json'), '{"name":"nested"}');
      await symlink(sibling, join(repoRoot, 'outside'), 'junction');
      await write(join(repoRoot, 'pnpm-workspace.yaml'), 'packages: [' + selector + ']');
      await expect(indexRepository(repoRoot)).rejects.toThrow('package selectors');
      await write(join(repoRoot, 'pnpm-workspace.yaml'), "packages: ['packages/*', '" + selector + "', '!outside']");
      expect((await indexRepository(repoRoot)).packageCount).toBe(1);
    } finally { await rm(sibling, { recursive: true, force: true }); }
  });

  it('rejects a selector pointing to a real package outside the repository', async () => {
    const sibling = await mkdtemp(join(dirname(repoRoot), 'dkg-sibling-'));
    try {
      await write(join(sibling, 'package.json'), '{"name":"outside"}');
      await write(join(repoRoot, 'pnpm-workspace.yaml'), "packages: ['../" + basename(sibling) + "']");
      await expect(indexRepository(repoRoot)).rejects.toThrow('package selectors');
    } finally { await rm(sibling, { recursive: true, force: true }); }
  });

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'dkg-indexer-test-'));

    await write(
      join(repoRoot, 'pnpm-workspace.yaml'),
      'packages:\n  - "packages/*"\n',
    );

    await write(
      join(repoRoot, 'packages/app/package.json'),
      JSON.stringify({
        name: '@acme/app',
        version: '1.0.0',
      }, null, 2),
    );

    await write(
      join(repoRoot, 'packages/app/src/main.ts'),
      [
        'export function hello(name: string): string {',
        '  return `hello ${name}`;',
        '}',
        '',
      ].join('\n'),
    );

    await write(
      join(repoRoot, 'packages/app/src/util.js'),
      [
        'import "./main.js";',
        'export function add(a, b) {',
        '  return a + b;',
        '}',
        '',
      ].join('\n'),
    );

    await write(
      join(repoRoot, 'packages/app/src/tool.py'),
      [
        'class Worker(BaseWorker):',
        '    pass',
        '',
        'def process(item: str) -> str:',
        '    return item',
        '',
      ].join('\n'),
    );

    await write(
      join(repoRoot, 'packages/app/contracts/Test.sol'),
      [
        'pragma solidity ^0.8.0;',
        'contract Test {',
        '  event Done();',
        '  function run(uint256 x) public returns (uint256) {',
        '    emit Done();',
        '    return x;',
        '  }',
        '}',
        '',
      ].join('\n'),
    );

    await write(
      join(repoRoot, 'docs/guide.md'),
      '# Guide\nSee [Spec](./spec.md)\n',
    );
  });

  afterEach(async () => {
    if (repoRoot) {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('indexes TS/JS/Python/Solidity from workspace packages', async () => {
    const result = await indexRepository(repoRoot);

    expect(result.packageCount).toBe(1);
    expect(result.moduleCount).toBe(4);
    expect(result.functionCount).toBeGreaterThanOrEqual(3);
    expect(result.classCount).toBeGreaterThanOrEqual(1);
    expect(result.contractCount).toBe(1);

    const hasPythonClass = result.quads.some(
      q => q.predicate.endsWith('#name') && q.object.includes('"Worker"'),
    );
    expect(hasPythonClass).toBe(true);
  });

  it('resolves Python relative imports by leading-dot depth', async () => {
    await write(
      join(repoRoot, 'packages/app/src/sub/child.py'),
      [
        'from .sibling import helper',
        'from ..tool import process',
        '',
      ].join('\n'),
    );

    await write(
      join(repoRoot, 'packages/app/src/sub/sibling.py'),
      'def helper(): pass\n',
    );

    const result = await indexRepository(repoRoot);

    const childModule = result.quads.find(
      q => q.predicate.endsWith('path') && q.object.includes('sub/child.py'),
    );
    expect(childModule).toBeTruthy();

    const childSubject = childModule!.subject;
    const imports = result.quads.filter(
      q => q.predicate.endsWith('imports') && q.subject === childSubject,
    );

    const importedPaths = imports.map(q => q.object);

    const hasSiblingImport = importedPaths.some(o => o.includes('sub/sibling'));
    expect(hasSiblingImport).toBe(true);

    const hasParentImport = importedPaths.some(o => o.includes('src/tool'));
    expect(hasParentImport).toBe(true);
  });

  it('indexes non-code content when includeContent is enabled', async () => {
    const withoutContent = await indexRepository(repoRoot, { includeContent: false });
    const withContent = await indexRepository(repoRoot, { includeContent: true });

    expect(withContent.moduleCount).toBeGreaterThan(withoutContent.moduleCount);
    expect(withContent.quads.length).toBeGreaterThan(withoutContent.quads.length);

    const hasDocumentType = withContent.quads.some(
      q => q.object === 'https://ontology.dkg.io/devgraph#Document',
    );
    expect(hasDocumentType).toBe(true);

    const hasGuideTitle = withContent.quads.some(
      q => q.predicate.endsWith('#title') && q.object.includes('"Guide"'),
    );
    expect(hasGuideTitle).toBe(true);
  });
});

