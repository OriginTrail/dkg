import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdir, readFile, realpath, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { validateWritableQuads } from '../src/daemon/knowledge-asset-quad-validation.js';
import { indexSolidityBuildInfo } from '../src/indexer-solidity-ast.js';
import { indexRepository, sourceIdentity } from '../src/indexer.js';

// Intercept only the test build directory listing. All file reads, including
// the unreadable directory and compiler inputs, still hit the real store.
const listing = vi.hoisted(() => ({ directory: '', names: [] as string[], calls: 0 }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, readdir: (...args: Parameters<typeof fs.readdir>) => {
    if (args[0] !== listing.directory) return fs.readdir(...args);
    listing.calls++;
    return Promise.resolve([...listing.names]);
  } };
});

async function write(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, 'utf-8');
}

const DEVGRAPH = 'https://ontology.dkg.io/devgraph#';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

function typeOf(cls: string): string { return `${DEVGRAPH}${cls}`; }
function pred(p: string): string { return `${DEVGRAPH}${p}`; }

// A minimal hand-authored Hardhat build-info fixture. Keeps the test
// fully self-contained and deterministic — no dependency on a real solc
// run in the sandbox.
function buildInfoFixture() {
  return {
    id: 'fixture',
    _format: 'hh-sol-build-info-1',
    solcVersion: '0.8.20',
    solcLongVersion: '0.8.20+commit.a1b79de6',
    input: { language: 'Solidity', sources: {}, settings: {} },
    output: {
      contracts: {},
      sources: {
        'contracts/Token.sol': {
          id: 0,
          ast: {
            id: 1, nodeType: 'SourceUnit', absolutePath: 'contracts/Token.sol',
            license: 'MIT',
            nodes: [
              { id: 2, nodeType: 'PragmaDirective', literals: ['solidity', '^', '0.8', '.20'] },
              {
                id: 10, nodeType: 'ContractDefinition', name: 'Token',
                abstract: false, contractKind: 'contract',
                baseContracts: [],
                documentation: { id: 11, nodeType: 'StructuredDocumentation', text: '@title Token' },
                nodes: [
                  {
                    id: 20, nodeType: 'VariableDeclaration', name: 'totalSupply',
                    visibility: 'public', constant: false, mutability: 'mutable',
                    typeDescriptions: { typeString: 'uint256' },
                  },
                  {
                    id: 21, nodeType: 'VariableDeclaration', name: 'CAP',
                    visibility: 'public', constant: true, mutability: 'constant',
                    typeDescriptions: { typeString: 'uint256' },
                  },
                  {
                    id: 30, nodeType: 'EventDefinition', name: 'Transfer',
                    parameters: { parameters: [
                      { name: 'from', typeDescriptions: { typeString: 'address' } },
                      { name: 'to',   typeDescriptions: { typeString: 'address' } },
                      { name: 'val',  typeDescriptions: { typeString: 'uint256' } },
                    ]},
                  },
                  {
                    id: 31, nodeType: 'ErrorDefinition', name: 'NotOwner',
                    parameters: { parameters: [] },
                  },
                  {
                    id: 40, nodeType: 'ModifierDefinition', name: 'onlyOwner',
                    virtual: false,
                    parameters: { parameters: [] },
                  },
                  {
                    id: 50, nodeType: 'FunctionDefinition', name: 'transfer',
                    kind: 'function', visibility: 'public', stateMutability: 'nonpayable',
                    virtual: false,
                    parameters: { parameters: [
                      { name: 'to', typeDescriptions: { typeString: 'address' } },
                      { name: 'amount', typeDescriptions: { typeString: 'uint256' } },
                    ]},
                    returnParameters: { parameters: [
                      { name: '', typeDescriptions: { typeString: 'bool' } },
                    ]},
                    modifiers: [
                      { modifierName: { name: 'onlyOwner', referencedDeclaration: 40 } },
                    ],
                    body: {
                      id: 51, nodeType: 'Block',
                      statements: [
                        {
                          id: 52, nodeType: 'ExpressionStatement',
                          expression: {
                            nodeType: 'FunctionCall',
                            expression: { nodeType: 'Identifier', referencedDeclaration: 60 },
                          },
                        },
                        {
                          id: 53, nodeType: 'EmitStatement',
                          eventCall: { nodeType: 'FunctionCall', expression: { nodeType: 'Identifier', referencedDeclaration: 30 } },
                        },
                      ],
                    },
                    documentation: { text: '@notice Transfer tokens to `to`.' },
                  },
                  {
                    id: 60, nodeType: 'FunctionDefinition', name: '_debit',
                    kind: 'function', visibility: 'internal', stateMutability: 'nonpayable',
                    parameters: { parameters: [] },
                    returnParameters: { parameters: [] },
                    modifiers: [],
                    body: { id: 61, nodeType: 'Block', statements: [] },
                  },
                ],
              },
            ],
          },
        },
        // Dependency — should be skipped (not under `contracts/`).
        '@openzeppelin/contracts/Foo.sol': {
          id: 1,
          ast: {
            id: 100, nodeType: 'SourceUnit', absolutePath: '@openzeppelin/contracts/Foo.sol',
            nodes: [],
          },
        },
      },
    },
  };
}

function loadSelected(repoRoot: string, dir: string, paths = ['contracts/Token.sol']) {
  const owner = { dir, packageId: 'pkg:@acme/contracts', prefix: '' };
  return indexSolidityBuildInfo(repoRoot, [owner], new Map(paths.map(path => {
    const file = join(dir, path);
    return [file, sourceIdentity(repoRoot, file, owner)];
  })));
}

describe('indexSolidityBuildInfo', () => {
  let repoRoot = '';
  let pkgDir = '';

  beforeAll(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'dkg-sol-ast-test-'));
    pkgDir = join(repoRoot, 'packages/contracts-pkg');
    await write(
      join(pkgDir, 'artifacts/build-info/fixture.json'),
      JSON.stringify(buildInfoFixture()),
    );
  });

  afterAll(async () => {
    if (repoRoot) await rm(repoRoot, { recursive: true, force: true });
  });

  it('distinguishes compiler-local IDs and keeps hidden sources with fragment delimiters writable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-solidity-hidden-'));
    try {
      await write(join(root, 'package.json'), '{"name":"token"}');
      const hidden = 'contracts/.shared/a#b.sol';
      const caller = 'contracts/Token.sol';
      const excluded = 'contracts/ignore/Other.sol';
      await write(join(root, hidden), 'contract Child {}');
      await write(join(root, caller), 'contract Token {}');
      await write(join(root, 'contracts/ignore/package.json'), '{"name":"excluded"}');
      await write(join(root, excluded), 'contract Other {}');
      const { info } = crossFileBuild(excluded);
      const other = crossFileBuild(hidden).info;
      Reflect.deleteProperty(other.output.sources, caller);
      const artifact = (name: string) => join(root, 'artifacts/build-info/' + name + '.json');
      await write(artifact('caller'), JSON.stringify(info));
      await write(artifact('other'), JSON.stringify(other));
      const run = () => indexRepository(root, { solidityAst: true, legacyRootIds: true });
      const { quads } = await run();
      expect(quads.some(row => row.subject.includes('a%23b.sol/fn/_debit#60'))).toBe(true);
      expect(quads.filter(row => row.predicate === pred('calls'))).toEqual([]);
      expect(validateWritableQuads('index', quads)).toBeNull();
      await write(artifact('caller'), JSON.stringify(crossFileBuild(hidden).info));
      const linked = (await run()).quads;
      expect(linked.some(row => row.predicate === pred('calls') && row.object.includes('a%23b.sol/fn/_debit#60'))).toBe(true);
      expect(linked.some(row => row.predicate === pred('inherits') && row.object.includes('a#b.sol/contract/'))).toBe(true);
      expect(validateWritableQuads('index', linked)).toBeNull();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('keeps selected contract sources in a nested cache directory and links their calls', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-contract-cache-'));
    try {
      await write(join(root, 'pnpm-workspace.yaml'), "packages: ['packages/token']");
      const dir = join(root, 'packages/token');
      await write(join(dir, 'package.json'), '{"name":"token"}');
      await write(join(dir, 'contracts/cache/Token.sol'), 'contract Token {}');
      await write(join(dir, 'contracts/.shared/Local.sol'), 'contract Local {}');
      await write(join(dir, 'contracts/.deps/npm/lib/Vendor.sol'), 'contract Vendor {}');
      await write(join(dir, 'contracts/cache/other/package.json'), '{"name":"unselected"}');
      await write(join(dir, 'contracts/cache/other/Skip.sol'), 'contract Skip {}');
      const fixture = JSON.stringify(buildInfoFixture()).replaceAll('contracts/Token.sol', 'contracts/cache/Token.sol');
      await write(join(dir, 'artifacts/build-info/fixture.json'), fixture);
      const { quads } = await indexRepository(root, { solidityAst: true });
      expect(quads.some(row => row.predicate === pred('calls') && row.object.includes('/fn/_debit#60'))).toBe(true);
      expect(quads.some(row => row.subject.includes('Skip.sol'))).toBe(false);
      expect(quads.some(row => row.subject.includes('Local.sol'))).toBe(true);
      expect(quads.some(row => row.subject.includes('Vendor.sol'))).toBe(false);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('resolves calls through an individual contract symlink without scanning unrelated siblings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'file-solidity-'));
    try {
      const pkg = join(root, 'packages/token');
      await write(join(root, 'pnpm-workspace.yaml'), "packages: ['packages/*']");
      await write(join(pkg, 'package.json'), '{"name":"token"}');
      await write(join(pkg, 'contracts/Token.sol'), 'contract Token {}');
      await write(join(pkg, 'shared/Child.sol'), 'contract Child {}');
      await write(join(pkg, 'shared/Other.sol'), 'contract Other {}');
      const alias = 'contracts/Alias.sol';
      await symlink(join(pkg, 'shared/Child.sol'), join(pkg, alias), 'file');
      await symlink(join(pkg, 'shared/Child.sol'), join(pkg, 'contracts/Second.sol'), 'file');
      await write(join(pkg, 'artifacts/build-info/main.json'), JSON.stringify(crossFileBuild(alias).info));
      const { quads } = await indexRepository(root, { solidityAst: true });
      const file = 'packages/token/shared/Child.sol';
      expect(quads.filter(q => q.object === typeOf('CodeModule')).map(q => q.subject).sort())
        .toEqual(['file:packages/token/contracts/Token.sol', 'file:' + file]);
      expect(quads.filter(q => q.predicate === pred('calls')).map(q => q.object))
        .toEqual(['symbol:' + file + '/fn/_debit#60']);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('links compiled Solidity in a checked nested contracts directory alias', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nested-solidity-'));
    try {
      const pkg = join(root, 'packages/token');
      await write(join(root, 'pnpm-workspace.yaml'), "packages: ['packages/*']");
      await write(join(pkg, 'package.json'), '{"name":"token"}');
      await write(join(pkg, 'shared/Token.sol'), 'contract Token {}');
      await write(join(pkg, 'shared/Unrelated.ts'), 'export const other = true;');
      await mkdir(join(pkg, 'contracts'));
      await symlink(join(pkg, 'shared'), join(pkg, 'contracts/shared'), 'junction');
      await symlink(join(pkg, 'shared'), join(pkg, 'contracts/another'), 'junction');
      await symlink(join(pkg, 'contracts'), join(pkg, 'shared/back'), 'junction');
      await write(join(pkg, 'node_modules/vendor/Skip.sol'), 'contract Vendored {}');
      await symlink(join(pkg, 'node_modules/vendor'), join(pkg, 'contracts/vendor'), 'junction');
      await symlink(join(pkg, 'node_modules/vendor/Skip.sol'), join(pkg, 'contracts/Skip.sol'), 'file');
      const build = JSON.stringify(buildInfoFixture()).replaceAll('contracts/Token.sol', 'contracts/shared/Token.sol');
      await write(join(pkg, 'artifacts/build-info/alias.json'), build);
      const fallback = await indexRepository(root);
      expect(fallback.quads.some(row => row.subject.includes('shared/Token.sol'))).toBe(true);
      expect(fallback.quads.some(row => row.subject.includes('Skip.sol'))).toBe(false);
      expect(fallback.quads.some(row => row.subject.includes('Unrelated.ts'))).toBe(false);
      const { quads } = await indexRepository(root, { solidityAst: true });
      expect(quads.filter(row => row.object === typeOf('Contract')).map(row => row.subject))
        .toEqual([expect.stringContaining('packages/token/shared/Token.sol')]);
      expect(quads.some(row => row.object === typeOf('Event'))).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('emits Contract / Function / Event / Error / Modifier / StateVariable nodes', async () => {
    const result = await loadSelected(repoRoot, pkgDir);

    expect(result.byFile.size).toBe(1);
    expect(result.skippedDependencyCount).toBe(1);
    const quads = [...result.byFile.values()].flat();
    for (const [kind, count] of Object.entries({
      Contract: 1, Function: 2, Event: 1, Error: 1, Modifier: 1, StateVariable: 2,
    })) expect(quads.filter(q => q.object === typeOf(kind))).toHaveLength(count);
  });

  it('attaches visibility, stateMutability, docstring, constant flag', async () => {
    const { byFile } = await loadSelected(repoRoot, pkgDir);
    const quads = [...byFile.values()].flat();

    const hasQuad = (p: string, expectedSubstring: string): boolean =>
      quads.some(q => q.predicate === p && q.object.includes(expectedSubstring));

    const transfer = quads.filter(q => q.subject.endsWith('/fn/transfer#50'));
    expect(transfer.filter(q => q.predicate === pred('parameter')).map(q => q.object)).toEqual(['"address to, uint256 amount"']);
    expect(transfer.filter(q => q.predicate === pred('returnType')).map(q => q.object)).toEqual(['"bool"']);
    expect(hasQuad(pred('visibility'), '"public"')).toBe(true);
    expect(hasQuad(pred('stateMutability'), '"nonpayable"')).toBe(true);
    expect(hasQuad(pred('functionKind'), '"function"')).toBe(true);
    expect(hasQuad(pred('docstring'), 'Transfer tokens to')).toBe(true);
    expect(hasQuad(pred('isConstant'), '"true"')).toBe(true);   // CAP
    expect(hasQuad(pred('contractKind'), '"contract"')).toBe(true);
    expect(hasQuad(pred('license'), '"MIT"')).toBe(true);
  });

  it('resolves usesModifier, calls, and emits as cross-URI references', async () => {
    const { byFile } = await loadSelected(repoRoot, pkgDir);
    const quads = [...byFile.values()].flat();

    const modifierQuads  = quads.filter(q => q.predicate === pred('usesModifier'));
    const callQuads      = quads.filter(q => q.predicate === pred('calls'));
    const emitsQuads     = quads.filter(q => q.predicate === pred('emits'));

    // usesModifier should resolve to the Modifier's full URI, not a string literal.
    expect(modifierQuads.some(q => q.object.includes('/modifier/onlyOwner#40'))).toBe(true);
    // calls should resolve transfer → _debit.
    expect(callQuads.some(q => q.object.includes('/fn/_debit#60'))).toBe(true);
    // emits should resolve to the Transfer event URI.
    expect(emitsQuads.some(q => q.object.includes('/event/Transfer#30'))).toBe(true);
  });

  it('keeps the legacy emitsEvent string on the Contract for back-compat', async () => {
    const { byFile } = await loadSelected(repoRoot, pkgDir);
    const quads = [...byFile.values()].flat();
    const legacyEmit = quads.find(
      q => q.predicate === pred('emitsEvent') && q.object === '"Transfer"',
    );
    expect(legacyEmit).toBeDefined();
  });

  function crossFileBuild(nested: string, unselected?: string) {
    const source = 'contracts/Token.sol';
    const info = buildInfoFixture();
    const ast = info.output.sources[source].ast;
    const token = ast.nodes.find(n => n.nodeType === 'ContractDefinition')!;
    Object.assign(token, { baseContracts: [{ baseName: { name: 'Child', referencedDeclaration: 110 } }] });
    const members = 'nodes' in token ? token.nodes! : [];
    const debit = members.find(n => n.id === 60)!;
    Object.assign(debit, { parameters: { parameters: [{ name: 'amount', typeDescriptions: { typeString: 'uint256' } }] } });
    // Only the parent's artifact has the nested function definition.
    Object.assign(token, { nodes: members.filter(n => n.id !== 60) });
    // The excluded source deliberately collides with Token's symbol IDs.
    Object.assign(info.output.sources, {
      [nested]: { ast: { ...ast, absolutePath: nested, nodes: [{ ...token, name: 'Child',
        id: 110, baseContracts: [], nodes: [debit] }] } },
      ...(unselected && { [unselected]: { ast: { ...ast, absolutePath: unselected } } }),
    });
    return { info, ast, token, debit };
  }

  it.each([true, false])('remaps discarded aliases to verified definitions (verified first %s)', async first => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-same-build-'));
    try {
      const nested = 'contracts/Child.sol';
      const alias = 'contracts/alias/Child.sol';
      const { info, ast, token, debit } = crossFileBuild(alias);
      Object.assign(info.output.sources, {
        [nested]: { ast: { ...ast, absolutePath: nested, nodes: [{ ...token, name: 'Child', id: 210,
          baseContracts: [], nodes: [{ ...debit, id: 160 }] }] } },
      });
      await write(join(root, nested), 'contract Child {}');
      if (first) info.output.sources = Object.fromEntries(Object.entries(info.output.sources).reverse()) as typeof info.output.sources;
      await write(join(root, 'artifacts/build-info/input.json'), JSON.stringify({
        ...info, input: { sources: { [nested]: { content: 'contract Child {}' } } },
      }));
      const owner = { dir: root, packageId: 'pkg:own', prefix: '' };
      const sources = new Map(['contracts/Token.sol', nested].map(path => {
        const file = join(root, path);
        return [file, sourceIdentity(root, file, owner)] as const;
      }));
      const { byFile } = await indexSolidityBuildInfo(root, [owner], sources,
        path => path === join(root, alias) ? join(root, nested) : path);
      const target = byFile.get(join(root, 'contracts/Token.sol'))!.find(q => q.predicate === pred('calls'))!.object;
      expect(target).toBe('symbol:contracts/Child.sol/fn/_debit#160');
      expect(byFile.get(join(root, nested))!.some(q => q.subject === target && q.object === typeOf('Function'))).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('ignores nested links outside the checkout without missing local contracts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-external-link-'));
    try {
      const root = join(dir, 'repo');
      await write(join(root, 'package.json'), '{"name":"app"}');
      await write(join(root, 'contracts/Token.sol'), 'contract Token {}');
      await write(join(dir, 'README.md'), '# External');
      await write(join(dir, 'Other.sol'), 'contract Other {}');
      for (const file of ['README.md', 'Other.sol']) await symlink(join(dir, file), join(root, 'contracts', file), 'file');
      const { quads, contractCount } = await indexRepository(root);
      expect(contractCount).toBe(1);
      expect(quads.some(q => q.subject.endsWith('/contracts/Token.sol'))).toBe(true);
      expect(JSON.stringify(quads)).not.toContain('Other.sol');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  async function nestedBuild(root: string, artifact: 'parent' | 'competing' | 'removed' | 'ambiguous') {
    const child = 'contracts/nested';
    const source = 'contracts/Token.sol';
    const nested = child + '/' + source;
    const sibling = 'contracts/Sibling.sol';
    await write(join(root, sibling), 'contract Sibling {}');
    const unselected = 'contracts/ignore/contracts/Other.sol';
    await write(join(root, 'package.json'), '{"name":"parent"}');
    await write(join(root, 'pnpm-workspace.yaml'), "packages: ['.', 'contracts/nested']");
    await write(join(root, child, 'package.json'), '{"name":"child"}');
    await write(join(root, 'contracts/ignore/package.json'), '{"name":"ignore"}');
    await write(join(root, source), 'contract Token {}');
    await write(join(root, nested), 'contract Child {}');
    await write(join(root, unselected), 'contract Other {}');
    await write(join(root, 'contracts/Fresh.sol'), 'contract Fresh {}');
    const { info, ast, token, debit } = crossFileBuild(nested, unselected);
    // Keep the caller's original references but move the inherited declarations
    // into Child. Its independent build assigns different declaration ids.
    const members = 'nodes' in token ? token.nodes! : [];
    const inherited = members.filter(n => n.id === 30 || n.id === 40);
    Object.assign(token, { nodes: members.filter(n => !inherited.includes(n)) });
    const childAst = (info.output.sources as Record<string, { ast: typeof ast }>)[nested].ast;
    Object.assign(childAst.nodes[0], { nodes: [debit, ...inherited] });
    for (const filename of ['a.json', 'b.json'])
      await write(join(root, 'artifacts/build-info', filename), JSON.stringify(info));
    if (artifact !== 'parent') {
      const overload = { ...debit, id: 60, parameters: { parameters: [{ typeDescriptions: { typeString: 'address' } }] } };
      const renamed = { ...debit, id: 160,
        parameters: { parameters: [{ name: 'value', typeDescriptions: { typeString: 'uint256' } }] } };
      const nodes = artifact === 'competing' ? [overload, renamed] : [overload];
      if (artifact === 'ambiguous') nodes.push(renamed, { ...renamed, id: 161 });
      nodes.push(...inherited.map(n => ({ ...n, id: n.id + 100 })));
      const own = { ...ast, absolutePath: source, nodes: [
        { ...token, name: 'SiblingContract', id: 310, baseContracts: [], nodes: [{ ...debit, id: 260 }] },
        { ...token, name: 'Child', id: 210, baseContracts: [], nodes },
      ] };
      await write(join(root, child, 'artifacts/build-info/own.json'), JSON.stringify({ output: { sources: { [source]: { ast: own } } } }));
    }
    const independent = buildInfoFixture();
    Object.assign(independent.output, { sources: {
      [sibling]: { ast: { ...ast, absolutePath: sibling, nodes: [
        { ...token, id: 110, name: 'Sibling', baseContracts: [], nodes: [] },
      ] } },
    } });
    await write(join(root, 'artifacts/build-info/c.json'), JSON.stringify(independent));
    return { child, source, nested, sibling, unselected, info };
  }

  it('indexes compiler output for the repository IInitializable interface through the standalone CLI path', async () => {
    // Single-source projection from packages/evm-module Hardhat build-info
    // 1f420b530b1f6c51562a12f686d69a01. Preserve solc's original AST and IDs.
    const root = await mkdtemp(join(tmpdir(), 'dkg-hardhat-real-'));
    try {
      const info = await readFile(new URL('./fixtures/indexer-hardhat-initializable.json', import.meta.url), 'utf8');
      const source = 'contracts/interfaces/IInitializable.sol';
      await write(join(root, 'package.json'), '{"name":"root"}');
      await write(join(root, source), JSON.parse(info).input.sources[source].content);
      await write(join(root, 'artifacts/build-info/build.json'), info);
      const { Command } = await import('commander');
      const { registerIndexCommand } = await import('../src/commands/index-command.js');
      const command = new Command();
      registerIndexCommand(command);
      const out = join(root, 'out.json');
      await command.parseAsync(['index', root, '--solidity-ast', '--output', out], { from: 'user' });
      const quads = JSON.parse(await readFile(out, 'utf8')) as Awaited<ReturnType<typeof indexRepository>>['quads'];
      expect(quads.some(q => q.subject.endsWith('/fn/initialize#8683') && q.object === typeOf('Function'))).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each([false, true])('uses the lexical build winner after an unreadable entry (reversed listing %s)', async reverse => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-ordered-builds-'));
    try {
      const source = 'contracts/Token.sol';
      const artifacts = join(root, 'artifacts/build-info');
      await write(join(root, 'package.json'), '{"name":"root"}');
      await write(join(root, source), 'contract RegexFallback {}');
      // A directory is unreadable as JSON, including for privileged CI users.
      await mkdir(join(artifacts, '0.json'), { recursive: true });
      const entries = [['a.json', 1000], ['z.json', 2000]] as const;
      for (const [file, offset] of reverse ? [...entries].reverse() : entries) {
        await write(join(artifacts, file), JSON.stringify(buildInfoFixture(), (key, value) =>
          key === 'id' || key === 'referencedDeclaration' ? value + offset : value));
      }
      listing.directory = await realpath(artifacts);
      listing.calls = 0;
      listing.names = reverse ? ['0.json', 'z.json', 'a.json'] : ['0.json', 'a.json', 'z.json'];
      const { quads } = await indexRepository(root, { solidityAst: true });
      expect(listing.calls).toBeGreaterThan(0);
      const winner = quads.find(q => q.subject.endsWith('/fn/_debit#1060'));
      expect(winner).toBeDefined();
      expect(quads.some(q => q.predicate === pred('calls') && q.object === winner!.subject)).toBe(true);
      expect(quads.some(q => q.subject.endsWith('/fn/_debit#2060'))).toBe(false);
      expect(quads.some(q => q.predicate === pred('license'))).toBe(true);
    } finally {
      listing.directory = '';
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])('ranks fresh compiler inputs with child first %s', async childFirst => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-compiler-order-'));
    try {
      const { child, source, nested, info } = await nestedBuild(root, 'competing');
      const parentOwner = { dir: root, packageId: 'pkg:parent', prefix: '' };
      const childOwner = { dir: join(root, child), packageId: 'pkg:child', prefix: '' };
      const parentFile = join(root, source);
      const childFile = join(root, nested);
      const sources = new Map([[parentFile, sourceIdentity(root, parentFile, parentOwner)],
        [childFile, sourceIdentity(root, childFile, childOwner)]]);
      const order = childFirst ? [childOwner, parentOwner] : [parentOwner, childOwner];
      const calls = async () => (await indexSolidityBuildInfo(root, order, sources)).byFile.get(parentFile)!
        .filter(q => q.predicate === pred('calls')).map(q => q.object);
      expect(await calls()).toEqual(['symbol:' + nested + '/fn/_debit#160']);
      const file = join(root, child, 'artifacts/build-info/own.json');
      const own = JSON.parse(await (await import('node:fs/promises')).readFile(file, 'utf8'));
      const stale = { input: { sources: { [source]: { content: 'contract Stale {}' } } } };
      await write(file, JSON.stringify({ ...own, ...stale }));
      expect(await calls()).toEqual(['symbol:' + nested + '/fn/_debit#60']);
      await write(file, JSON.stringify(own));
      const verified = { ...info, input: { sources: { [nested]: { content: 'contract Child {}' } } } };
      const parentBuild = join(root, 'artifacts/build-info/a.json');
      await write(parentBuild, JSON.stringify(verified));
      expect(await calls()).toEqual(['symbol:' + nested + '/fn/_debit#60']);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each([
    { solidityAst: false, artifact: 'parent', contracts: 4, target: null },
    { solidityAst: true, artifact: 'parent', contracts: 4, target: 60 },
    { solidityAst: true, artifact: 'competing', contracts: 5, target: 160 },
    { solidityAst: true, artifact: 'removed', contracts: 5, target: null },
    { solidityAst: true, artifact: 'ambiguous', contracts: 5, target: null },
  ] as const)('keeps ownership with $artifact artifacts (AST $solidityAst)', async ({ solidityAst, artifact, contracts, target }) => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-nested-ast-'));
    try {
      const { source, nested, sibling, unselected } = await nestedBuild(root, artifact);
      const result = await indexRepository(root, { solidityAst });
      expect(result.contractCount).toBe(contracts);
      expect(result.moduleCount).toBe(4);
      const owners = result.quads.filter(q => q.subject.startsWith('file:') && q.predicate === pred('containedIn'));
      const parent = result.quads.find(q => q.object === typeOf('Package') && q.subject !== 'pkg:child')!.subject;
      const prefix = parent.slice(4) + '/';
      expect(owners.map(q => [q.subject, q.object]).sort()).toEqual([
        ['file:' + prefix + 'contracts/Fresh.sol', parent], ['file:' + prefix + sibling, parent],
        ['file:' + prefix + source, parent], ['file:' + nested, 'pkg:child'],
      ]);
      expect(result.quads.some(q => q.object === typeOf('StateVariable'))).toBe(solidityAst);
      if (solidityAst) {
        const targets = (relation: string) => result.quads.filter(q => q.predicate === pred(relation)).map(q => q.object);
        const callee = 'symbol:' + nested + '/fn/_debit#' + (target ?? 60);
        expect(result.quads.filter(q => q.predicate === pred('calls')).map(q => [q.subject, q.object]))
          .toEqual(target === null ? [] : [['symbol:' + prefix + source + '/fn/transfer#50', callee]]);
        expect(result.quads.filter(q => q.subject === callee && q.object === typeOf('Function'))).toHaveLength(1);
        if (artifact === 'ambiguous') {
          for (const id of [160, 161]) expect(result.quads.some(q =>
            q.subject === 'symbol:' + nested + '/fn/_debit#' + id && q.object === typeOf('Function'))).toBe(true);
        }
        expect(targets('inherits')).toEqual(['symbol:' + nested + '/contract/Child']);
        const offset = artifact === 'parent' ? 0 : 100;
        for (const [relation, suffix, type] of [
          ['usesModifier', '/modifier/onlyOwner#' + (40 + offset), 'Modifier'],
          ['emits', '/event/Transfer#' + (30 + offset), 'Event'],
        ]) {
          const member = 'symbol:' + nested + suffix;
          expect(targets(relation)).toEqual([member]);
          expect(result.quads.filter(q => q.subject === member && q.object === typeOf(type))).toHaveLength(1);
        }
        expect(JSON.stringify(result.quads)).not.toContain(unselected);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each([false, true])('finds exactly one root module through a checked hidden contracts alias (AST %s)', async solidityAst => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-root-alias-'));
    try {
      await write(join(root, 'package.json'), '{"name":"root"}');
      await write(join(root, '.sol/Token.sol'), 'contract Token {}');
      await symlink(join(root, '.sol'), join(root, 'contracts'), 'junction');
      await write(join(root, 'unselected/package.json'), '{"name":"unselected"}');
      await write(join(root, 'unselected/src/sibling.ts'), 'export const sibling = true;');
      await symlink(join(root, 'unselected/src'), join(root, 'src'), 'junction');
      await write(join(root, 'artifacts/build-info/token.json'), JSON.stringify(buildInfoFixture()));
      const { quads } = await indexRepository(root, { solidityAst });
      const prefix = quads.find(q => q.object === typeOf('Package'))!.subject.slice(4) + '/';
      expect(quads.filter(q => q.object === typeOf('CodeModule')).map(q => q.subject)).toEqual(['file:' + prefix + '.sol/Token.sol']);
      expect(JSON.stringify(quads)).not.toContain('sibling.ts');
      if (solidityAst) expect(quads.filter(q => q.predicate === pred('calls')).map(q => q.object))
        .toContain('symbol:' + prefix + '.sol/Token.sol/fn/_debit#60');
      if (solidityAst) {
        const legacy = await indexRepository(root, { solidityAst, legacyRootIds: true });
        const callee = 'symbol:contracts/Token.sol/fn/_debit#60';
        expect(legacy.quads.filter(q => q.object === typeOf('CodeModule')).map(q => q.subject)).toEqual(['file:contracts/Token.sol']);
        expect(legacy.quads.filter(q => q.subject === callee && q.object === typeOf('Function'))).toHaveLength(1);
        expect(legacy.quads.filter(q => q.predicate === pred('calls')).map(q => q.object)).toContain(callee);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('keeps function IDs and cross-file targets stable when equivalent non-owner packages swap order', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-build-tie-'));
    const pkg = (name: string) => ({ dir: join(root, name), packageId: 'pkg:' + name, prefix: '' });
    const [alpha, beta, owner] = [pkg('alpha'), pkg('beta'), pkg('owner')] as const;
    const caller = 'contracts/Token.sol';
    const callee = 'contracts/Child.sol';
    try {
      const sources = new Map([caller, callee].map(path => {
        const file = join(owner.dir, path);
        return [file, sourceIdentity(root, file, owner)] as const;
      }));
      await write(join(owner.dir, caller), 'contract Token {}');
      await write(join(owner.dir, callee), 'contract Child {}');
      const { info } = crossFileBuild(callee);
      const input = { sources: { [caller]: { content: 'contract Token {}' }, [callee]: { content: 'contract Child {}' } } };
      for (const compiler of [alpha, beta]) {
        const offset = compiler === alpha ? 0 : 1000;
        await write(join(compiler.dir, 'artifacts/build-info/a.json'), JSON.stringify({ input, output: info.output },
          (key, value) => key === 'id' || key === 'referencedDeclaration' ? value + offset : value));
        await symlink(join(owner.dir, 'contracts'), join(compiler.dir, 'contracts'), 'junction');
      }
      const canonical = (file: string) => file.replace(alpha.dir, owner.dir).replace(beta.dir, owner.dir);
      for (const packages of [[alpha, beta, owner], [beta, alpha, owner]]) {
        const { byFile } = await indexSolidityBuildInfo(root, packages, sources, canonical);
        const target = 'symbol:owner/contracts/Child.sol/fn/_debit#60';
        expect(byFile.get(join(owner.dir, caller))!.filter(q => q.predicate === pred('calls'))
          .map(q => [q.subject, q.object])).toEqual([['symbol:owner/contracts/Token.sol/fn/transfer#50', target]]);
        expect(byFile.get(join(owner.dir, callee))!.some(q => q.subject === target)).toBe(true);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each([true, false])('keeps verified parent edges over stale owner dependencies (owner first %s)', async first => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-stale-owner-'));
    try {
      const parent = { dir: root, packageId: 'pkg:parent', prefix: '' };
      const child = { dir: join(root, 'contracts/child'), packageId: 'pkg:child', prefix: '' };
      const caller = 'contracts/Token.sol';
      const callee = 'contracts/Child.sol';
      const sources = new Map([caller, callee].map(path => {
        const file = join(child.dir, path);
        return [file, sourceIdentity(root, file, child)] as const;
      }));
      await write(join(child.dir, caller), 'contract Token {}');
      await write(join(child.dir, callee), 'contract Child {}');
      for (const owner of [parent, child]) {
        const prefix = owner === parent ? 'contracts/child/' : '';
        const { info } = crossFileBuild(callee);
        const output = Object.fromEntries(Object.entries(info.output.sources).map(([key, { ast }]) =>
          [prefix + key, { ast: { ...ast, absolutePath: prefix + key } }]));
        const input = { sources: { [prefix + caller]: { content: 'contract Token {}' },
          [prefix + callee]: { content: owner === parent ? 'contract Child {}' : 'contract Old {}' } } };
        const offset = owner === parent ? 0 : 1000;
        await write(join(owner.dir, 'artifacts/build-info/a.json'), JSON.stringify({ input, output: { sources: output } },
          (key, value) => key === 'id' || key === 'referencedDeclaration' ? value + offset : value));
      }
      const result = await indexSolidityBuildInfo(root, first ? [child, parent] : [parent, child], sources);
      const target = 'symbol:contracts/child/contracts/Child.sol/fn/_debit#60';
      expect(result.byFile.get(join(child.dir, caller))!.filter(q => q.predicate === pred('calls'))
        .map(q => [q.subject, q.object])).toEqual([['symbol:contracts/child/contracts/Token.sol/fn/transfer#50', target]]);
      expect(result.byFile.get(join(child.dir, callee))!.some(q => q.subject === target)).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(['a', 'z'].flatMap(stale => [true, false].map(inputs => ({ stale, inputs }))))(
    'prefers current inheritance over stale local edges (stale $stale, current input $inputs)', async ({ stale, inputs }) => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-current-base-'));
    const file = (name: string) => 'contracts/' + name + '.sol';
    const member = (id: number, name: string, calls: number[] = []) => ({
      nodeType: 'FunctionDefinition', id, name, kind: 'function', parameters: { parameters: [] },
      returnParameters: { parameters: [] }, body: { nodeType: 'Block', statements: calls.map(referencedDeclaration => ({
        nodeType: 'FunctionCall', expression: { nodeType: 'Identifier', referencedDeclaration },
      })) },
    });
    const unit = (id: number, name: string, nodes: ReturnType<typeof member>[], base?: number) => ({
      ast: { nodeType: 'SourceUnit', absolutePath: file(name), nodes: [{ nodeType: 'ContractDefinition',
        id, name, contractKind: 'contract', nodes, baseContracts: base ? [{ baseName: { name: 'Base', referencedDeclaration: base } }] : [] }] },
    });
    try {
      await write(join(root, 'package.json'), '{"name":"root"}');
      const sources = {
        [file('Child')]: { content: 'contract Child is Base { function run() public { f(); g(); } }' },
        [file('Base')]: { content: inputs ? 'contract Base is Vendor {}' : 'contract Base is New {}' },
        [file('New')]: { content: 'contract New { function f() public {} function g() public {} }' },
        [file('Local')]: { content: 'contract Local { function f() public {} function g() public {} }' },
      };
      for (const [path, { content }] of Object.entries(sources)) await write(join(root, path), content);
      for (const key of [stale, 'm']) {
        const old = key === stale;
        const input = old ? { ...sources, [file('Base')]: { content: 'contract Base is Local {}' } } : sources;
        const output = { [file('Child')]: unit(10, 'Child', [member(11, 'run', old ? [31, 32] : [41, 42])], 20),
          [file('Base')]: unit(20, 'Base', []), [file('Local')]: unit(30, 'Local', [member(31, 'f'), member(32, 'g')]) };
        const currentTarget = inputs ? {} : { [file('New')]: unit(40, 'New', [member(41, 'f'), member(42, 'g')]) };
        await write(join(root, 'artifacts/build-info', key + '.json'), JSON.stringify({
          input: old || inputs ? { sources: input } : undefined,
          output: { sources: { ...output, ...currentTarget } },
        }));
      }
      const { quads } = await indexRepository(root, { solidityAst: true });
      expect(quads.filter(q => q.predicate === pred('inherits')).map(q => q.object))
        .toEqual([expect.stringMatching(/Base[.]sol\/contract\/Base$/)]);
      const calls = quads.filter(q => q.predicate === pred('calls')).map(q => q.object).sort();
      expect(calls).toEqual(inputs ? [] : [
        expect.stringMatching(/New[.]sol\/fn\/f#41$/), expect.stringMatching(/New[.]sol\/fn\/g#42$/),
      ]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(['a', 'z'])('prefers a build with a current callee when stale output sorts at %s', async stale => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-current-callee-'));
    try {
      const caller = 'contracts/Token.sol';
      const callee = 'contracts/Child.sol';
      await write(join(root, 'package.json'), '{"name":"root"}');
      await write(join(root, caller), 'contract Token {}');
      await write(join(root, callee), 'contract Child {}');
      const { info } = crossFileBuild(callee);
      for (const file of [stale, 'm']) {
        const sources = { [caller]: { content: 'contract Token {}' },
          [callee]: { content: file === stale ? 'contract Old {}' : 'contract Child {}' } };
        const offset = file === stale ? 1000 : 0;
        await write(join(root, 'artifacts/build-info', file + '.json'), JSON.stringify({ ...info, input: { sources } },
          (key, value) => key === 'id' || key === 'referencedDeclaration' ? value + offset : value));
      }
      const { quads } = await indexRepository(root, { solidityAst: true });
      const prefix = 'symbol:' + quads.find(q => q.object === typeOf('Package'))!.subject.slice(4);
      const target = prefix + '/contracts/Child.sol/fn/_debit#60';
      expect(quads.filter(q => q.predicate === pred('calls')).map(q => [q.subject, q.object]))
        .toEqual([[prefix + '/contracts/Token.sol/fn/transfer#50', target]]);
      expect(quads.some(q => q.subject === target && q.object === typeOf('Function'))).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('uses a verified AST through a contracts alias and detects subsequent edits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-linked-sol-'));
    try {
      const pkg = join(root, 'packages/token');
      await write(join(root, 'pnpm-workspace.yaml'), "packages: ['packages/*']");
      await write(join(pkg, 'package.json'), '{"name":"token"}');
      const source = join(pkg, 'sources/Token.sol');
      await write(source, 'contract Token {}');
      await symlink(join(pkg, 'sources'), join(pkg, 'contracts'), 'junction');
      const info = buildInfoFixture();
      Object.assign(info.input.sources, { 'contracts/Token.sol': { content: 'contract Token {}' } });
      await write(join(pkg, 'artifacts/build-info/linked.json'), JSON.stringify(info));
      const { quads } = await indexRepository(root, { solidityAst: true });
      const path = 'packages/token/sources/Token.sol';
      expect(quads.filter(q => q.object === typeOf('CodeModule')).map(q => q.subject)).toEqual(['file:' + path]);
      expect(quads.filter(q => q.predicate === pred('calls')).map(q => q.object)).toContain('symbol:' + path + '/fn/_debit#60');
      await write(source, 'contract Current {}');
      const changed = await indexRepository(root, { solidityAst: true });
      expect(changed.quads.filter(q => q.object === typeOf('Contract')).map(q => q.subject))
        .toEqual(['symbol:' + path + '/contract/Current']);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('falls back to the current source when every build is stale', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-stale-sol-'));
    try {
      await write(join(dir, 'package.json'), '{}');
      await write(join(dir, 'contracts/Token.sol'), 'contract Current {}');
      const info = buildInfoFixture();
      Object.assign(info.input.sources, { 'contracts/Token.sol': { content: 'contract Token {}' } });
      await write(join(dir, 'artifacts/build-info/old.json'), JSON.stringify(info));
      const { quads } = await indexRepository(dir, { solidityAst: true });
      expect(quads.filter(q => q.object === typeOf('Contract')).map(q => q.subject))
        .toEqual([expect.stringMatching(/contract\/Current$/)]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each(['contracts/Mismatched.sol', 'contracts/../contracts/Token.sol', 'contracts/./Token.sol', 'contracts/dir\\Token.sol'])(
    'rejects compiler path %s without consuming the real Solidity source', async absolutePath => {
      const root = await mkdtemp(join(tmpdir(), 'dkg-path-ast-'));
      try {
        await write(join(root, 'package.json'), '{"name":"owner"}');
        await write(join(root, 'contracts/Token.sol'), 'contract FallbackOnly {}');
        const info = buildInfoFixture();
        const ast = info.output.sources['contracts/Token.sol'].ast;
        const key = absolutePath;
        const mismatch = key === 'contracts/Mismatched.sol';
        if (mismatch) await write(join(root, key), 'contract OtherFallback {}');
        const path = absolutePath === 'contracts/Mismatched.sol' ? ast.absolutePath : absolutePath;
        Object.assign(info.output, { sources: { [key]: { ast: { ...ast, absolutePath: path } } } });
        await write(join(root, 'artifacts/build-info/source.json'), JSON.stringify(info));
        const result = await indexRepository(root, { solidityAst: true });
        expect(result.moduleCount).toBe(mismatch ? 2 : 1);
        if (mismatch) expect(result.quads.some(q => q.subject.endsWith('/Mismatched.sol/contract/OtherFallback'))).toBe(true);
        expect(result.quads.filter(q => q.object === typeOf('Contract') && q.subject.includes('/Token.sol/')).map(q => q.subject))
          .toEqual([expect.stringMatching(/^symbol:\.\/[0-9a-f]{64}\/contracts\/Token.sol\/contract\/FallbackOnly$/)]);
        expect(result.quads.some(q => q.object === typeOf('StateVariable'))).toBe(false);
      } finally { await rm(root, { recursive: true, force: true }); }
    },
  );

  it('scopes standalone AST references and regex definitions to the same owner without exposing local paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-index-root-'));
    try {
      await write(join(root, 'package.json'), '{"private":true}');
      await write(join(root, 'contracts/Token.sol'), 'contract Token {}');
      await write(join(root, 'artifacts/build-info/fixture.json'), JSON.stringify(buildInfoFixture()));
      for (const solidityAst of [true, false]) {
        await rm(join(root, 'pnpm-workspace.yaml'), { force: true });
        const { quads } = await indexRepository(root, { solidityAst });
        await write(join(root, 'packages/child/package.json'), '{"name":"child"}');
        await write(join(root, 'pnpm-workspace.yaml'), "packages: ['.', 'packages/*']");
        const expanded = await indexRepository(root, { solidityAst });
        expect(expanded.quads).toEqual(expect.arrayContaining(quads));
        const owner = quads.find(q => q.object === typeOf('Package'))!.subject;
        const path = owner.slice(4) + '/contracts/Token.sol';
        expect(quads.filter(q => q.subject === 'file:' + path && q.predicate === pred('containedIn')).map(q => q.object)).toEqual([owner]);
        expect(quads.some(q => q.subject === 'symbol:' + path + '/contract/Token')).toBe(true);
        if (solidityAst) {
          expect(quads.filter(q => q.predicate === pred('calls')).map(q => q.object)).toEqual(['symbol:' + path + '/fn/_debit#60']);
        }
        expect(JSON.stringify(quads)).not.toContain(root);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each([false, true, 'parameter type', 'parameter name', 'declaration name'])(
    'isolates malformed sources before selecting compiler output (case %s)', async reverse => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-bad-ast-'));
    try {
      const source = 'contracts/Token.sol';
      const info = buildInfoFixture();
      const ast = info.output.sources[source].ast;
      const paths = ['contracts/First.sol', 'contracts/Broken.sol', 'contracts/Last.sol'];
      await write(join(root, 'package.json'), '{"name":"root"}');
      await write(join(root, 'pnpm-workspace.yaml'), "packages: ['.', 'packages/*']");
      await write(join(root, 'packages/other/package.json'), '{"name":"other"}');
      await write(join(root, 'packages/other', source), 'contract Other {}');
      await write(join(root, 'packages/other/artifacts/build-info/good.json'), JSON.stringify(info));
      for (const path of paths) await write(join(root, path), 'contract FallbackOnly {}');
      const sources = Object.fromEntries((reverse ? paths.reverse() : paths).map(path => {
        const offset = path.includes('First') ? 1000 : path.includes('Broken') ? 2000 : 3000;
        const unit = JSON.parse(JSON.stringify(ast, (key, value) =>
          key === 'id' || key === 'referencedDeclaration' ? value + offset : value));
        unit.absolutePath = path;
        const contract = unit.nodes.find((node: { nodeType: string }) => node.nodeType === 'ContractDefinition');
        // Fail only after the contract, its members and their references were staged.
        if (offset === 2000 && typeof reverse === 'string') {
          contract.nodes.push({ nodeType: 'EventDefinition', id: 2801, name: reverse === 'declaration name' ? [] : 'Test',
            parameters: { parameters: [{ name: reverse === 'parameter name' ? [] : 'amount',
              typeDescriptions: { typeString: reverse === 'parameter type' ? {} : 'uint256' } }] } });
        } else if (offset === 2000) contract.nodes.push({ nodeType: 'ModifierDefinition', name: 'missingId' });
        else contract.baseContracts = [{ baseName: { name: 'MissingBase', referencedDeclaration: 2010 } }];
        return [path, { ast: unit }];
      }));
      await write(join(root, 'artifacts/build-info/bad.json'), JSON.stringify({ output: { sources } }));
      const result = await indexRepository(root, { solidityAst: true });
      expect(result.moduleCount).toBe(4);
      const contracts = result.quads.filter(q => q.object === typeOf('Contract')).map(q => q.subject);
      expect(contracts).toHaveLength(4);
      expect(contracts.filter(id => id.endsWith('/contract/Token'))).toHaveLength(3);
      expect(contracts.some(id => id.endsWith('/Broken.sol/contract/FallbackOnly'))).toBe(true);
      expect(result.quads.filter(q => q.predicate === pred('license'))).toHaveLength(3);
      const calls = result.quads.filter(q => q.predicate === pred('calls'));
      expect(calls).toHaveLength(3);
      expect(calls.some(q => q.object.endsWith('First.sol/fn/_debit#1060'))).toBe(true);
      expect(calls.some(q => q.object.endsWith('Last.sol/fn/_debit#3060'))).toBe(true);
      expect(result.quads.filter(q => q.predicate === pred('inherits')).map(q => q.object))
        .toEqual(['"MissingBase"', '"MissingBase"']);
      expect(result.quads.some(q => q.subject.includes('Broken.sol/fn/') || q.object.includes('Broken.sol/contract/Token'))).toBe(false);
      // Supply an eligible target for a leaked compiler-local declaration.
      // The caller still has no valid reference in its own build.
      const alternate = JSON.parse(JSON.stringify(ast, (key, value) =>
        key === 'id' || key === 'referencedDeclaration' ? value + 4000 : value));
      alternate.absolutePath = 'contracts/Broken.sol';
      await write(join(root, 'artifacts/build-info/alternate.json'), JSON.stringify({
        output: { sources: { 'contracts/Broken.sol': { ast: alternate } } },
      }));
      const rebuilt = await indexRepository(root, { solidityAst: true });
      expect(rebuilt.quads.some(q => q.subject.endsWith('Broken.sol/contract/Token') && q.object === typeOf('Contract'))).toBe(true);
      expect(rebuilt.quads.some(q => q.subject.endsWith('Broken.sol/fn/_debit#4060'))).toBe(true);
      expect(rebuilt.quads.filter(q => q.predicate === pred('inherits') && q.subject.includes('First.sol/'))
        .map(q => q.object)).toEqual(['"MissingBase"']);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('links both a base constructor and an ordinary modifier to the selected declarations', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-ctor-'));
    try {
      const info = buildInfoFixture();
      const ast = info.output.sources['contracts/Token.sol'].ast;
      const base = { id: 110, nodeType: 'ContractDefinition', name: 'Base', nodes: [] };
      const constructor = { id: 111, nodeType: 'FunctionDefinition', kind: 'constructor', name: '',
        modifiers: [
          { kind: 'baseConstructorSpecifier', modifierName: { name: 'Base', referencedDeclaration: 110 } },
          { kind: 'modifierInvocation', modifierName: { name: 'onlyOwner', referencedDeclaration: 40 } },
        ] };
      const contract = ast.nodes.find(node => node.nodeType === 'ContractDefinition')!;
      Object.assign(contract, { nodes: [...contract.nodes!, constructor] });
      Object.assign(ast, { nodes: [base, ...ast.nodes] });
      await write(join(root, 'artifacts/build-info/fixture.json'), JSON.stringify(info));
      const { byFile } = await loadSelected(root, root);
      const quads = [...byFile.values()].flat();
      const links = quads.filter(q => q.subject.endsWith('#111') && q.predicate === pred('usesModifier'));
      expect(links.map(q => q.object)).toEqual([
        'symbol:contracts/Token.sol/contract/Base', 'symbol:contracts/Token.sol/modifier/onlyOwner#40',
      ]);
      for (const link of links) expect(quads.some(q => q.subject === link.object)).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('rejects a compiler path with a backslash even when selected', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-path-ast-direct-'));
    try {
      const info = buildInfoFixture();
      const ast = info.output.sources['contracts/Token.sol'].ast;
      const absolutePath = 'contracts/dir\\Token.sol';
      Object.assign(info.output.sources, { [absolutePath]: { ast: { ...ast, absolutePath } } });
      await write(join(root, 'artifacts/build-info/test.json'), JSON.stringify(info));
      const result = await loadSelected(root, root, ['contracts/Token.sol', absolutePath]);
      expect([...result.byFile.keys()]).toEqual([join(root, 'contracts/Token.sol')]);
      expect([...result.byFile.values()].flat().filter(q => q.object === typeOf('Contract'))).toHaveLength(1);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('skips the regex Solidity pass when --solidityAst is set on indexRepository', async () => {
    // Full `indexRepository` with a pnpm workspace and a matching package so
    // that both passes would normally consider the same .sol file.
    const fullRoot = await mkdtemp(join(tmpdir(), 'dkg-sol-ast-repo-'));
    try {
      await write(join(fullRoot, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
      await write(
        join(fullRoot, 'packages/contracts-pkg/package.json'),
        JSON.stringify({ name: '@acme/contracts', version: '0.0.0' }),
      );
      await write(
        join(fullRoot, 'packages/contracts-pkg/contracts/Token.sol'),
        '// SPDX-License-Identifier: MIT\npragma solidity 0.8.20;\ncontract Token { event Transfer(); }\n',
      );
      await write(
        join(fullRoot, 'packages/contracts-pkg/artifacts/build-info/fixture.json'),
        JSON.stringify(buildInfoFixture()),
      );

      const result = await indexRepository(fullRoot, { solidityAst: true });

      // The Contract URI comes from the AST pass (stable scheme), not the regex pass.
      const contractQuads = result.quads.filter(q => q.object === typeOf('Contract'));
      expect(contractQuads.length).toBe(1);
      // Regex pass would have emitted a `signature` quad for the Function — AST pass does not.
      // That's enough to assert the AST pass won and the regex pass was suppressed for this file.
      const astFunctions = result.quads.filter(q => q.object === typeOf('Function'));
      expect(astFunctions.length).toBeGreaterThan(0);
      expect(astFunctions.every(q => !q.subject.includes('/fn/') || q.subject.includes('#'))).toBe(true);
    } finally {
      await rm(fullRoot, { recursive: true, force: true });
    }
  });
});
