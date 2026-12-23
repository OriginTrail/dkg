// SPDX-License-Identifier: Apache-2.0
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, extname, relative, isAbsolute, win32, sep, matchesGlob } from 'node:path';
import yaml from 'js-yaml';

function classifyManifest(value: Record<string, unknown>) {
  // The graph knows a package by its name. A nested manifest without one can't
  // own files: it tells tools how to treat a folder of the package around it,
  // such as its module format, import aliases or entry point. A bare private
  // flag says nothing about the files and only marks the folder off.
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  const marker = value.private === true && Object.keys(value).length === 1;
  return { kind: name ? 'package' : marker ? 'private' : 'scope', name, value } as const;
}

interface PkgInfo {
  name: string;
  path: string;
  deps: [string, unknown][];
}

export async function discoverWorkspace<T>(repoRoot: string, roots: ReadonlyMap<string, ReadonlyMap<string, T>>) {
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
  const patterns: string[] = (selectors.length ? selectors : ['.']).map((selector: string) => {
    const negated = selector.startsWith('!');
    const parts = selector.slice(negated ? 1 : 0).split('/').filter(part => part && part !== '.');
    return (negated ? '!' : '') + (parts.join('/') || '.');
  });
  const excluded = patterns.filter(p => p.startsWith('!')).map(p => p.slice(1));
  const isExcluded = (path: string) => excluded.some(pattern => matchesGlob(path || '.', pattern));
  const root = repoRoot;
  /** Each package's folder and the paths that selected it. */
  const visited = new Map<string, string[]>();
  const aliases = new Map<string, string>();
  function outsideRoot(actual: string) {
    const rel = relative(root, actual);
    return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
  }
  async function checkedPath(path: string) {
    const actual = await realpath(path);
    if (outsideRoot(actual)) {
      throw new Error('Expected repository-relative package selectors in pnpm-workspace.yaml');
    }
    return actual;
  }

  const workspacePkgNames = new Set<string>();
  type Manifest = { kind: 'absent' | 'invalid' } | ReturnType<typeof classifyManifest>;
  const snapshots = new Map<string, Manifest>();
  async function inspectManifest(dir: string): Promise<Manifest> {
    const path = join(dir, 'package.json');
    try { await lstat(path); }
    catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return { kind: 'absent' };
      throw error;
    }
    let real: string;
    try { real = await checkedPath(path); }
    catch (error) {
      // A dangling manifest still marks a boundary. Surface repository escapes.
      if (['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return { kind: 'invalid' };
      throw error;
    }
    const snapshot = snapshots.get(real);
    if (snapshot) return snapshot;
    let result: Manifest = { kind: 'invalid' };
    try {
      const value = JSON.parse(await readFile(real, 'utf-8'));
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        result = classifyManifest(value);
      }
    } catch { /* unreadable or malformed manifests still block traversal */ }
    snapshots.set(real, result);
    return result;
  }

  async function addPackage(pkgDir: string) {
    if (isExcluded(relative(root, pkgDir))) return;
    const manifest = await inspectManifest(pkgDir);
    if (!('value' in manifest)) return;
    const directory = await checkedPath(pkgDir);
    if (isExcluded(relative(root, directory))) return;
    if (pkgDir !== directory) aliases.set(pkgDir, directory);
    const selectedBy = visited.get(directory);
    if (selectedBy) { selectedBy.push(pkgDir); return; }
    const { kind, name, value: pkg } = manifest;
    const pkgPath = relative(root, directory) || '.';
    // Only the root is a package without a name.
    if (kind !== 'package' && pkgPath !== '.') return;
    visited.set(directory, [pkgDir]);
    if (name) workspacePkgNames.add(name);
    const deps = Object.entries({ ...Object(pkg.dependencies), ...Object(pkg.devDependencies) });
    packages.push({ name, path: pkgPath, deps });
  }

  // Expand one component at a time so every descent stays inside the
  // repository. A globstar matches zero or more directory levels but
  // never recursively follows symlinks or vendored dependency trees.
  async function expand(dir: string, parts: string[], index: number): Promise<void> {
    // Exclusions select packages. An excluded parent can still have a
    // selected child. Check containment at every step and filter both paths
    // at the leaf in addPackage.
    if (!existsSync(dir)) return;
    const excludedHere = dir !== root && isExcluded(relative(root, dir));
    if (excludedHere && (index === parts.length || outsideRoot(await realpath(dir)))) return;
    const actual = await checkedPath(dir);
    if (!(await lstat(actual)).isDirectory()) return;
    if (index === parts.length) return addPackage(dir);
    const part = parts[index]!;
    if (!/[*?[{(]/.test(part)) return expand(join(dir, part), parts, index + 1);
    const deep = part === '**';
    if (deep) await expand(dir, parts, index + 1);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (['node_modules', '.git', '.deps'].includes(entry.name) || !matchesGlob(entry.name, part)) continue;
      if (entry.isDirectory()) await expand(join(dir, entry.name), parts, deep ? index : index + 1);
      else if (entry.isSymbolicLink() && !deep) await expand(join(dir, entry.name), parts, index + 1);
    }
  }

  await addPackage(root);
  for (const pattern of patterns) {
    if (!pattern.startsWith('!')) await expand(root, pattern.split('/').filter(p => p && p !== '.'), 0);
  }

  /** `paths` are the places where the workspace shows `start`. */
  type Scan = { owner: string; start: string; paths: string[]; routes: ReadonlyMap<string, T> };
  // Enumerate checked links in the same deterministic order as physical roots.
  const plan: (Scan & { logicalRoot?: string; legacyRoot?: string; direct: boolean; singleFile?: boolean; sourceTree?: boolean })[] = [];
  // Reading a source tree and telling what was kept out of it follow the same rules.
  const isSource = (routes: ReadonlyMap<string, T>) => (name: string) => routes.has(extname(name)) && !name.endsWith('.d.ts');
  const policy = (routes: ReadonlyMap<string, T>, inContracts: boolean, links: string[]) =>
    ({ inContracts, contractLinks: routes.has('.sol') ? links : undefined });
  const leftOut = new Set<string>();
  // Contract links never lead a scan out of the repository or into dependencies.
  const isForeign = (target: string) => outsideRoot(target)
    || relative(root, target).split(sep).some(p => ['node_modules', '.deps', '.git'].includes(p));
  // Selectors exclude projects, which are folders with a manifest: by their real path or,
  // below a linked package or source folder, by all paths the workspace shows them under.
  // The manifest stays unread: nothing in an excluded project may fail the command.
  const isSkipped = async (dir: string, { start, paths }: Scan) => {
    const isBelow = dir.startsWith(start + sep);
    return (isExcluded(relative(root, dir))
      || (isBelow && paths.every(path => isExcluded(relative(root, path + dir.slice(start.length))))))
      && lstat(join(dir, 'package.json')).then(() => true, () => false);
  };
  // Whether a nested manifest ends a scan. If source files are lost from `entry`
  // on, and not because a selector excludes them, note the folder.
  async function boundary(candidate: string, scan: Scan, entry: string, inContracts: boolean) {
    if (candidate === scan.owner) return false;
    if (visited.has(candidate)) return true;
    // A package's own src/ or contracts/ belongs to it whatever the selectors say,
    // unless the manifest there has a name or can't be read.
    const own = visited.has(dirname(candidate)) && roots.has(basename(candidate));
    if (!own && await isSkipped(candidate, scan)) return true;
    const { kind } = await inspectManifest(candidate);
    if (kind === 'absent' || kind === 'scope' || (own && kind === 'private')) return false;
    // Look for a source file, or a contract link to one, without opening another manifest.
    const links: string[] = [];
    const files = walkFiles(entry, isSource(scan.routes), async dir => visited.has(dir) || isSkipped(dir, scan), policy(scan.routes, inContracts, links));
    let found = !(await files.next()).done;
    for (const link of links) {
      found ||= extname(link) === '.sol' && await realpath(link).then(target => !isForeign(target), () => false);
    }
    const path = relative(root, candidate);
    if (found) leftOut.add(kind === 'invalid' ? `${path} (unreadable)` : path);
    return true;
  }
  const plannedLinks = new Set<string>();
  const contractTargets = new Set<string>();
  async function prepareRoot(dir: string, route: string, routes: ReadonlyMap<string, T>, nestedContract = false) {
    const scanRoot = join(dir, route);
    if (!existsSync(scanRoot)) return;
    // Explicit roots are configuration. Incidental links found during a walk
    // are optional, and an external target must never enter the scan plan.
    const canonical = nestedContract ? await realpath(scanRoot) : await checkedPath(scanRoot);
    if (nestedContract && isForeign(canonical)) return;
    const sourceTree = nestedContract || route === 'contracts';
    // A nested link is followed once for all packages, so only its real path counts.
    const paths = nestedContract ? [canonical] : visited.get(dir)!.map(path => join(path, route));
    let owner = dir;
    let singleFile = false;
    if (canonical !== scanRoot) {
      if (nestedContract) {
        if (plannedLinks.has(scanRoot)) return;
        plannedLinks.add(scanRoot);
        const target = await lstat(canonical);
        singleFile = target.isFile() && extname(scanRoot) === '.sol' && extname(canonical) === '.sol' && routes.has('.sol');
        if (!singleFile && !target.isDirectory()) return;
      }
      // Negative package selectors have already filtered the owners. A
      // manifest-free target is still part of the selected source route.
      const folder = singleFile ? dirname(canonical) : canonical;
      for (let parent = folder; parent !== dir; parent = dirname(parent)) {
        // The physical package may never scan this subtree itself (e.g.
        // lib/ instead of src/). Register the checked route under its owner.
        if (visited.has(parent)) { owner = parent; break; }
        if (await boundary(parent, { owner: dir, start: canonical, paths, routes }, folder, sourceTree)) return;
        // A manifest-free workspace does not own an aliased source tree.
        // checkedPath has already proved the target stays inside the repo.
        if (parent === repoRoot) break;
      }
      aliases.set(scanRoot, canonical);
      if (nestedContract) {
        const targetKey = JSON.stringify([owner, canonical, singleFile, [...routes.keys()].sort()]);
        if (contractTargets.has(targetKey)) return;
        contractTargets.add(targetKey);
      }
    }
    // The recursive repository walk covers physical roots. Checked
    // aliases can still lead into a hidden directory that walk skips.
    if (dir === repoRoot && canonical === scanRoot) return;
    // Older indexers entered a declared source root under its logical name.
    // Nested links were never historical roots, and cannot rename their targets.
    const logicalRoot = !nestedContract && owner === dir && canonical !== scanRoot ? scanRoot : undefined;
    // A root source link can cross into a selected member's lib/. Keep
    // its published spelling separate from physical ownership and imports.
    const legacyRoot = !nestedContract && dir === repoRoot && owner !== dir ? scanRoot : undefined;
    plan.push({ owner, start: canonical, paths, logicalRoot, legacyRoot, singleFile, direct: false, sourceTree, routes });
  }
  const entryRoutes = new Map<string, T>();
  for (const routes of roots.values()) for (const [extension, extractor] of routes) entryRoutes.set(extension, extractor);
  // Resolve competing source aliases deterministically before emitting a
  // file. Physical packages are protected by the manifest boundary above.
  for (const pkg of [...packages].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    const dir = join(repoRoot, pkg.path);
    plan.push({ owner: dir, start: dir, paths: [dir], direct: dir !== repoRoot, routes: entryRoutes });
    for (const [route, routes] of roots) await prepareRoot(dir, route, routes);
  }

  function canonicalTarget(file: string): string {
    const used = new Set<string>();
    // Apply the most specific checked prefix at each step. A package alias
    // can land on a second, independently checked source-root alias.
    while (used.size < aliases.size) {
      let dir = file;
      while (dir !== root && dirname(dir) !== dir && !aliases.has(dir)) dir = dirname(dir);
      const target = aliases.get(dir);
      if (!target || used.has(dir)) break;
      used.add(dir);
      file = join(target, relative(dir, file));
    }
    return file;
  }
  // New checked aliases can append routes while walking a contract tree.
  // Finish that traversal before exposing the resolver to any consumer.
  const discovered = new Map<string, { file: string; owner: string; extractor: T; declaredPath?: string; legacyPath?: string }>();
  for (const scan of plan) {
    const { start, logicalRoot, legacyRoot, owner, direct, sourceTree = false, routes, singleFile } = scan;
    const links: string[] = [];
    const files = singleFile ? [start] : walkFiles(start, isSource(routes), async (candidate, entries, inContracts) => {
      if (candidate === owner || !entries.some(entry => entry.name === 'package.json')) return false;
      return boundary(candidate, scan, candidate, inContracts);
    }, { ...policy(routes, sourceTree, links), recursive: !direct });
    for await (const file of files) {
      const source = discovered.get(file) ?? { file, owner, extractor: routes.get(extname(file))! };
      if (logicalRoot && source.owner === owner) source.declaredPath ??= join(logicalRoot, relative(start, file));
      if (legacyRoot && source.owner === owner) source.legacyPath ??= join(legacyRoot, relative(start, file));
      discovered.set(file, source);
    }
    // Only discovery extends the work list, after the current walk ends.
    if (links.length && routes.has('.sol')) {
      const solidity = new Map([['.sol', routes.get('.sol')!]]);
      for (const link of links.sort()) await prepareRoot(owner, relative(owner, link), solidity, true);
    }
  }
  return {
    canonicalTarget,
    leftOut: [...leftOut].sort(),
    sources: [...discovered.values()],
    packages: packages.map(({ deps, ...pkg }) => ({
      ...pkg,
      dependencies: deps.filter(([name, spec]) =>
        workspacePkgNames.has(name) || (typeof spec === 'string' && spec.startsWith('workspace:')),
      ).map(([name]) => name),
    })),
  };
}

interface ScanPolicy {
  readonly recursive?: boolean;
  readonly inContracts?: boolean;
  /** Only source discovery follows nested contract links. Document scans never do. */
  readonly contractLinks?: string[];
}

export async function* walkFiles(
  dir: string, accepts: (name: string) => boolean,
  boundary?: (dir: string, entries: readonly { name: string }[], inContracts: boolean) => Promise<boolean>,
  { recursive = true, inContracts = false, contractLinks }: ScanPolicy = {},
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

  if (await boundary?.(dir, entries, inContracts)) return;
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === '.deps' || (entry.name.startsWith('.') && !inContracts)) continue;
    const full = join(dir, entry.name);

    if (entry.isDirectory()) {
      if (!recursive || entry.name === 'node_modules' || (!inContracts && skipDirs.has(entry.name))) continue;
      // Generated Hardhat directories are siblings of contracts/. A source
      // such as contracts/cache/Token.sol is part of the contract tree.
      yield* walkFiles(full, accepts, boundary, {
        inContracts: inContracts || (entry.name === 'contracts' && contractLinks !== undefined),
        contractLinks,
      });
    } else if (inContracts && entry.isSymbolicLink() && entry.name !== 'node_modules') {
      contractLinks?.push(full);
    } else if (entry.isFile() && accepts(entry.name)) {
      yield full;
    }
  }
}
