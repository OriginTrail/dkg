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

import { readFile, readdir, realpath } from 'node:fs/promises';
import { join, relative, extname, dirname, isAbsolute, win32, sep } from 'node:path';
import { existsSync } from 'node:fs';
import ts from 'typescript';
import yaml from 'js-yaml';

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

export function moduleUri(repoRoot: string, filePath: string): string {
  const rel = relative(repoRoot, filePath).replace(/\\/g, '/');
  return `file:${rel}`;
}

export function packageUri(name: string): string {
  // A dot cannot occur in a sanitized manifest identity.
  if (!name) return 'pkg:./';
  return `pkg:${name.replace(/[^a-zA-Z0-9@/_-]/g, '_')}`;
}

export function symbolUri(repoRoot: string, filePath: string, name: string, kind: string): string {
  const rel = relative(repoRoot, filePath).replace(/\\/g, '/');
  return `symbol:${rel}/${kind}/${encodeURIComponent(name)}`;
}

function moduleBaseQuads(repoRoot: string, filePath: string, pkgName: string, lineCount: number): Quad[] {
  const graph = 'did:dkg:context-graph:dev-coordination';
  const modUri = uri(moduleUri(repoRoot, filePath));
  return [
    { subject: modUri, predicate: uri(RDF_TYPE), object: uri(`${DEVGRAPH}CodeModule`), graph },
    { subject: modUri, predicate: uri(`${DEVGRAPH}path`), object: literal(relative(repoRoot, filePath)), graph },
    { subject: modUri, predicate: uri(`${DEVGRAPH}lineCount`), object: intLiteral(lineCount), graph },
    { subject: modUri, predicate: uri(`${DEVGRAPH}containedIn`), object: uri(packageUri(pkgName)), graph },
  ];
}

// ---------------------------------------------------------------------------
// Package indexing
// ---------------------------------------------------------------------------

interface PkgInfo {
  name: string;
  path: string;
  deps: [string, unknown][];
}

async function indexPackages(repoRoot: string) {
  const quads: Quad[] = [];
  const packages: PkgInfo[] = [];

  const workspaceYaml = join(repoRoot, 'pnpm-workspace.yaml');
  // Only the top-level packages list declares selectors. Settings like
  // onlyBuiltDependencies can contain unrelated lists of package names.
  const config = existsSync(workspaceYaml)
    ? yaml.load(await readFile(workspaceYaml, 'utf-8'), { schema: yaml.JSON_SCHEMA })
    : undefined;
  if (config != null && (typeof config !== 'object' || Array.isArray(config))) {
    throw new Error('Expected a mapping in pnpm-workspace.yaml');
  }
  const selectors = (config && Object.hasOwn(config, 'packages')
    ? (config as { packages: unknown }).packages : undefined) ?? [];
  if (!Array.isArray(selectors)
    || selectors.some(value => typeof value !== 'string' || !value.trim()
      || win32.isAbsolute(value) || value.split(/[\\/]/).includes('..'))) {
    throw new Error('Expected repository-relative package selectors in pnpm-workspace.yaml');
  }
  const patterns: string[] = selectors.length ? selectors : ['.'];
  const root = await realpath(repoRoot);
  const visited = new Set<string>();
  async function checkedPath(path: string) {
    const actual = await realpath(path);
    const rel = relative(root, actual);
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      throw new Error('Expected repository-relative package selectors in pnpm-workspace.yaml');
    }
    return actual;
  }

  const workspacePkgNames = new Set<string>();
  const snapshots = new Map<string, Record<string, unknown> | null>();
  async function readManifest(path: string) {
    if (!snapshots.has(path)) {
      let value: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(await readFile(path, 'utf-8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) value = parsed;
      } catch { /* malformed manifests are not indexable */ }
      snapshots.set(path, value);
    }
    return snapshots.get(path);
  }

  async function boundary(dir: string) {
    const path = join(dir, 'package.json');
    if (!existsSync(path)) return false;
    const pkg = await readManifest(await checkedPath(path));
    // A type-only manifest controls Node's loader, not module ownership.
    return !pkg || !isModuleScope(pkg);
  }

  async function addPackage(pkgDir: string) {
    const path = join(pkgDir, 'package.json');
    if (!existsSync(path)) return;
    await checkedPath(pkgDir);
    const manifest = await checkedPath(path);
    if (visited.has(manifest)) return;
    visited.add(manifest);
    const pkg = await readManifest(manifest);
    if (!pkg) return;
    const pkgPath = relative(repoRoot, pkgDir) || '.';
    const name = typeof pkg.name === 'string' ? pkg.name.trim() : '';
    if (!name && pkgPath !== '.') return;
    if (name) workspacePkgNames.add(name);
    const deps = Object.entries({ ...Object(pkg.dependencies), ...Object(pkg.devDependencies) });
    packages.push({ name, path: pkgPath, deps });
  }

  for (const pattern of patterns) {
    if (pattern.endsWith('/*')) {
      const baseDir = join(repoRoot, pattern.replace('/*', ''));
      if (!existsSync(baseDir)) continue;
      await checkedPath(baseDir);
      const entries = await readdir(baseDir);
      for (const entry of entries) {
        await addPackage(join(baseDir, entry));
      }
    } else {
      // Direct path (e.g., ".", "ui")
      await addPackage(join(repoRoot, pattern));
    }
  }

  const graph = 'did:dkg:context-graph:dev-coordination';
  for (const pkg of packages) {
    const subj = uri(packageUri(pkg.name));
    quads.push({ subject: subj, predicate: uri(RDF_TYPE), object: uri(`${DEVGRAPH}Package`), graph });
    quads.push({ subject: subj, predicate: uri(`${DEVGRAPH}name`), object: literal(pkg.name || 'root'), graph });
    quads.push({ subject: subj, predicate: uri(`${DEVGRAPH}path`), object: literal(pkg.path), graph });

    for (const [depName, spec] of pkg.deps) {
      if (!workspacePkgNames.has(depName) && !(typeof spec === 'string' && spec.startsWith('workspace:'))) continue;
      quads.push({ subject: subj, predicate: uri(`${DEVGRAPH}dependsOn`), object: uri(packageUri(depName)), graph });
    }
  }

  return { packages, quads, boundary };
}

// ---------------------------------------------------------------------------
// TypeScript file indexing
// ---------------------------------------------------------------------------

async function indexTypeScriptFile(
  repoRoot: string, filePath: string, pkgName: string,
): Promise<Quad[]> {
  const quads: Quad[] = [];
  const graph = 'did:dkg:context-graph:dev-coordination';
  const modUri = uri(moduleUri(repoRoot, filePath));

  const source = await readFile(filePath, 'utf-8');
  const lineCount = source.split('\n').length;
  quads.push(...moduleBaseQuads(repoRoot, filePath, pkgName, lineCount));

  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);

  // Extract imports
  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const importPath = stmt.moduleSpecifier.text;
      if (importPath.startsWith('.')) {
        const resolved = resolveRelativeImport(filePath, importPath);
        const targetUri = uri(moduleUri(repoRoot, resolved));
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
      const symUri = uri(symbolUri(repoRoot, filePath, name, 'fn'));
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
      const classUri = uri(symbolUri(repoRoot, filePath, className, 'class'));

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
          const methodUri = uri(symbolUri(repoRoot, filePath, `${className}.${methodName}`, 'fn'));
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
  const rel = relative(repoRoot, filePath);
  const testCandidates = [
    rel.replace('/src/', '/test/').replace('.ts', '.test.ts'),
    rel.replace('/src/', '/test/').replace('.ts', '.spec.ts'),
  ];
  for (const tc of testCandidates) {
    if (existsSync(join(repoRoot, tc))) {
      quads.push({ subject: modUri, predicate: uri(`${DEVGRAPH}testFile`), object: uri(`file:${tc}`), graph });
      break;
    }
  }

  return quads;
}

async function indexJavaScriptFile(
  repoRoot: string, filePath: string, pkgName: string,
): Promise<Quad[]> {
  const graph = 'did:dkg:context-graph:dev-coordination';
  const quads: Quad[] = [];
  const modUri = uri(moduleUri(repoRoot, filePath));

  const source = await readFile(filePath, 'utf-8');
  const lineCount = source.split('\n').length;
  quads.push(...moduleBaseQuads(repoRoot, filePath, pkgName, lineCount));

  const kind = filePath.endsWith('.jsx') ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, kind);

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const importPath = stmt.moduleSpecifier.text;
      if (importPath.startsWith('.')) {
        const resolved = resolveRelativeImportWithExt(filePath, importPath, '.js');
        const targetUri = uri(moduleUri(repoRoot, resolved));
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
      const fnUri = uri(symbolUri(repoRoot, filePath, name, 'fn'));
      const sig = extractFunctionSignature(stmt, source);
      quads.push({ subject: fnUri, predicate: uri(RDF_TYPE), object: uri(`${DEVGRAPH}Function`), graph });
      quads.push({ subject: fnUri, predicate: uri(`${DEVGRAPH}name`), object: literal(name), graph });
      quads.push({ subject: fnUri, predicate: uri(`${DEVGRAPH}definedIn`), object: modUri, graph });
      if (sig) quads.push({ subject: fnUri, predicate: uri(`${DEVGRAPH}signature`), object: literal(sig), graph });
    }

    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const className = stmt.name.text;
      const classUri = uri(symbolUri(repoRoot, filePath, className, 'class'));
      quads.push({ subject: classUri, predicate: uri(RDF_TYPE), object: uri(`${DEVGRAPH}Class`), graph });
      quads.push({ subject: classUri, predicate: uri(`${DEVGRAPH}name`), object: literal(className), graph });
      quads.push({ subject: classUri, predicate: uri(`${DEVGRAPH}definedIn`), object: modUri, graph });
    }
  }

  const rel = relative(repoRoot, filePath);
  const testCandidates = [
    rel.replace('/src/', '/test/').replace(/\.jsx?$/, '.test.js'),
    rel.replace('/src/', '/test/').replace(/\.jsx?$/, '.spec.js'),
  ];
  for (const tc of testCandidates) {
    if (existsSync(join(repoRoot, tc))) {
      quads.push({ subject: modUri, predicate: uri(`${DEVGRAPH}testFile`), object: uri(`file:${tc}`), graph });
      break;
    }
  }

  return quads;
}

async function indexPythonFile(
  repoRoot: string, filePath: string, pkgName: string,
): Promise<Quad[]> {
  const graph = 'did:dkg:context-graph:dev-coordination';
  const quads: Quad[] = [];
  const modUri = uri(moduleUri(repoRoot, filePath));

  const source = await readFile(filePath, 'utf-8');
  const lineCount = source.split('\n').length;
  quads.push(...moduleBaseQuads(repoRoot, filePath, pkgName, lineCount));

  const importRe = /^\s*(?:from\s+([.\w]+)\s+import|import\s+([.\w]+))/gm;
  let match: RegExpExecArray | null;
  while ((match = importRe.exec(source))) {
    const importPath = (match[1] ?? match[2] ?? '').trim();
    if (!importPath) continue;
    if (importPath.startsWith('.')) {
      const leadingDots = importPath.match(/^(\.+)/)![1];
      const depth = leadingDots.length - 1;
      const moduleName = importPath.slice(leadingDots.length);
      let baseDir = dirname(filePath);
      for (let d = 0; d < depth; d++) baseDir = dirname(baseDir);
      const modulePath = moduleName ? moduleName.replace(/\./g, '/') + '.py' : '__init__.py';
      const resolved = join(baseDir, modulePath);
      quads.push({ subject: modUri, predicate: uri(`${DEVGRAPH}imports`), object: uri(moduleUri(repoRoot, resolved)), graph });
    } else {
      quads.push({ subject: modUri, predicate: uri(`${DEVGRAPH}imports`), object: literal(importPath), graph });
    }
  }

  const classRe = /^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)(?:\(([^)]*)\))?:/gm;
  while ((match = classRe.exec(source))) {
    const className = match[1];
    const bases = (match[2] ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const classUri = uri(symbolUri(repoRoot, filePath, className, 'class'));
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
    const fnUri = uri(symbolUri(repoRoot, filePath, fnName, 'fn'));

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

  const rel = relative(repoRoot, filePath);
  const baseRel = rel.replace('/src/', '/test/').replace(/\.py$/, '');
  const testCandidates = [
    `${baseRel}_test.py`,
    `${baseRel}.test.py`,
    rel.replace('/src/', '/tests/'),
  ];
  for (const tc of testCandidates) {
    if (existsSync(join(repoRoot, tc))) {
      quads.push({ subject: modUri, predicate: uri(`${DEVGRAPH}testFile`), object: uri(`file:${tc}`), graph });
      break;
    }
  }

  return quads;
}

async function indexContentFile(
  repoRoot: string, filePath: string, pkgName: string,
): Promise<Quad[]> {
  const graph = 'did:dkg:context-graph:dev-coordination';
  const source = await readFile(filePath, 'utf-8');
  const lineCount = source.split('\n').length;
  const wordCount = source.trim().length ? source.trim().split(/\s+/).length : 0;
  const modUri = uri(moduleUri(repoRoot, filePath));
  const quads: Quad[] = moduleBaseQuads(repoRoot, filePath, pkgName, lineCount);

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

async function indexSolidityFile(repoRoot: string, filePath: string, pkgName: string): Promise<Quad[]> {
  const quads: Quad[] = [];
  const graph = 'did:dkg:context-graph:dev-coordination';
  const modUri = uri(moduleUri(repoRoot, filePath));

  const source = await readFile(filePath, 'utf-8');
  const lineCount = source.split('\n').length;
  quads.push(...moduleBaseQuads(repoRoot, filePath, pkgName, lineCount));

  // Imports
  const importRe = /import\s+.*?from\s+["'](.+?)["']/g;
  let match;
  while ((match = importRe.exec(source))) {
    const importPath = match[1];
    if (importPath.startsWith('.')) {
      const resolved = join(dirname(filePath), importPath);
      quads.push({ subject: modUri, predicate: uri(`${DEVGRAPH}imports`), object: uri(moduleUri(repoRoot, resolved)), graph });
    }
  }

  // Contracts
  const contractRe = /^\s*(?:abstract\s+)?contract\s+(\w+)(?:\s+is\s+([^{]+))?\s*\{/gm;
  while ((match = contractRe.exec(source))) {
    const contractName = match[1];
    const parents = match[2]?.split(',').map(s => s.trim()).filter(Boolean) ?? [];
    const contractUri = uri(symbolUri(repoRoot, filePath, contractName, 'contract'));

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
    const funcUri = uri(symbolUri(repoRoot, filePath, funcName, 'fn'));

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
      const contractUri = uri(symbolUri(repoRoot, filePath, contractMatch[1], 'contract'));
      quads.push({ subject: contractUri, predicate: uri(`${DEVGRAPH}emitsEvent`), object: literal(eventName), graph });
    }
  }

  return quads;
}

// ---------------------------------------------------------------------------
// Directory walker
// ---------------------------------------------------------------------------

function isModuleScope(pkg: Record<string, unknown>) {
  return Object.keys(pkg).length === 1 && (pkg.type === 'module' || pkg.type === 'commonjs');
}

async function* walkFiles(
  dir: string, extensions: Set<string>, boundary?: (dir: string) => Promise<boolean>,
): AsyncGenerator<string> {
  // Only declared packages own code. Never absorb a nested package's files
  // into its parent even if it was omitted from the workspace selectors.
  if (await boundary?.(dir)) return;
  const skipDirs = new Set(['node_modules', 'dist', '.git', 'artifacts', 'cache', 'typechain-types', 'deployments']);

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);

    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      yield* walkFiles(full, extensions, boundary);
    } else if (entry.isFile() && extensions.has(extname(entry.name))) {
      yield full;
    }
  }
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
  indexFile: (repoRoot: string, filePath: string, pkgName: string) => Promise<Quad[]>;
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

const CONTENT_EXTRACTOR: LanguageExtractor = {
  id: 'content',
  roots: ['.'],
  extensions: new Set(['.md', '.txt', '.json', '.yaml', '.yml']),
  indexFile: indexContentFile,
};

export async function indexRepository(repoRoot: string, options: IndexOptions = {}): Promise<IndexResult> {
  const allQuads: Quad[] = [];
  let moduleCount = 0;
  let functionCount = 0;
  let classCount = 0;
  let contractCount = 0;
  const includeContent = options.includeContent ?? false;
  const solidityAst = options.solidityAst ?? false;

  // Index packages
  const { packages, quads: pkgQuads, boundary } = await indexPackages(repoRoot);
  allQuads.push(...pkgQuads);

  for (const pkg of packages) {
    const pkgDir = join(repoRoot, pkg.path);
    const roots = new Map<string, Map<string, LanguageExtractor>>();
    for (const extractor of CODE_EXTRACTORS) {
      for (const root of pkg.path === '.' ? ['.'] : extractor.roots) {
        const byExtension = roots.get(root) ?? new Map<string, LanguageExtractor>();
        for (const ext of extractor.extensions) byExtension.set(ext, extractor);
        roots.set(root, byExtension);
      }
    }
    const files = new Map(CODE_EXTRACTORS.map(extractor => [extractor.id, new Set<string>()]));
    const nested = (dir: string) => dir === pkgDir ? Promise.resolve(false) : boundary(dir);
    for (const [root, dispatch] of roots) {
      for await (const file of walkFiles(join(pkgDir, root), new Set(dispatch.keys()), nested)) {
        if (!file.endsWith('.d.ts')) files.get(dispatch.get(extname(file))!.id)!.add(file);
      }
    }

    // Hardhat build-info can include other packages and can omit fresh
    // files. Admit only owned candidates and consume only emitted sources.
    if (solidityAst && existsSync(join(pkgDir, 'artifacts', 'build-info'))) {
      try {
        const { indexSolidityBuildInfo } = await import('./indexer-solidity-ast.js');
        const owned = files.get('solidity')!;
        const result = await indexSolidityBuildInfo(repoRoot, pkgDir, pkg.name, owned);
        allQuads.push(...result.quads);
        moduleCount += result.sourceCount;
        functionCount += result.functionCount;
        contractCount += result.contractCount;
        for (const file of result.handledFiles) owned.delete(file);
      } catch (err) {
        process.stderr.write(`Warning [solidity-ast]: could not index ${pkg.name}: ${err}\n`);
      }
    }
    // Keep the established language order regardless of directory entry order.
    for (const extractor of CODE_EXTRACTORS) {
      for (const file of files.get(extractor.id)!) {
        try {
          const quads = await extractor.indexFile(repoRoot, file, pkg.name);
          allQuads.push(...quads);
          moduleCount++;
          functionCount += quads.filter(q => q.object === uri(`${DEVGRAPH}Function`)).length;
          classCount += quads.filter(q => q.object === uri(`${DEVGRAPH}Class`)).length;
          contractCount += quads.filter(q => q.object === uri(`${DEVGRAPH}Contract`)).length;
        } catch (err) {
          process.stderr.write(`Warning [${extractor.id}]: could not index ${relative(repoRoot, file)}: ${err}\n`);
        }
      }
    }
  }

  if (includeContent) {
    for await (const file of walkFiles(repoRoot, CONTENT_EXTRACTOR.extensions)) {
      try {
        const quads = await CONTENT_EXTRACTOR.indexFile(repoRoot, file, 'repo');
        allQuads.push(...quads);
        moduleCount++;
      } catch (err) {
        process.stderr.write(`Warning [content]: could not index ${relative(repoRoot, file)}: ${err}\n`);
      }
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
