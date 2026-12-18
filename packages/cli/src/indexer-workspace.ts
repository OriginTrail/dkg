// SPDX-License-Identifier: Apache-2.0
import { readFile, readdir, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname, relative, isAbsolute, win32, sep, matchesGlob } from 'node:path';
import yaml from 'js-yaml';

function isModuleScope(pkg: Record<string, unknown>) {
  return Object.keys(pkg).length === 1 && (pkg.type === 'module' || pkg.type === 'commonjs');
}

interface PkgInfo {
  name: string;
  path: string;
  deps: [string, unknown][];
}

export async function discoverWorkspace(repoRoot: string) {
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
      || value === '!' || win32.isAbsolute(value.replace(/^!/, '')) || value.split(/[\\/]/).includes('..'))) {
    throw new Error('Expected repository-relative package selectors in pnpm-workspace.yaml');
  }
  const patterns: string[] = selectors.length ? selectors : ['.'];
  const excluded = patterns.filter(p => p.startsWith('!')).map(p => p.slice(1).replace(/^\.\//, ''));
  const isExcluded = (path: string) => excluded.some(pattern => matchesGlob(path || '.', pattern));
  const root = repoRoot;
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

  async function boundary(dir: string, hasManifest: boolean) {
    if (!hasManifest) return false;
    const path = join(dir, 'package.json');
    let real: string;
    try { real = await checkedPath(path); }
    catch (error) {
      // A dangling manifest still marks a boundary. Escapes and permission
      // errors are not missing paths and must be surfaced.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw error;
    }
    const pkg = await readManifest(real);
    // A type-only manifest controls Node's loader, not module ownership.
    return !pkg || !isModuleScope(pkg);
  }

  async function addPackage(pkgDir: string) {
    if (isExcluded(relative(root, pkgDir))) return;
    const path = join(pkgDir, 'package.json');
    if (!existsSync(path)) return;
    const directory = await checkedPath(pkgDir);
    if (isExcluded(relative(root, directory))) return;
    const manifest = await checkedPath(path);
    if (visited.has(directory)) return;
    visited.add(directory);
    const pkg = await readManifest(manifest);
    if (!pkg) return;
    const pkgPath = relative(root, directory) || '.';
    const name = typeof pkg.name === 'string' ? pkg.name.trim() : '';
    if (!name && pkgPath !== '.') return;
    if (name) workspacePkgNames.add(name);
    const deps = Object.entries({ ...Object(pkg.dependencies), ...Object(pkg.devDependencies) });
    packages.push({ name, path: pkgPath, deps });
  }

  for (const pattern of patterns) {
    if (pattern.startsWith('!')) continue;
    if (pattern.endsWith('/*')) {
      const baseDir = join(repoRoot, pattern.slice(0, -2));
      if (isExcluded(relative(root, baseDir)) || !existsSync(baseDir)) continue;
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

  return {
    async *scanPackage(dir: string, root: string, extensions: Pick<Set<string>, 'has'>) {
      const scanRoot = join(dir, root);
      if (!existsSync(scanRoot)) return;
      await checkedPath(scanRoot);
      yield* walkFiles(scanRoot, extensions, (candidate, hasManifest) =>
        candidate === dir ? Promise.resolve(false) : boundary(candidate, hasManifest));
    },
    packages: packages.map(({ deps, ...pkg }) => ({
      ...pkg,
      dependencies: deps.filter(([name, spec]) =>
        workspacePkgNames.has(name) || (typeof spec === 'string' && spec.startsWith('workspace:')),
      ).map(([name]) => name),
    })),
  };
}

export async function* walkFiles(
  dir: string, extensions: Pick<Set<string>, 'has'>, boundary?: (dir: string, hasManifest: boolean) => Promise<boolean>,
): AsyncGenerator<string> {
  // Only declared packages own code. Never absorb a nested package's files
  // into its parent even if it was omitted from the workspace selectors.
  const skipDirs = new Set(['node_modules', 'dist', '.git', 'artifacts', 'cache', 'typechain-types', 'deployments']);

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  if (await boundary?.(dir, entries.some(entry => entry.name === 'package.json'))) return;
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
