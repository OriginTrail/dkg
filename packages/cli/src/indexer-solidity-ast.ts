/**
 * Solidity AST indexer — consumes Hardhat build-info JSON to produce a
 * richer devgraph: representation than the regex-based pass in indexer.ts.
 *
 * Input:  `<pkgDir>/artifacts/build-info/*.json` (Hardhat combined solc input/output).
 * Output: `Quad[]` extending the existing Contract/Function/Event vocabulary with:
 *   - StateVariable / Event / Error / Modifier as first-class classes
 *   - visibility, stateMutability, functionKind, isAbstract, isConstant,
 *     isImmutable, isVirtual, contractKind, license, solidityVersion, docstring
 *   - usesModifier (Function → Modifier), emitsEvent legacy string kept for
 *     back-compat, plus emits (Function → Event) when the body emits a known
 *     event definition
 *   - calls (Function → Function) within the same build-info via AST node id
 *     resolution — covers internal calls; cross-contract calls resolve when
 *     the callee is in the same build-info
 *
 * URI scheme (stable across regex and AST passes for Contract / Function):
 *   - Contract:      symbol:<repo-rel-path>/contract/<name>
 *   - Function:      symbol:<repo-rel-path>/fn/<name>#<astId>
 *   - Event:         symbol:<repo-rel-path>/event/<name>#<astId>
 *   - Error:         symbol:<repo-rel-path>/error/<name>#<astId>
 *   - Modifier:      symbol:<repo-rel-path>/modifier/<name>#<astId>
 *   - StateVariable: symbol:<repo-rel-path>/var/<name>#<astId>
 *
 * The AST id suffix on functions disambiguates overloads and anonymous kinds
 * (constructor/receive/fallback) while leaving a stable, reproducible URI.
 */

import { readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  Quad,
  DEVGRAPH_NS, RDF_TYPE_IRI, DEFAULT_GRAPH,
  uri, literal, intLiteral, boolLiteral,
  type SourceIdentity, type SourceOwner,
} from './indexer.js';

// ---------------------------------------------------------------------------
// solc AST shapes (loose — we only read the subset we need)
// ---------------------------------------------------------------------------

interface AstNode {
  id: number;
  nodeType: string;
  src?: string;
  [key: string]: unknown;
}

interface SourceUnit extends AstNode {
  nodeType: 'SourceUnit';
  absolutePath: string;
  license?: string;
  nodes: AstNode[];
}

interface BuildInfo {
  input?: { sources?: Record<string, { content?: string }> };
  solcVersion: string;
  output: { sources: Record<string, { ast: SourceUnit; id?: number }> };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function natSpec(node: AstNode): string | null {
  const doc = node.documentation;
  if (!doc) return null;
  if (typeof doc === 'string') return doc;
  if (typeof doc === 'object' && doc !== null && 'text' in doc) {
    const text = (doc as { text?: unknown }).text;
    return typeof text === 'string' ? text.trim() : null;
  }
  return null;
}

function decodeParameters(parameters: AstNode | undefined) {
  if (parameters != null && (typeof parameters !== 'object' || Array.isArray(parameters))) {
    throw new Error('Malformed Solidity parameter list');
  }
  const items = parameters?.parameters ?? [];
  if (!Array.isArray(items)) throw new Error('Malformed Solidity parameter list');
  const decoded = items.map((p: AstNode) => {
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('Malformed Solidity parameter');
    const type = typeString(p) ?? (p.typeName as { name?: unknown } | undefined)?.name ?? null;
    if (type !== null && typeof type !== 'string') throw new Error('Malformed Solidity parameter type');
    if (p.name !== undefined && typeof p.name !== 'string') throw new Error('Malformed Solidity parameter name');
    return { type, name: p.name ?? '' };
  });
  return {
    types: decoded.map(p => p.type),
    display: decoded.map(p => [p.type ?? '<?>', p.name].filter(Boolean).join(' ')).join(', '),
  };
}

function typeString(node: AstNode): string | null {
  const td = node.typeDescriptions;
  if (td == null) return null;
  if (typeof td !== 'object' || Array.isArray(td)) throw new Error('Malformed Solidity type description');
  const type = (td as { typeString?: unknown }).typeString;
  if (type == null) return null;
  if (typeof type !== 'string') throw new Error('Malformed Solidity type string');
  return type;
}

// Walk an AST subtree and invoke `visitor` on each descendant. Safe against
// the handful of non-node shapes that show up (arrays, primitives, nulls).
function walk(node: unknown, visitor: (n: AstNode) => void): void {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visitor);
    return;
  }
  if (typeof node !== 'object') return;
  const asNode = node as AstNode;
  if (typeof asNode.nodeType === 'string') visitor(asNode);
  for (const key of Object.keys(node as Record<string, unknown>)) {
    if (key === 'typeDescriptions' || key === 'src' || key === 'nodeType' || key === 'nameLocation') continue;
    walk((node as Record<string, unknown>)[key], visitor);
  }
}

function extractPragmaVersion(sourceUnit: SourceUnit): string | null {
  for (const n of sourceUnit.nodes) {
    if (n.nodeType === 'PragmaDirective') {
      const literals = (n as { literals?: string[] }).literals;
      if (Array.isArray(literals) && literals[0] === 'solidity') {
        return literals.slice(1).join(' ').replace(/\s+/g, ' ').trim();
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Main pass — per build-info file
// ---------------------------------------------------------------------------

interface IndexContext {
  identity: SourceIdentity;
  quads: Quad[];
  symbols: Declaration[];
  references: Reference[];
}

interface Reference {
  subject: string;
  relation: 'inherits' | 'usesModifier' | 'calls' | 'emits';
  kind: 'contract' | 'modifier' | 'fn' | 'event';
  id?: number;
  fallback?: string;
}

function emit(ctx: IndexContext, q: Quad): void {
  ctx.quads.push(q);
}

function t(ctx: IndexContext, subject: string, predicate: string, object: string): Quad {
  return { subject, predicate, object, graph: DEFAULT_GRAPH };
}

function typeUri(cls: string): string { return `${DEVGRAPH_NS}${cls}`; }
function predUri(p: string): string { return `${DEVGRAPH_NS}${p}`; }

function filePathFromAbsolute(ctx: { repoRoot: string; pkgDir: string }, absolutePath: string): string | null {
  // Hardhat's `absolutePath` is relative to the Hardhat root (= pkgDir).
  // Skip anything outside `contracts/` — that's dependency code (OZ, solady…).
  if (typeof absolutePath !== 'string' || !absolutePath.startsWith('contracts/') || absolutePath.split('/').some(part => !part || part === '..' || part === '.')
    || absolutePath.includes('\\')) return null;
  const full = join(ctx.pkgDir, absolutePath);
  return relative(ctx.repoRoot, full).replace(/\\/g, '/');
}

// Solc numbers declarations independently per compilation. A named member's
// input types distinguish overloads without depending on parameter names.
interface Declaration {
  id: number;
  key: string;
  kind: string;
  target: string;
}

// Register the same URI the emitter will actually define. Stage references
// separately until all selected definitions across compilations are known.
function declareSymbol(
  ctx: IndexContext, node: AstNode, contract: string, kind: string, name: string, types: readonly (string | null)[] = [],
) {
  if (!Number.isSafeInteger(node.id)) throw new Error('Missing declaration ID');
  if (typeof contract !== 'string' || typeof name !== 'string') throw new Error('Malformed Solidity declaration name');
  const target = ctx.identity.symbolUri(name || '_', kind, kind === 'contract' ? undefined : node.id);
  ctx.symbols.push({ id: node.id, kind, target, key: JSON.stringify([contract, kind, name, types]) });
  return { target };
}

function emitSourceQuads(ctx: IndexContext, src: SourceUnit, repoRelPath: string): void {
  const modUri = uri(ctx.identity.moduleUri);
  const solcVersion = extractPragmaVersion(src);

  emit(ctx, t(ctx, modUri, RDF_TYPE_IRI, typeUri('CodeModule')));
  emit(ctx, t(ctx, modUri, predUri('path'), literal(repoRelPath)));
  emit(ctx, t(ctx, modUri, predUri('containedIn'), ctx.identity.owner.packageId));
  if (src.license) emit(ctx, t(ctx, modUri, predUri('license'), literal(src.license)));
  if (solcVersion) emit(ctx, t(ctx, modUri, predUri('solidityVersion'), literal(solcVersion)));

  for (const node of src.nodes) {
    if (node.nodeType !== 'ContractDefinition') continue;
    emitContractQuads(ctx, node as AstNode & {
      name: string; nodes: AstNode[];
      baseContracts?: Array<{ baseName?: { name?: string; referencedDeclaration?: number } }>;
      contractKind?: string; abstract?: boolean;
      linearizedBaseContracts?: number[];
    }, modUri, solcVersion);
  }
}

function emitContractQuads(
  ctx: IndexContext,
  contract: AstNode & {
    name: string; nodes: AstNode[];
    baseContracts?: Array<{ baseName?: { name?: string; referencedDeclaration?: number } }>;
    contractKind?: string; abstract?: boolean;
  },
  modUri: string,
  solcVersion: string | null,
): void {
  const { target: cUri } = declareSymbol(ctx, contract, contract.name, 'contract', contract.name);

  emit(ctx, t(ctx, cUri, RDF_TYPE_IRI, typeUri('Contract')));
  emit(ctx, t(ctx, cUri, predUri('name'), literal(contract.name)));
  emit(ctx, t(ctx, cUri, predUri('definedIn'), modUri));
  if (contract.contractKind) emit(ctx, t(ctx, cUri, predUri('contractKind'), literal(contract.contractKind)));
  if (typeof contract.abstract === 'boolean') emit(ctx, t(ctx, cUri, predUri('isAbstract'), boolLiteral(contract.abstract)));
  if (solcVersion) emit(ctx, t(ctx, cUri, predUri('solidityVersion'), literal(solcVersion)));
  const doc = natSpec(contract);
  if (doc) emit(ctx, t(ctx, cUri, predUri('docstring'), literal(doc)));

  // Inheritance — resolve to Contract URIs after selection when possible; fall
  // back to string literal (matches the existing regex indexer's behaviour).
  for (const base of contract.baseContracts ?? []) {
    ctx.references.push({ subject: cUri, relation: 'inherits', kind: 'contract',
      id: base.baseName?.referencedDeclaration, fallback: base.baseName?.name ? literal(base.baseName.name) : undefined });
  }

  for (const member of contract.nodes) {
    switch (member.nodeType) {
      case 'VariableDeclaration':
        emitStateVariableQuads(ctx, member, cUri, modUri, contract.name);
        break;
      case 'EventDefinition':
        emitEventQuads(ctx, member, cUri, modUri, contract.name);
        break;
      case 'ErrorDefinition':
        emitErrorQuads(ctx, member, cUri, modUri, contract.name);
        break;
      case 'ModifierDefinition':
        emitModifierQuads(ctx, member, cUri, modUri, contract.name);
        break;
      case 'FunctionDefinition':
        emitFunctionQuads(ctx, member, cUri, modUri, contract.name);
        break;
    }
  }
}

function emitStateVariableQuads(ctx: IndexContext, node: AstNode, cUri: string, modUri: string, contract: string): void {
  const v = node as AstNode & {
    name?: string; constant?: boolean; mutability?: string; visibility?: string;
  };
  const { target: u } = declareSymbol(ctx, node, contract, 'var', v.name ?? '_');
  emit(ctx, t(ctx, u, RDF_TYPE_IRI, typeUri('StateVariable')));
  if (v.name) emit(ctx, t(ctx, u, predUri('name'), literal(v.name)));
  emit(ctx, t(ctx, u, predUri('definedIn'), modUri));
  emit(ctx, t(ctx, cUri, predUri('hasMethod'), u)); // not literally a method — reuse the 'member of class' slot
  const type = typeString(node);
  if (type) emit(ctx, t(ctx, u, predUri('variableType'), literal(type)));
  if (v.visibility) emit(ctx, t(ctx, u, predUri('visibility'), literal(v.visibility)));
  emit(ctx, t(ctx, u, predUri('isConstant'), boolLiteral(v.constant === true)));
  emit(ctx, t(ctx, u, predUri('isImmutable'), boolLiteral(v.mutability === 'immutable')));
  const doc = natSpec(node);
  if (doc) emit(ctx, t(ctx, u, predUri('docstring'), literal(doc)));
}

function emitEventQuads(ctx: IndexContext, node: AstNode, cUri: string, modUri: string, contract: string): void {
  const e = node as AstNode & { name?: string; parameters?: AstNode };
  const { types, display: params } = decodeParameters(e.parameters);
  const { target: u } = declareSymbol(ctx, node, contract, 'event', e.name ?? '_', types);
  emit(ctx, t(ctx, u, RDF_TYPE_IRI, typeUri('Event')));
  if (e.name) emit(ctx, t(ctx, u, predUri('name'), literal(e.name)));
  emit(ctx, t(ctx, u, predUri('definedIn'), modUri));
  emit(ctx, t(ctx, cUri, predUri('hasMethod'), u));
  // Retain the legacy string form on the Contract for back-compat with existing queries.
  if (e.name) emit(ctx, t(ctx, cUri, predUri('emitsEvent'), literal(e.name)));
  if (params) emit(ctx, t(ctx, u, predUri('parameter'), literal(params)));
  const doc = natSpec(node);
  if (doc) emit(ctx, t(ctx, u, predUri('docstring'), literal(doc)));
}

function emitErrorQuads(ctx: IndexContext, node: AstNode, cUri: string, modUri: string, contract: string): void {
  const e = node as AstNode & { name?: string; parameters?: AstNode };
  const { types, display: params } = decodeParameters(e.parameters);
  const { target: u } = declareSymbol(ctx, node, contract, 'error', e.name ?? '_', types);
  emit(ctx, t(ctx, u, RDF_TYPE_IRI, typeUri('Error')));
  if (e.name) emit(ctx, t(ctx, u, predUri('name'), literal(e.name)));
  emit(ctx, t(ctx, u, predUri('definedIn'), modUri));
  emit(ctx, t(ctx, cUri, predUri('hasMethod'), u));
  if (params) emit(ctx, t(ctx, u, predUri('parameter'), literal(params)));
  const doc = natSpec(node);
  if (doc) emit(ctx, t(ctx, u, predUri('docstring'), literal(doc)));
}

function emitModifierQuads(ctx: IndexContext, node: AstNode, cUri: string, modUri: string, contract: string): void {
  const m = node as AstNode & { name?: string; parameters?: AstNode; virtual?: boolean };
  const { types, display: params } = decodeParameters(m.parameters);
  const { target: u } = declareSymbol(ctx, node, contract, 'modifier', m.name ?? '_', types);
  emit(ctx, t(ctx, u, RDF_TYPE_IRI, typeUri('Modifier')));
  if (m.name) emit(ctx, t(ctx, u, predUri('name'), literal(m.name)));
  emit(ctx, t(ctx, u, predUri('definedIn'), modUri));
  emit(ctx, t(ctx, cUri, predUri('hasMethod'), u));
  if (params) emit(ctx, t(ctx, u, predUri('parameter'), literal(params)));
  if (typeof m.virtual === 'boolean') emit(ctx, t(ctx, u, predUri('isVirtual'), boolLiteral(m.virtual)));
  const doc = natSpec(node);
  if (doc) emit(ctx, t(ctx, u, predUri('docstring'), literal(doc)));
}

function emitFunctionQuads(ctx: IndexContext, node: AstNode, cUri: string, modUri: string, contract: string): void {
  const f = node as AstNode & {
    name?: string; visibility?: string; stateMutability?: string;
    kind?: string; virtual?: boolean;
    parameters?: AstNode; returnParameters?: AstNode;
    modifiers?: Array<{ kind?: string; modifierName?: { referencedDeclaration?: number; name?: string } }>;
    body?: unknown;
  };
  const kind = f.kind ?? 'function';
  const name = f.name || kind;
  const { types, display: params } = decodeParameters(f.parameters);
  const { target: u } = declareSymbol(ctx, node, contract, 'fn', name, types);

  emit(ctx, t(ctx, u, RDF_TYPE_IRI, typeUri('Function')));
  emit(ctx, t(ctx, u, predUri('name'), literal(name)));
  emit(ctx, t(ctx, u, predUri('definedIn'), modUri));
  emit(ctx, t(ctx, cUri, predUri('hasMethod'), u));
  if (f.visibility) emit(ctx, t(ctx, u, predUri('visibility'), literal(f.visibility)));
  if (f.stateMutability) emit(ctx, t(ctx, u, predUri('stateMutability'), literal(f.stateMutability)));
  emit(ctx, t(ctx, u, predUri('functionKind'), literal(kind)));
  if (typeof f.virtual === 'boolean') emit(ctx, t(ctx, u, predUri('isVirtual'), boolLiteral(f.virtual)));

  if (params) emit(ctx, t(ctx, u, predUri('parameter'), literal(params)));
  const returns = decodeParameters(f.returnParameters).display;
  if (returns) emit(ctx, t(ctx, u, predUri('returnType'), literal(returns)));
  const doc = natSpec(node);
  if (doc) emit(ctx, t(ctx, u, predUri('docstring'), literal(doc)));

  // Modifiers applied to this function (resolve to Modifier nodes when possible).
  for (const mod of f.modifiers ?? []) {
    ctx.references.push({ subject: u, relation: 'usesModifier',
      kind: mod.kind === 'baseConstructorSpecifier' ? 'contract' : 'modifier',
      id: mod.modifierName?.referencedDeclaration,
      fallback: mod.modifierName?.name ? literal(mod.modifierName.name) : undefined });
  }

  // Call graph: walk body looking for FunctionCall / EmitStatement with
  // resolved referencedDeclarations; emit `calls` / `emits` edges.
  if (f.body) {
    const seen = new Set<number>();
    walk(f.body, (n) => {
      if (n.nodeType === 'FunctionCall') {
        const expr = (n as { expression?: AstNode }).expression;
        const ref = resolveFunctionCallTarget(expr);
        if (ref != null && !seen.has(ref)) {
          seen.add(ref);
          ctx.references.push({ subject: u, relation: 'calls', kind: 'fn', id: ref });
        }
      }
      if (n.nodeType === 'EmitStatement') {
        const call = (n as { eventCall?: { expression?: AstNode } }).eventCall;
        const ref = resolveFunctionCallTarget(call?.expression);
        if (ref != null) {
          ctx.references.push({ subject: u, relation: 'emits', kind: 'event', id: ref });
        }
      }
    });
  }
}

function resolveFunctionCallTarget(expr: AstNode | undefined): number | null {
  if (!expr) return null;
  const e = expr as { referencedDeclaration?: number };
  if (typeof e.referencedDeclaration === 'number') return e.referencedDeclaration;
  // MemberAccess (e.g. `foo.bar()`) carries referencedDeclaration on the MemberAccess itself.
  if (expr.nodeType === 'MemberAccess') {
    const ma = expr as { referencedDeclaration?: number };
    if (typeof ma.referencedDeclaration === 'number') return ma.referencedDeclaration;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

type LocalDeclaration = Declaration & { path: string; sourceId: symbol; verified: boolean };
type StagedSource = IndexContext & { sourceId: symbol; verified: boolean };
type Candidate = Omit<StagedSource, 'references'> & {
  pkgDir: string;
  artifact: string;
  links: (Omit<Reference, 'kind' | 'id'> & { ref?: LocalDeclaration })[];
  verifiedReferences: number;
  staleInputs: boolean;
};

/** Rank whole builds separately from compiler-local alias selection.
 * Prefer a consistent input snapshot before counting verified edges.
 * Owner provenance breaks ties, then the repository-relative build path. */
function preferBuild(candidate: Candidate, prior: Candidate) {
  // Unchanged caller text cannot vouch for a stale inherited target.
  // Fall back to a known-stale dependency set only if every build has one.
  if (candidate.staleInputs !== prior.staleInputs) return !candidate.staleInputs;
  if (candidate.verified !== prior.verified) return candidate.verified;
  if (candidate.verifiedReferences !== prior.verifiedReferences) {
    return candidate.verifiedReferences > prior.verifiedReferences;
  }
  const owner = candidate.identity.owner.dir;
  if ((candidate.pkgDir === owner) !== (prior.pkgDir === owner)) return candidate.pkgDir === owner;
  return candidate.artifact < prior.artifact;
}

function signatures(symbols: Declaration[]) {
  const targets = new Map<string, string | null>();
  for (const symbol of symbols) {
    targets.set(symbol.key, targets.has(symbol.key) ? null : symbol.target);
  }
  return targets;
}

type SourceFiles = Pick<ReadonlyMap<string, SourceIdentity>, 'get'>;

async function loadCompilation(
  repoRoot: string, pkg: SourceOwner, file: string, sources: SourceFiles,
  canonicalTarget: (path: string) => string, currentSource: (path: string) => Promise<string>,
) {
  const pkgDir = pkg.dir;
  const declarations = new Map<number, LocalDeclaration>();
  const emitted = new Map<string, StagedSource>();
  let skipped = 0;
  let staleInputs = false;
  const info = JSON.parse(await readFile(file, 'utf-8')) as BuildInfo;
  for (const [sourcePath, entry] of Object.entries(info.output?.sources ?? {})) {
    const src = entry?.ast;
    if (src?.nodeType !== 'SourceUnit') continue;
    const repoRel = filePathFromAbsolute({ repoRoot, pkgDir }, src.absolutePath);
    if (!repoRel || src.absolutePath !== sourcePath) { skipped++; continue; }
    const path = canonicalTarget(join(pkgDir, sourcePath));
    const identity = sources.get(path);
    if (!identity) { skipped++; continue; }
    // Some older artifacts contain only output. When compiler input is
    // present, a stale owner must never displace a current parent build.
    const input = info.input?.sources?.[sourcePath];
    if (input) {
      try {
        if (input.content !== await currentSource(path)) {
          // A stale base can redirect calls in a byte-identical descendant.
          // Never let obsolete targets win by producing more local edges.
          staleInputs = true;
          skipped++;
          continue;
        }
      } catch { skipped++; continue; }
    }
    const ctx: IndexContext = { identity, symbols: [], references: [], quads: [] };
    try {
      emitSourceQuads(ctx, src, relative(repoRoot, path).replace(/\\/g, '/'));
    } catch (err) {
      process.stderr.write(`Warning [solidity-ast]: ignoring ${sourcePath} in ${file}: ${err}\n`);
      continue;
    }
    // Publish declarations only after the entire source emitted successfully.
    const sourceId = Symbol(sourcePath);
    const verified = Boolean(input);
    for (const symbol of ctx.symbols) declarations.set(symbol.id, { ...symbol, path, sourceId, verified });
    // Keep local declarations even from a losing alias. References may
    // use that alias's IDs, then map to the winner by signature.
    if (!emitted.has(path) || (verified && !emitted.get(path)!.verified)) {
      emitted.set(path, { ...ctx, sourceId, verified });
    }
  }
  // Resolve compiler-local IDs before dropping the compilation. An alias
  // may replace the source that originally supplied a declaration.
  const candidates = new Map<string, Candidate>();
  const artifact = relative(repoRoot, file).replace(/\\/g, '/');
  for (const [path, { references, ...source }] of emitted) {
    const links = references.map(({ kind, id, ...edge }) => {
      const symbol = id == null ? undefined : declarations.get(id);
      return { ...edge, ref: symbol?.kind === kind ? symbol : undefined };
    });
    const verifiedReferences = links.filter(({ ref }) => ref?.verified && ref.path !== path).length;
    candidates.set(path, { ...source, pkgDir, artifact, links, verifiedReferences, staleInputs });
  }
  return { candidates, skipped };
}

/** Only complete sources compete. A parent compilation can still supply
 * missing nested build output, regardless of package traversal order. */
export async function indexSolidityBuildInfo(
  repoRoot: string, packages: readonly SourceOwner[], sources: SourceFiles,
  canonicalTarget: (path: string) => string = path => path,
) {
  const contents = new Map<string, Promise<string>>();
  function currentSource(path: string) {
    const read = contents.get(path) ?? readFile(path, 'utf-8');
    contents.set(path, read);
    return read;
  }
  const selected = new Map<string, Candidate>();
  let skippedDependencyCount = 0;
  for (const pkg of packages) {
    const pkgDir = pkg.dir;
    const buildInfoDir = join(pkgDir, 'artifacts', 'build-info');
    if (!existsSync(buildInfoDir)) continue;
    let entries: string[];
    try { entries = await readdir(buildInfoDir); }
    catch (err) {
      process.stderr.write(`Warning [solidity-ast]: could not list ${buildInfoDir}: ${err}\n`);
      continue;
    }
    for (const file of entries.filter(f => f.endsWith('.json')).sort()) {
      try {
        const { candidates, skipped } = await loadCompilation(repoRoot, pkg, join(buildInfoDir, file), sources, canonicalTarget, currentSource);
        skippedDependencyCount += skipped;
        for (const [path, source] of candidates) {
          const prior = selected.get(path);
          if (!prior || preferBuild(source, prior)) selected.set(path, source);
        }
      } catch (err) {
        process.stderr.write(`Warning [solidity-ast]: could not index ${file}: ${err}\n`);
      }
    }
  }

  // Only the selected AST can use its compiler-local IDs directly. For a
  // discarded alias, resolve against the winner's unambiguous signatures.
  const signatureIndexes = new Map<string, ReturnType<typeof signatures>>();
  function link(ref: LocalDeclaration) {
    const winner = selected.get(ref.path);
    if (!winner) return;
    if (winner.sourceId === ref.sourceId) return ref.target;
    let index = signatureIndexes.get(ref.path);
    if (!index) signatureIndexes.set(ref.path, index = signatures(winner.symbols));
    return index.get(ref.key);
  }
  const byFile = new Map<string, Quad[]>();
  for (const [path, { quads, links }] of selected) {
    for (const { subject, relation, fallback, ref } of links) {
      const target = ref && link(ref);
      const object = target ?? fallback;
      if (object) quads.push({ subject, predicate: predUri(relation), object, graph: DEFAULT_GRAPH });
    }
    byFile.set(path, quads);
  }
  return { byFile, skippedDependencyCount };
}
