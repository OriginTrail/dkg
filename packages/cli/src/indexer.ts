/**
 * Code graph indexer — parses a monorepo into devgraph: RDF quads.
 *
 * Extracts:
 *   - Package (workspace deps) from package.json
 *   - CodeModule (source files) with import edges
 *   - Function / Class declarations with signatures
 *   - Contract (Solidity) with inheritance and events
 *   - Python module/class/function extraction (regex-based)
 *
 * Uses ts.createSourceFile (AST-only, no full compilation) for TypeScript/JavaScript
 * and regex-based extraction for Solidity/Python.
 */

import { readFile, realpath } from 'node:fs/promises';
import { join, relative, extname, dirname, sep } from 'node:path';
import { existsSync } from 'node:fs';
import ts from 'typescript';
import { createHash } from 'node:crypto';
import { isAbsoluteRfc3987IriV1 } from '@origintrail-official/dkg-rdf-utils';
import { discoverWorkspace, walkFiles } from './indexer-workspace.js';

const DEVGRAPH = 'https://ontology.dkg.io/devgraph#';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

export interface Quad {
  subject: string;
  predicate: string;
  object: string;
  graph: string;
}

export const DEVGRAPH_NS = DEVGRAPH;
export const RDF_TYPE_IRI = RDF_TYPE;
export const DEFAULT_GRAPH = 'did:dkg:context-graph:dev-coordination';

export function uri(s: string): string { return s; }
export function literal(s: string): string { return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`; }
export function intLiteral(n: number): string { return `"${n}"^^<http://www.w3.org/2001/XMLSchema#integer>`; }
export function boolLiteral(b: boolean): string { return `"${b}"^^<http://www.w3.org/2001/XMLSchema#boolean>`; }

export interface SourceOwner {
  dir: string;
  packageId: string;
  prefix: string;
  preserveValidPaths?: boolean;
}

export function sourceIdentity(repoRoot: string, filePath: string, owner: SourceOwner, logicalPath = filePath, declaredPath = logicalPath) {
  const path = relative(repoRoot, logicalPath).split(sep);
  const original = path.join('/');
  // Reserve a disjoint absolute path for malformed legacy IRIs. A valid
  // module can still need escaping for an AST member with a second '#'.
  const escaped = (owner.preserveValidPaths ? '/' : owner.prefix)
    + path.map(segment => encodeURIComponent(segment).replace(/%40/g, '@')).join('/');
  function iri(scheme: string, suffix: string) {
    const legacy = scheme + original + suffix;
    return owner.preserveValidPaths && isAbsoluteRfc3987IriV1(legacy) ? legacy : scheme + escaped + suffix;
  }
  return {
    repoRoot, filePath, logicalPath, declaredPath, owner, moduleUri: iri('file:', ''),
    symbolUri: (name: string, kind: string, declarationId?: number) =>
      iri('symbol:', '/' + kind + '/' + encodeURIComponent(name) + (declarationId === undefined ? '' : '#' + declarationId)),
  };
}

export type SourceIdentity = ReturnType<typeof sourceIdentity>;
type ResolveTarget = (file: string) => string;

function checkoutKey(repoRoot: string, rootName?: string) {
  const checkout = rootName ? JSON.stringify([repoRoot, rootName]) : repoRoot;
  return './' + createHash('sha256').update(checkout).digest('hex');
}

export function packageUri(name: string, repoRoot: string, rootName?: string): string {
  if (!name) return 'pkg:' + checkoutKey(repoRoot, rootName);
  return `pkg:${name.replace(/[^a-zA-Z0-9@/_-]/g, '_')}`;
}

function moduleBaseQuads(identity: SourceIdentity, lineCount: number): Quad[] {
  const { repoRoot, filePath, owner } = identity;
  const graph = 'did:dkg:context-graph:dev-coordination';
  const modUri = uri(identity.moduleUri);
  return [
    { subject: modUri, predicate: uri(RDF_TYPE), object: uri(`${DEVGRAPH}CodeModule`), graph },
    { subject: modUri, predicate: uri(`${DEVGRAPH}path`), object: literal(relative(repoRoot, filePath)), graph },
    { subject: modUri, predicate: uri(`${DEVGRAPH}lineCount`), object: intLiteral(lineCount), graph },
    { subject: modUri, predicate: uri(`${DEVGRAPH}containedIn`), object: uri(owner.packageId), graph },
  ];
}

// ---------------------------------------------------------------------------
// Package indexing
// ---------------------------------------------------------------------------

function resolveIndexNamespace(repoRoot: string, name: string | undefined, options: IndexOptions) {
  // Root identity must survive adding a workspace member and must not
  // conflate unrelated checkouts with the same private package name.
  const { repositoryId, legacyRootIds } = options;
  if (repositoryId !== undefined && (!repositoryId.trim() || legacyRootIds)) {
    throw new Error('Provide a nonempty --repository-id without --legacy-root-ids');
  }
  const key = repositoryId === undefined ? checkoutKey(repoRoot, name)
    : './' + createHash('sha256').update(JSON.stringify(['repository', repositoryId.trim()])).digest('hex');
  const rootId = legacyRootIds && name ? packageUri(name, repoRoot) : 'pkg:' + key;
  const prefix = legacyRootIds ? '' : key + '/';
  return { rootId, prefix, legacyRootIds };
}

async function indexPackages(repoRoot: string, options: IndexOptions) {
  const quads: Quad[] = [];
  const { packages: selected, sources: discovered, canonicalTarget, leftOut } = await discoverWorkspace(repoRoot, PACKAGE_ROUTES);
  if (leftOut.length) {
    const list = leftOut.slice(0, 10).join(', ') + (leftOut.length > 10 ? ` and ${leftOut.length - 10} more` : '');
    process.stderr.write(`Warning [workspace]: folders with their own package.json were left out of the index: ${list}. `
      + 'To index a project, give it a name and list it in pnpm-workspace.yaml.\n');
  }
  const { rootId, prefix, legacyRootIds } = resolveIndexNamespace(repoRoot, selected.find(pkg => pkg.path === '.')?.name, options);
  const packages = selected.map(pkg => ({
    ...pkg, dir: join(repoRoot, pkg.path),
    packageId: pkg.path === '.' ? rootId : packageUri(pkg.name, repoRoot),
    prefix: pkg.path === '.' ? prefix : '', preserveValidPaths: pkg.path !== '.' || legacyRootIds,
  }));
  const ids = new Map(packages.map(pkg => [pkg.name, pkg.packageId]));
  const graph = 'did:dkg:context-graph:dev-coordination';
  for (const pkg of packages) {
    const subj = pkg.packageId;
    quads.push({ subject: subj, predicate: uri(RDF_TYPE), object: uri(`${DEVGRAPH}Package`), graph });
    quads.push({ subject: subj, predicate: uri(`${DEVGRAPH}name`), object: literal(pkg.name || 'root'), graph });
    quads.push({ subject: subj, predicate: uri(`${DEVGRAPH}path`), object: literal(pkg.path), graph });

    for (const depName of pkg.dependencies) {
      quads.push({ subject: subj, predicate: uri(`${DEVGRAPH}dependsOn`), object: ids.get(depName) ?? packageUri(depName, repoRoot), graph });
    }
  }

  return { packages, quads, discovered, canonicalTarget, prefix, legacyRootIds };
}

// ---------------------------------------------------------------------------
// TypeScript file indexing
// ---------------------------------------------------------------------------

function addTestFile(quads: Quad[], identity: SourceIdentity, resolveTarget: ResolveTarget, graph: string) {
  const { owner, declaredPath, moduleUri } = identity;
  const rel = relative(owner.dir, declaredPath).split(sep).join('/');
  const sibling = rel.replace(/^src\//, 'test/');
  const ext = extname(rel);
  const candidates: string[] = [];
  for (const path of new Set([sibling, rel])) {
    const base = path.slice(0, -ext.length);
    if (ext === '.py') {
      candidates.push(base + '_test.py', base + '.test.py');
      if (path === sibling) candidates.push(rel.replace(/^src\//, 'tests/'));
    } else {
      const plain = ext.startsWith('.ts') ? '.ts' : '.js';
      for (const suffix of new Set([ext, plain])) candidates.push(base + '.test' + suffix, base + '.spec' + suffix);
    }
  }
  if (ext === '.mjs' || ext === '.cjs') candidates.push(sibling);
  for (const candidate of candidates) {
    const file = join(owner.dir, candidate);
    if (candidate === rel || !existsSync(file)) continue;
    const target = resolveTarget(file);
    if (target === moduleUri) continue;
    quads.push({ subject: moduleUri, predicate: uri(`${DEVGRAPH}testFile`), object: uri(target), graph });
    break;
  }
}

async function indexTypeScriptFile(identity: SourceIdentity, resolveTarget: ResolveTarget): Promise<Quad[]> {
  const { filePath } = identity;
  const quads: Quad[] = [];
  const graph = 'did:dkg:context-graph:dev-coordination';
  const modUri = uri(identity.moduleUri);

  const source = await readFile(filePath, 'utf-8');
  const lineCount = source.split('\n').length;
  quads.push(...moduleBaseQuads(identity, lineCount));

  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);

  // Extract imports
  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const importPath = stmt.moduleSpecifier.text;
      if (importPath.startsWith('.')) {
        const resolved = resolveRelativeImport(identity.declaredPath, importPath);
        const targetUri = uri(resolveTarget(resolved));
        quads.push({ subject: modUri, predicate: uri(`${DEVGRAPH}imports`), object: targetUri, graph });
      }
    }
  }

  // Extract exported functions and classes
  for (const stmt of sourceFile.statements) {
    const isExported = ts.canHaveModifiers(stmt)
      ? (ts.getModifiers(stmt) ?? []).some(m => m.kind === ts.SyntaxKind.ExportKeyword)
      : false;
    if (!isExported) continue;

    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      const symUri = uri(identity.symbolUri(name, 'fn'));
      const sig = extractFunctionSignature(stmt, source);

      quads.push({ subject: symUri, predicate: uri(RDF_TYPE), object: uri(`${DEVGRAPH}Function`), graph });
      quads.push({ subject: symUri, predicate: uri(`${DEVGRAPH}name`), object: literal(name), graph });
      quads.push({ subject: symUri, predicate: uri(`${DEVGRAPH}definedIn`), object: modUri, graph });
      if (sig) quads.push({ subject: symUri, predicate: uri(`${DEVGRAPH}signature`), object: literal(sig), graph });

      for (const param of stmt.parameters) {
        const paramText = param.getText(sourceFile);
        quads.push({ subject: symUri, predicate: uri(`${DEVGRAPH}parameter`), object: literal(paramText), graph });
      }

      if (stmt.type) {
        quads.push({ subject: symUri, predicate: uri(`${DEVGRAPH}returnType`), object: literal(stmt.type.getText(sourceFile)), graph });
      }
    }

    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const className = stmt.name.text;
      const classUri = uri(identity.symbolUri(className, 'class'));

      quads.push({ subject: classUri, predicate: uri(RDF_TYPE), object: uri(`${DEVGRAPH}Class`), graph });
      quads.push({ subject: classUri, predicate: uri(`${DEVGRAPH}name`), object: literal(className), graph });
      quads.push({ subject: classUri, predicate: uri(`${DEVGRAPH}definedIn`), object: modUri, graph });

      // Heritage clauses (extends, implements)
      for (const clause of stmt.heritageClauses ?? []) {
        for (const type of clause.types) {
          const parentName = type.expression.getText(sourceFile);
          if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
            quads.push({ subject: classUri, predicate: uri(`${DEVGRAPH}extends`), object: literal(parentName), graph });
          } else {
            quads.push({ subject: classUri, predicate: uri(`${DEVGRAPH}implements`), object: literal(parentName), graph });
          }
        }
      }

      // Methods
      for (const member of stmt.members) {
        if (ts.isMethodDeclaration(member) && member.name) {
          const methodName = member.name.getText(sourceFile);
          const methodUri = uri(identity.symbolUri(`${className}.${methodName}`, 'fn'));
          const methodSig = extractMethodSignature(member, sourceFile);

          quads.push({ subject: methodUri, predicate: uri(RDF_TYPE), object: uri(`${DEVGRAPH}Function`), graph });
          quads.push({ subject: methodUri, predicate: uri(`${DEVGRAPH}name`), object: literal(methodName), graph });
          quads.push({ subject: methodUri, predicate: uri(`${DEVGRAPH}definedIn`), object: modUri, graph });
          quads.push({ subject: classUri, predicate: uri(`${DEVGRAPH}hasMethod`), object: methodUri, graph });
          if (methodSig) quads.push({ subject: methodUri, predicate: uri(`${DEVGRAPH}signature`), object: literal(methodSig), graph });
        }
      }
    }
  }

  // Check for test file
  addTestFile(quads, identity, resolveTarget, graph);
  return quads;
}

async function indexJavaScriptFile(identity: SourceIdentity, resolveTarget: ResolveTarget): Promise<Quad[]> {
  const { filePath } = identity;
  const graph = 'did:dkg:context-graph:dev-coordination';
  const quads: Quad[] = [];
  const modUri = uri(identity.moduleUri);

  const source = await readFile(filePath, 'utf-8');
  const lineCount = source.split('\n').length;
  quads.push(...moduleBaseQuads(identity, lineCount));

  const kind = filePath.endsWith('.jsx') ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, kind);

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const importPath = stmt.moduleSpecifier.text;
      if (importPath.startsWith('.')) {
        const resolved = resolveRelativeImportWithExt(identity.declaredPath, importPath, '.js');
        const targetUri = uri(resolveTarget(resolved));
        quads.push({ subject: modUri, predicate: uri(`${DEVGRAPH}imports`), object: targetUri, graph });
      }
    }
  }

  for (const stmt of sourceFile.statements) {
    const isExported = ts.canHaveModifiers(stmt)
      ? (ts.getModifiers(stmt) ?? []).some(m => m.kind === ts.SyntaxKind.ExportKeyword)
      : false;
    if (!isExported) continue;

    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      const fnUri = uri(identity.symbolUri(name, 'fn'));
      const sig = extractFunctionSignature(stmt, source);
      quads.push({ subject: fnUri, predicate: uri(RDF_TYPE), object: uri(`${DEVGRAPH}Function`), graph });
      quads.push({ subject: fnUri, predicate: uri(`${DEVGRAPH}name`), object: literal(name), graph });
      quads.push({ subject: fnUri, predicate: uri(`${DEVGRAPH}definedIn`), object: modUri, graph });
      if (sig) quads.push({ subject: fnUri, predicate: uri(`${DEVGRAPH}signature`), object: literal(sig), graph });
    }

    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const className = stmt.name.text;
      const classUri = uri(identity.symbolUri(className, 'class'));
      quads.push({ subject: classUri, predicate: uri(RDF_TYPE), object: uri(`${DEVGRAPH}Class`), graph });
      quads.push({ subject: classUri, predicate: uri(`${DEVGRAPH}name`), object: literal(className), graph });
      quads.push({ subject: classUri, predicate: uri(`${DEVGRAPH}definedIn`), object: modUri, graph });
    }
  }

  addTestFile(quads, identity, resolveTarget, graph);
  return quads;
}

async function indexPythonFile(identity: SourceIdentity, resolveTarget: ResolveTarget): Promise<Quad[]> {
  const { filePath } = identity;
  const graph = 'did:dkg:context-graph:dev-coordination';
  const quads: Quad[] = [];
  const modUri = uri(identity.moduleUri);

  const source = await readFile(filePath, 'utf-8');
  const lineCount = source.split('\n').length;
  quads.push(...moduleBaseQuads(identity, lineCount));

  const importRe = /^\s*(?:from\s+([.\w]+)\s+import|import\s+([.\w]+))/gm;
  let match: RegExpExecArray | null;
  while ((match = importRe.exec(source))) {
    const importPath = (match[1] ?? match[2] ?? '').trim();
    if (!importPath) continue;
    if (importPath.startsWith('.')) {
      const leadingDots = importPath.match(/^(\.+)/)![1];
      const depth = leadingDots.length - 1;
      const moduleName = importPath.slice(leadingDots.length);
      let baseDir = dirname(identity.declaredPath);
      for (let d = 0; d < depth; d++) baseDir = dirname(baseDir);
      const modulePath = moduleName ? moduleName.replace(/\./g, '/') + '.py' : '__init__.py';
      const resolved = join(baseDir, modulePath);
      quads.push({ subject: modUri, predicate: uri(`${DEVGRAPH}imports`), object: uri(resolveTarget(resolved)), graph });
    } else {
      quads.push({ subject: modUri, predicate: uri(`${DEVGRAPH}imports`), object: literal(importPath), graph });
    }
  }

  const classRe = /^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)(?:\(([^)]*)\))?:/gm;
  while ((match = classRe.exec(source))) {
    const className = match[1];
    const bases = (match[2] ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const classUri = uri(identity.symbolUri(className, 'class'));
    quads.push({ subject: classUri, predicate: uri(RDF_TYPE), object: uri(`${DEVGRAPH}Class`), graph });
    quads.push({ subject: classUri, predicate: uri(`${DEVGRAPH}name`), object: literal(className), graph });
    quads.push({ subject: classUri, predicate: uri(`${DEVGRAPH}definedIn`), object: modUri, graph });
    for (const base of bases) {
      quads.push({ subject: classUri, predicate: uri(`${DEVGRAPH}extends`), object: literal(base), graph });
    }
  }

  const fnRe = /^\s*def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*(?:->\s*([^\n:]+))?:/gm;
  while ((match = fnRe.exec(source))) {
    const fnName = match[1];
    const params = (match[2] ?? '').trim();
    const ret = (match[3] ?? '').trim();
    const fnUri = uri(identity.symbolUri(fnName, 'fn'));

    quads.push({ subject: fnUri, predicate: uri(RDF_TYPE), object: uri(`${DEVGRAPH}Function`), graph });
    quads.push({ subject: fnUri, predicate: uri(`${DEVGRAPH}name`), object: literal(fnName), graph });
    quads.push({ subject: fnUri, predicate: uri(`${DEVGRAPH}definedIn`), object: modUri, graph });
    if (params) {
      for (const p of params.split(',').map(s => s.trim()).filter(Boolean)) {
        quads.push({ subject: fnUri, predicate: uri(`${DEVGRAPH}parameter`), object: literal(p), graph });
      }
    }
    if (ret) quads.push({ subject: fnUri, predicate: uri(`${DEVGRAPH}returnType`), object: literal(ret), graph });
  }

  addTestFile(quads, identity, resolveTarget, graph);
  return quads;
}

async function indexContentFile(identity: SourceIdentity): Promise<Quad[]> {
  const { repoRoot, filePath } = identity;
  const graph = 'did:dkg:context-graph:dev-coordination';
  const source = await readFile(filePath, 'utf-8');
  const lineCount = source.split('\n').length;
  const wordCount = source.trim().length ? source.trim().split(/\s+/).length : 0;
  const modUri = uri(identity.moduleUri);
  const quads: Quad[] = moduleBaseQuads(identity, lineCount);

  quads.push({ subject: modUri, predicate: uri(RDF_TYPE), object: uri(`${DEVGRAPH}Document`), graph });
  quads.push({ subject: modUri, predicate: uri(`${DEVGRAPH}wordCount`), object: intLiteral(wordCount), graph });

  const relPath = relative(repoRoot, filePath);
  const title = extractDocumentTitle(source, relPath);
  if (title) {
    quads.push({ subject: modUri, predicate: uri(`${DEVGRAPH}title`), object: literal(title), graph });
  }

  const links = extractMarkdownLinks(source);
  for (const link of links) {
    quads.push({ subject: modUri, predicate: uri(`${DEVGRAPH}references`), object: literal(link), graph });
  }

  return quads;
}

function resolveRelativeImport(fromFile: string, importPath: string): string {
  const dir = dirname(fromFile);
  let resolved = join(dir, importPath);
  if (!extname(resolved)) resolved += '.ts';
  resolved = resolved.replace(/\.js$/, '.ts');
  return resolved;
}

function resolveRelativeImportWithExt(fromFile: string, importPath: string, fallbackExt: string): string {
  const dir = dirname(fromFile);
  let resolved = join(dir, importPath);
  if (!extname(resolved)) resolved += fallbackExt;
  return resolved;
}

function extractDocumentTitle(source: string, fallbackPath: string): string {
  const h1 = source.match(/^\s*#\s+(.+?)\s*$/m);
  if (h1?.[1]) return h1[1].trim();

  const firstNonEmpty = source.split('\n').map(l => l.trim()).find(Boolean);
  if (firstNonEmpty) return firstNonEmpty.slice(0, 120);
  return fallbackPath;
}

function extractMarkdownLinks(source: string): string[] {
  const links = new Set<string>();
  const re = /\[[^\]]*?\]\(([^)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source))) {
    if (match[1]) links.add(match[1].trim());
  }
  return [...links];
}

function extractFunctionSignature(node: ts.FunctionDeclaration, source: string): string | null {
  const start = node.getStart();
  const bodyStart = node.body?.getStart() ?? node.getEnd();
  const sig = source.slice(start, bodyStart).trim();
  return sig.length > 200 ? sig.slice(0, 200) + '...' : sig;
}

function extractMethodSignature(node: ts.MethodDeclaration, sourceFile: ts.SourceFile): string | null {
  const name = node.name.getText(sourceFile);
  const params = node.parameters.map(p => p.getText(sourceFile)).join(', ');
  const ret = node.type ? ': ' + node.type.getText(sourceFile) : '';
  return `${name}(${params})${ret}`;
}

// ---------------------------------------------------------------------------
// Solidity file indexing
// ---------------------------------------------------------------------------

async function indexSolidityFile(identity: SourceIdentity, resolveTarget: ResolveTarget): Promise<Quad[]> {
  const { filePath } = identity;
  const quads: Quad[] = [];
  const graph = 'did:dkg:context-graph:dev-coordination';
  const modUri = uri(identity.moduleUri);

  const source = await readFile(filePath, 'utf-8');
  const lineCount = source.split('\n').length;
  quads.push(...moduleBaseQuads(identity, lineCount));

  // Imports
  const importRe = /import\s+.*?from\s+["'](.+?)["']/g;
  let match;
  while ((match = importRe.exec(source))) {
    const importPath = match[1];
    if (importPath.startsWith('.')) {
      const resolved = join(dirname(identity.declaredPath), importPath);
      quads.push({ subject: modUri, predicate: uri(`${DEVGRAPH}imports`), object: uri(resolveTarget(resolved)), graph });
    }
  }

  // Contracts
  const contractRe = /^\s*(?:abstract\s+)?contract\s+(\w+)(?:\s+is\s+([^{]+))?\s*\{/gm;
  while ((match = contractRe.exec(source))) {
    const contractName = match[1];
    const parents = match[2]?.split(',').map(s => s.trim()).filter(Boolean) ?? [];
    const contractUri = uri(identity.symbolUri(contractName, 'contract'));

    quads.push({ subject: contractUri, predicate: uri(RDF_TYPE), object: uri(`${DEVGRAPH}Contract`), graph });
    quads.push({ subject: contractUri, predicate: uri(`${DEVGRAPH}name`), object: literal(contractName), graph });
    quads.push({ subject: contractUri, predicate: uri(`${DEVGRAPH}definedIn`), object: modUri, graph });

    for (const parent of parents) {
      quads.push({ subject: contractUri, predicate: uri(`${DEVGRAPH}inherits`), object: literal(parent), graph });
    }
  }

  // Functions
  const funcRe = /^\s*function\s+(\w+)\s*\(([^)]*)\)(?:\s+(?:external|public|internal|private))?\s*(?:(?:view|pure|payable)\s*)*(?:returns\s*\(([^)]*)\))?/gm;
  while ((match = funcRe.exec(source))) {
    const funcName = match[1];
    const params = match[2]?.trim() || '';
    const returns = match[3]?.trim() || '';
    const funcUri = uri(identity.symbolUri(funcName, 'fn'));

    quads.push({ subject: funcUri, predicate: uri(RDF_TYPE), object: uri(`${DEVGRAPH}Function`), graph });
    quads.push({ subject: funcUri, predicate: uri(`${DEVGRAPH}name`), object: literal(funcName), graph });
    quads.push({ subject: funcUri, predicate: uri(`${DEVGRAPH}definedIn`), object: modUri, graph });
    if (params) quads.push({ subject: funcUri, predicate: uri(`${DEVGRAPH}parameter`), object: literal(params), graph });
    if (returns) quads.push({ subject: funcUri, predicate: uri(`${DEVGRAPH}returnType`), object: literal(returns), graph });
  }

  // Events
  const eventRe = /^\s*event\s+(\w+)\s*\(/gm;
  while ((match = eventRe.exec(source))) {
    const eventName = match[1];
    // Find the contract this event belongs to (nearest contract above this line)
    const linesBefore = source.slice(0, match.index);
    const contractMatch = [...linesBefore.matchAll(/contract\s+(\w+)/g)].pop();
    if (contractMatch) {
      const contractUri = uri(identity.symbolUri(contractMatch[1], 'contract'));
      quads.push({ subject: contractUri, predicate: uri(`${DEVGRAPH}emitsEvent`), object: literal(eventName), graph });
    }
  }

  return quads;
}

// ---------------------------------------------------------------------------
// Main indexer
// ---------------------------------------------------------------------------

export interface IndexResult {
  quads: Quad[];
  packageCount: number;
  moduleCount: number;
  functionCount: number;
  classCount: number;
  contractCount: number;
}

export interface IndexOptions {
  /** Stable, caller-chosen root namespace across checkouts. */
  repositoryId?: string;
  /** Reproduce pre-namespace root references and document IDs in a dedicated workspace. */
  legacyRootIds?: boolean;
  includeContent?: boolean;
  /**
   * When true, replace the regex-based Solidity extractor with an AST-based
   * one that reads Hardhat `artifacts/build-info/*.json` and emits richer
   * devgraph: quads (StateVariable / Event / Error / Modifier as first-class
   * nodes, plus visibility / stateMutability / docstring / call-graph edges).
   * Packages without a build-info dir fall back to the regex pass.
   */
  solidityAst?: boolean;
  /**
   * Target context graph id. If set, all emitted quads are rewritten to
   * carry `did:dkg:context-graph:<id>` as their graph — required by the
   * daemon's SWM validator which rejects quads whose named graph does not
   * match the destination context graph. Defaults to 'dev-coordination'
   * (the legacy hardcoded graph in the extractors).
   */
  contextGraphId?: string;
}

interface LanguageExtractor {
  id: string;
  roots: string[];
  extensions: Set<string>;
  indexFile: (identity: SourceIdentity, resolveTarget: ResolveTarget) => Promise<Quad[]>;
}

const CODE_EXTRACTORS: LanguageExtractor[] = [
  {
    id: 'typescript',
    roots: ['src'],
    extensions: new Set(['.ts', '.tsx']),
    indexFile: indexTypeScriptFile,
  },
  {
    id: 'javascript',
    roots: ['src'],
    extensions: new Set(['.js', '.jsx', '.mjs', '.cjs']),
    indexFile: indexJavaScriptFile,
  },
  {
    id: 'python',
    roots: ['src'],
    extensions: new Set(['.py']),
    indexFile: indexPythonFile,
  },
  {
    id: 'solidity',
    roots: ['contracts'],
    extensions: new Set(['.sol']),
    indexFile: indexSolidityFile,
  },
];

function extractorRoutes() {
  const roots = new Map<string, Map<string, LanguageExtractor>>();
  for (const extractor of CODE_EXTRACTORS) {
    for (const root of extractor.roots) {
      const routes = roots.get(root) ?? new Map<string, LanguageExtractor>();
      for (const ext of extractor.extensions) routes.set(ext, extractor);
      roots.set(root, routes);
    }
  }
  return roots;
}

const PACKAGE_ROUTES = extractorRoutes();

const CONTENT_EXTRACTOR: LanguageExtractor = {
  id: 'content',
  roots: ['.'],
  extensions: new Set(['.md', '.txt', '.json', '.yaml', '.yml']),
  indexFile: indexContentFile,
};

/** Bind definitions and edges under one repository namespace before extraction.
 * Compiler inputs require a selected Solidity file. Import targets can also
 * refer to an unindexed file in its owning package or the document namespace. */
async function createSourceRegistry(
  repoRoot: string, workspace: Awaited<ReturnType<typeof indexPackages>>, includeContent: boolean,
) {
  const { packages, discovered, canonicalTarget, prefix, legacyRootIds } = workspace;
  // Discover every selected Solidity source before reading compiler output.
  // A compiler unit can reference a selected sibling owned by another package.
  type Source = { identity: SourceIdentity; extractor: LanguageExtractor };
  const sources = new Map<string, Source>();
  function identity(file: string, owner: SourceOwner, declaredPath = file, legacyPath = declaredPath) {
    return sourceIdentity(repoRoot, file, owner, legacyRootIds ? legacyPath : file, declaredPath);
  }
  function register(file: string, owner: SourceOwner, extractor: LanguageExtractor, declaredPath?: string, legacyPath?: string) {
    if (sources.has(file)) return;
    sources.set(file, { identity: identity(file, owner, declaredPath, legacyPath), extractor });
  }
  // Preserve the public package/language emission order across scan routes.
  const grouped = new Map(packages.map(pkg => [pkg.dir,
    new Map(CODE_EXTRACTORS.map(extractor => [extractor, [] as typeof discovered] as const)),
  ] as const));
  for (const source of discovered) {
    if (!source.file.endsWith('.d.ts')) grouped.get(source.owner)!.get(source.extractor)!.push(source);
  }
  for (const pkg of packages) {
    for (const [extractor, files] of grouped.get(pkg.dir)!) {
      for (const { file, declaredPath, legacyPath } of files) register(file, pkg, extractor, declaredPath, legacyPath);
    }
  }

  // Include documents before resolving any import so their definition and
  // all cross-package edges use exactly the same module URI.
  const root = packages.find(pkg => pkg.dir === repoRoot);
  const documents = { dir: repoRoot, packageId: legacyRootIds ? 'pkg:repo' : root?.packageId ?? 'pkg:repo',
    prefix, preserveValidPaths: legacyRootIds };
  if (includeContent) {
    for await (const file of walkFiles(repoRoot, CONTENT_EXTRACTOR.extensions)) {
      register(file, documents, CONTENT_EXTRACTOR);
    }
  }

  const owners = new Map(packages.map(pkg => [pkg.dir, pkg]));
  function resolveTarget(file: string) {
    const path = canonicalTarget(file);
    const registered = sources.get(path);
    if (registered) return registered.identity.moduleUri;
    // Unregistered targets have no emitted ID to bind to. Resolve the
    // owner physically, retaining the import spelling for legacy IDs.
    const fallback = (owner: SourceOwner) => identity(path, owner, file).moduleUri;
    if (!CONTENT_EXTRACTOR.extensions.has(extname(path))) {
      for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
        const owner = owners.get(dir);
        if (owner) return fallback(owner);
        if (dir === repoRoot) break;
      }
    }
    return fallback(documents);
  }

  return {
    sources: sources.values(), resolveTarget, canonicalTarget,
    solidity: {
      get(path: string) {
        const source = sources.get(path);
        return source?.extractor.id === 'solidity' ? source.identity : undefined;
      },
    },
  };
}

export async function indexRepository(repoRoot: string, options: IndexOptions = {}): Promise<IndexResult> {
  const allQuads: Quad[] = [];
  let moduleCount = 0;
  let functionCount = 0;
  let classCount = 0;
  let contractCount = 0;
  const solidityAst = options.solidityAst ?? false;

  repoRoot = await realpath(repoRoot);
  const workspace = await indexPackages(repoRoot, options);
  const { packages } = workspace;
  allQuads.push(...workspace.quads);
  const registry = await createSourceRegistry(repoRoot, workspace, options.includeContent ?? false);
  let compiled = new Map<string, Quad[]>();
  if (solidityAst) {
    const { indexSolidityBuildInfo } = await import('./indexer-solidity-ast.js');
    compiled = (await indexSolidityBuildInfo(repoRoot, packages, registry.solidity, registry.canonicalTarget)).byFile;
  }

  for (const { identity, extractor } of registry.sources) {
    const file = identity.filePath;
    try {
      const quads = compiled.get(file) ?? await extractor.indexFile(identity, registry.resolveTarget);
      allQuads.push(...quads);
      moduleCount++;
      functionCount += quads.filter(q => q.object === uri(`${DEVGRAPH}Function`)).length;
      classCount += quads.filter(q => q.object === uri(`${DEVGRAPH}Class`)).length;
      contractCount += quads.filter(q => q.object === uri(`${DEVGRAPH}Contract`)).length;
    } catch (err) {
      process.stderr.write(`Warning [${extractor.id}]: could not index ${relative(repoRoot, file)}: ${err}\n`);
    }
  }

  // Rewrite the quad graph URI to match the destination context graph so the
  // daemon's SWM validator accepts the payload. Extractors emit a legacy
  // 'did:dkg:context-graph:dev-coordination' default which is fine for the
  // dev-coordination graph but breaks when publishing to any other graph.
  if (options.contextGraphId && options.contextGraphId !== 'dev-coordination') {
    const target = `did:dkg:context-graph:${options.contextGraphId}`;
    for (const q of allQuads) {
      if (q.graph === DEFAULT_GRAPH) q.graph = target;
    }
  }

  return {
    quads: allQuads,
    packageCount: packages.length,
    moduleCount,
    functionCount,
    classCount,
    contractCount,
  };
}
