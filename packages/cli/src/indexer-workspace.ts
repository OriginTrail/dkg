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

  /**
   * `paths` are the places where the workspace shows `start`. A scan behind links in
   * contracts trees has a `trail`: the trees on its path, each with the link out of it.
   */
  type Scan = {
    owner: string; start: string; paths: string[]; routes: ReadonlyMap<string, T>;
    sourceTree?: boolean; singleFile?: boolean; trail?: [tree: string, link: string][];
  };
  // Enumerate checked links in the same deterministic order as physical roots.
  const plan: (Scan & { logicalRoot?: string; legacyRoot?: string; direct: boolean })[] = [];
  // Reading a source tree and telling what was kept out of it follow the same rules.
  const isSource = (routes: ReadonlyMap<string, T>) => (name: string) => routes.has(extname(name)) && !name.endsWith('.d.ts');
  const policy = (routes: ReadonlyMap<string, T>, inContracts: boolean, links: string[]) =>
    ({ inContracts, contractLinks: routes.has('.sol') ? links : undefined });
  const leftOut = new Set<string>();
  /** Left-out folders without a source file of their own, and the contract links in them. */
  const leftOutLinks: { note: string; links: string[]; scan: Scan }[] = [];
  // Contract links never lead a scan out of the repository or into dependencies.
  const isForeign = (target: string) => outsideRoot(target)
    || relative(root, target).split(sep).some(p => ['node_modules', '.deps', '.git'].includes(p));
  // Selectors exclude projects, which are folders with a manifest: by their real path or,
  // below a linked package or source folder, by all paths the workspace shows them under.
  // For a link in a contracts tree, that includes the folder it leads to.
  // The manifest stays unread: nothing in an excluded project may fail the command.
  const isSkipped = async (dir: string, { start, paths, trail }: Scan) => {
    const isShown = dir.startsWith(start + sep) || (trail !== undefined && dir === start);
    return (isExcluded(relative(root, dir))
      || (isShown && paths.every(path => isExcluded(relative(root, path + dir.slice(start.length))))))
      && lstat(join(dir, 'package.json')).then(() => true, () => false);
  };
  // Whether the path of a scan already led through a folder. Its contents are read there.
  const isOnTrail = (dir: string, { trail = [] }: Scan) =>
    trail.some(([tree, link]) => (dir + sep).startsWith(tree + sep) && link.startsWith(dir + sep));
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
    // Look for a source file without opening another manifest.
    const links: string[] = [];
    const files = walkFiles(entry, isSource(scan.routes), async dir => visited.has(dir) || isSkipped(dir, scan), policy(scan.routes, inContracts, links));
    const path = relative(root, candidate);
    const note = kind === 'invalid' ? `${path} (unreadable)` : path;
    if (!(await files.next()).done) leftOut.add(note);
    else if (links.length) leftOutLinks.push({ note, links, scan });
    return true;
  }
  type EndsAt = (dir: string, scan: Scan, entry: string) => Promise<boolean>;
  // The package that owns the target of a link, unless a folder around the target ends the scan.
  async function findOwner(scan: Scan, endsAt: EndsAt) {
    const { owner, start, singleFile } = scan;
    const folder = singleFile ? dirname(start) : start;
    for (let parent = folder; parent !== owner; parent = dirname(parent)) {
      // The physical package may never scan this subtree itself (e.g.
      // lib/ instead of src/). Register the checked route under its owner.
      if (visited.has(parent)) return parent;
      if (await endsAt(parent, scan, folder)) return undefined;
      // A manifest-free workspace does not own an aliased source tree.
      // The target has already been proved to stay inside the repo.
      if (parent === repoRoot) break;
    }
    return owner;
  }
  // The scans that links in a contracts tree ask for. Incidental links found during a
  // walk are optional, and an external target must never enter the scan plan.
  async function* followLinks(links: string[], from: Scan, endsAt: EndsAt) {
    for (const link of links.sort()) {
      const start = await realpath(link).catch(() => undefined);
      if (!start || isForeign(start)) continue;
      const target = await lstat(start);
      const singleFile = target.isFile() && extname(link) === '.sol' && extname(start) === '.sol';
      if (!singleFile && !target.isDirectory()) continue;
      const scan: Scan = {
        owner: from.owner, start, singleFile, sourceTree: true,
        routes: new Map([['.sol', from.routes.get('.sol')!]]),
        paths: from.paths.map(path => path + link.slice(from.start.length)),
        // The walk of the whole repository reads less outside contracts/, so a link may lead back there.
        trail: from.sourceTree ? [...from.trail ?? [], [from.start, link]] : [],
      };
      yield { link, linked: scan, linkedOwner: await findOwner(scan, endsAt) };
    }
  }
  // Each path to a linked folder is scanned, since a selector can exclude folders by one
  // path and not by another. Links between linked folders can multiply the paths beyond
  // any use, so after a number of them only the real path counts.
  const MAX_LINK_PATHS = 50;
  function nextPath(scan: Scan, seen: Map<string, number>): Scan | undefined {
    if (isOnTrail(scan.start, scan)) return undefined;
    const key = JSON.stringify([scan.owner, scan.start]);
    const count = seen.get(key) ?? 0;
    const limit = scan.singleFile || !excluded.length ? 0 : MAX_LINK_PATHS;
    if (count > limit) return undefined;
    seen.set(key, count + 1);
    return count === limit ? { ...scan, paths: [scan.start] } : scan;
  }
  async function prepareRoot(dir: string, route: string, routes: ReadonlyMap<string, T>) {
    const scanRoot = join(dir, route);
    if (!existsSync(scanRoot)) return;
    // Explicit roots are configuration, so a link out of the repository is an error.
    const canonical = await checkedPath(scanRoot);
    const sourceTree = route === 'contracts';
    const scan: Scan = { owner: dir, start: canonical, paths: visited.get(dir)!.map(path => join(path, route)), routes, sourceTree };
    let owner: string | undefined = dir;
    if (canonical !== scanRoot) {
      // Negative package selectors have already filtered the owners. A
      // manifest-free target is still part of the selected source route.
      owner = await findOwner(scan, (parent, linked, entry) => boundary(parent, linked, entry, sourceTree));
      if (!owner) return;
      aliases.set(scanRoot, canonical);
    }
    // The recursive repository walk covers physical roots. Checked
    // aliases can still lead into a hidden directory that walk skips.
    if (dir === repoRoot && canonical === scanRoot) return;
    // Older indexers entered a declared source root under its logical name.
    // Nested links were never historical roots, and cannot rename their targets.
    const logicalRoot = owner === dir && canonical !== scanRoot ? scanRoot : undefined;
    // A root source link can cross into a selected member's lib/. Keep
    // its published spelling separate from physical ownership and imports.
    const legacyRoot = dir === repoRoot && owner !== dir ? scanRoot : undefined;
    plan.push({ ...scan, owner, logicalRoot, legacyRoot, direct: false });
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
  const linkPaths = new Map<string, number>();
  for (const scan of plan) {
    const { start, logicalRoot, legacyRoot, owner, direct, sourceTree = false, routes, singleFile } = scan;
    const links: string[] = [];
    const files = singleFile ? [start] : walkFiles(start, isSource(routes), async (candidate, entries, inContracts) => {
      if (isOnTrail(candidate, scan)) return true;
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
    for await (const { link, linked, linkedOwner } of followLinks(links, scan, (parent, to, entry) => boundary(parent, to, entry, true))) {
      // Another path can still show a folder that a selector excludes by this one,
      // so imports through the link keep their target.
      if (linkedOwner || (!isExcluded(relative(root, linked.start)) && await isSkipped(linked.start, linked))) aliases.set(link, linked.start);
      const next = linkedOwner && nextPath({ ...linked, owner: linkedOwner }, linkPaths);
      if (next) plan.push({ ...next, direct: false });
    }
  }
  // Whether links in a left-out folder lead to a contract that no scan has read.
  // Selectors count as they do above, but no other manifest is opened.
  async function losesContract(folderLinks: string[], from: Scan) {
    const seen = new Map<string, number>();
    const queue = [{ links: folderLinks, scan: from }];
    for (const { links, scan } of queue) {
      for await (const { linked, linkedOwner } of followLinks(links, scan, isSkipped)) {
        const next = linkedOwner && nextPath({ ...linked, owner: linkedOwner }, seen);
        if (!next) continue;
        const nested: string[] = [];
        const files = next.singleFile ? [next.start] : walkFiles(next.start, isSource(next.routes), async dir =>
          isOnTrail(dir, next) || (dir !== next.owner && visited.has(dir)) || isSkipped(dir, next), policy(next.routes, true, nested));
        for await (const file of files) if (!discovered.has(file)) return true;
        queue.push({ links: nested, scan: next });
      }
    }
    return false;
  }
  for (const { note, links, scan } of leftOutLinks) {
    if (!leftOut.has(note) && await losesContract(links, scan)) leftOut.add(note);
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
