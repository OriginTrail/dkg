// Finds the routes the daemon's sources compare a request with: every condition
// on the method and the path, read from the syntax tree. Used to hold the route
// table (src/daemon/route-access.ts) to the routes that exist.

import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export interface FoundRoute {
  /** Undefined where the method is checked away from the path. */
  readonly method: string | undefined;
  /** A path the route answers: `x` stands for each variable part, `?` for a layer named elsewhere. */
  readonly path: string;
  /** Set where only the start of the path is compared, ahead of the routes of a family. */
  readonly family?: true;
  readonly where: string;
}

const PACKAGES = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DAEMON = resolve(PACKAGES, 'cli/src/daemon');
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const ROUTE_START = /^\/(api|apps|ui|\.well-known)(\/|$)/;

/** The files in which a request's path is compared. */
export function routeSourceFiles(): string[] {
  const inFolder = (folder: string) => readdirSync(folder).filter((file) => file.endsWith('.ts')).map((file) => resolve(folder, file));
  return [
    ...inFolder(resolve(DAEMON, 'routes')),
    ...inFolder(DAEMON).filter((file) => basename(file) !== 'route-access.ts' && basename(file) !== 'http-utils.ts'),
    resolve(PACKAGES, 'node-ui/src/api.ts'),
  ];
}

/** What one way to meet a condition asks of the method and the path. */
interface Part { readonly methods: string[]; readonly paths: string[]; readonly prefixes: string[]; readonly suffixes: string[] }

const merged = (a: Part, b: Part): Part => ({
  methods: [...a.methods, ...b.methods],
  paths: [...a.paths, ...b.paths],
  prefixes: [...a.prefixes, ...b.prefixes],
  suffixes: [...a.suffixes, ...b.suffixes],
});
const part = (values: Partial<Part> = {}): Part => ({ methods: [], paths: [], prefixes: [], suffixes: [], ...values });
const PATH_NAME = /(path|pathname|route)$/i;

/** `text` of a pattern such as /^\/api\/pca\/[^/]+\/agent$/, as a path with `x` for each variable part. */
function pathOfPattern(literal: string): string | undefined {
  const source = literal.slice(1, literal.lastIndexOf('/'));
  if (!source.startsWith('^') || !source.endsWith('$')) return undefined;
  const text = source.slice(1, -1)
    .replace(/\(?\[\^\/\]\+\??\)?/g, 'x')
    .replace(/\(0x\[0-9a-fA-F\]\{\d+\}\)/g, 'x')
    .replace(/\(\[1-9\]\\d\{0,20\}\)/g, 'x')
    .replace(/\\\//g, '/');
  return /[\\[\]{}+^$]/.test(text) ? undefined : text;
}

/** `/a/(b|c)/d` → `/a/b/d`, `/a/c/d`; `/a(/b)?` → `/a`, `/a/b`. */
function alternatives(path: string): string[] {
  const group = /\(([^()]*)\)(\?)?/.exec(path);
  if (!group) return [path];
  const options = [...group[1]!.split('|'), ...(group[2] ? [''] : [])];
  return options.flatMap((option) => alternatives(path.slice(0, group.index) + option + path.slice(group.index + group[0].length)));
}

export function routesOf(file: string, text = readFileSync(file, 'utf8')): FoundRoute[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const name = basename(file);
  // The marketplace's files compare the part after their prefix.
  const relative = name.startsWith('marketplace') ? '/api/marketplace' : undefined;
  const constants = new Map<string, ts.Expression>();
  const found: FoundRoute[] = [];

  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) constants.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  };
  collect(source);

  /** The text of a string, a template or a constant, as far as this file or a known module says it. */
  const textOf = (node: ts.Expression): string | undefined => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) {
      return node.head.text + node.templateSpans.map((span) => (textOf(span.expression) ?? 'x') + span.literal.text).join('');
    }
    if (!ts.isIdentifier(node)) return undefined;
    const known = constants.get(node.text);
    if (known) return textOf(known);
    return importedConstant(source, file, node.text);
  };
  const patternOf = (node: ts.Expression): string[] => {
    const literal = ts.isIdentifier(node) ? constants.get(node.text) : node;
    if (!literal || !ts.isRegularExpressionLiteral(literal)) return [];
    const path = pathOfPattern(literal.text);
    return path === undefined ? [] : alternatives(path);
  };
  const routed = (paths: readonly (string | undefined)[]): string[] => paths.flatMap((path) => {
    if (path === undefined || !path.startsWith('/')) return [];
    if (ROUTE_START.test(path)) return [path];
    return relative ? [relative + path] : [];
  });
  const stringsIn = (node: ts.Node): string[] => {
    const text = ts.isExpression(node) ? textOf(node) : undefined;
    if (text !== undefined) return [text];
    const texts: string[] = [];
    ts.forEachChild(node, (child) => { texts.push(...stringsIn(child)); });
    return texts;
  };

  /** One comparison, whether it is negated or not; `undefined` for anything else. */
  const comparison = (node: ts.Expression): Part | undefined => {
    if (ts.isBinaryExpression(node)) {
      const value = textOf(node.right);
      const asked = node.left.getText(source);
      if (value === undefined) return undefined;
      if (METHODS.has(value) && asked.endsWith('method')) return part({ methods: [value] });
      if (PATH_NAME.test(asked)) return part({ paths: routed([value]) });
      // The steps of a knowledge asset: /:name/:layer/:verb, the layer often in an outer condition.
      if (asked === 'verb') return part({ paths: layersAround(node).map((layer) => `/api/knowledge-assets/x/${layer}/${value}`) });
      return undefined;
    }
    if (ts.isIdentifier(node)) {
      const earlier = constants.get(node.text);
      if (!earlier || node.parent === earlier) return undefined;
      const tested = ts.isConditionalExpression(earlier) ? [earlier.condition, earlier.whenTrue] : [earlier];
      const parts = tested.flatMap((expression) => comparison(expression) ?? []);
      return /\.(match|exec)\(/.test(earlier.getText(source)) && parts.length > 0 ? parts.reduce(merged) : undefined;
    }
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) || !node.arguments[0]) return undefined;
    const on = node.expression.expression;
    const argument = node.arguments[0];
    const call = node.expression.name.text;
    if (PATH_NAME.test(on.getText(source))) {
      const value = textOf(argument);
      if (call === 'startsWith' && value !== undefined) return part({ prefixes: routed([value]) });
      if (call === 'endsWith' && value !== undefined) return part({ suffixes: [value] });
      if (call === 'match') return part({ paths: routed(patternOf(argument)) });
    }
    if (call === 'test' || call === 'exec') return part({ paths: routed(patternOf(on)) });
    if ((call === 'includes' || call === 'has') && PATH_NAME.test(argument.getText(source))) {
      const list = ts.isIdentifier(on) ? constants.get(on.text) : on;
      return list ? part({ paths: routed(stringsIn(list)) }) : undefined;
    }
    return undefined;
  };

  const layersAround = (node: ts.Node): string[] => {
    for (let at: ts.Node | undefined = node; at; at = at.parent) {
      const condition = ts.isIfStatement(at) ? at.expression.getText(source) : '';
      const layers = [...condition.matchAll(/layer === ['"](\w+)['"]/g)].map((match) => match[1]!);
      if (layers.length > 0) return layers;
    }
    return ['?'];
  };

  const isNot = (node: ts.Node): node is ts.PrefixUnaryExpression =>
    ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken;
  const holds = (node: ts.Expression, wanted: boolean): boolean => {
    if (ts.isParenthesizedExpression(node)) return holds(node.expression, wanted);
    if (isNot(node)) return holds(node.operand, !wanted);
    if (ts.isBinaryExpression(node) && isLogical(node)) return holds(node.left, wanted) || holds(node.right, wanted);
    if (comparison(node) === undefined) return false;
    return (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) !== wanted;
  };
  const isLogical = (node: ts.BinaryExpression): boolean =>
    [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind);

  /** The ways to meet a condition, or to fail one (`wanted` false); what it excludes is left out. */
  const ways = (node: ts.Expression, wanted: boolean): Part[] => {
    if (ts.isParenthesizedExpression(node)) return ways(node.expression, wanted);
    if (isNot(node)) return ways(node.operand, !wanted);
    if (ts.isBinaryExpression(node) && isLogical(node)) {
      const [left, right] = [ways(node.left, wanted), ways(node.right, wanted)];
      const both = (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) === wanted;
      return both ? left.flatMap((a) => right.map((b) => merged(a, b))) : [...left, ...right];
    }
    return [holds(node, wanted) ? comparison(node)! : part()];
  };

  const note = (node: ts.Node, { methods, paths, prefixes, suffixes }: Part): void => {
    const where = `${name}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
    const all = [...paths, ...prefixes.flatMap((prefix) => suffixes.map((suffix) => `${prefix.replace(/\/$/, '')}/x${suffix}`))];
    const family = all.length === 0 && methods.length === 0;
    if (all.length === 0) all.push(...prefixes.map((prefix) => (family ? prefix : `${prefix.replace(/\/$/, '')}/x`)));
    for (const path of new Set(all)) {
      for (const method of methods.length > 0 ? new Set(methods) : [undefined]) found.push({ method, path, where, ...(family ? { family } : {}) });
    }
  };

  const visit = (node: ts.Node): void => {
    const condition = ts.isIfStatement(node) ? node.expression
      : ts.isConditionalExpression(node) ? node.condition
        : ts.isVariableDeclaration(node) && node.initializer && ts.isBinaryExpression(node.initializer) ? node.initializer
          : ts.isReturnStatement(node) && node.expression && ts.isBinaryExpression(node.expression) ? node.expression : undefined;
    // A condition of exclusions alone sends every other request away.
    if (condition) for (const way of ways(condition, holds(condition, true))) note(condition, way);
    if (ts.isObjectLiteralExpression(node)) {
      const values = new Map(node.properties.filter(ts.isPropertyAssignment).map((p) => [p.name, p.initializer] as const));
      // Tables of routes: `{ method: 'GET', path: '…' }`, and `{ '/seller/readiness': readiness }`.
      const of = (key: string) => [...values].find(([property]) => property.getText(source) === key)?.[1];
      const [method, path] = [of('method'), of('path')].map((value) => (value ? textOf(value) : undefined));
      if (method && METHODS.has(method)) note(node, part({ methods: [method], paths: routed([path]) }));
      note(node, part({ paths: routed([...values.keys()].map((key) => (ts.isStringLiteral(key) ? key.text : undefined))) }));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const importedTexts = new Map<string, string | undefined>();

function importedConstant(source: ts.SourceFile, file: string, name: string): string | undefined {
  const from = source.statements.filter(ts.isImportDeclaration).find((statement) => {
    const names = statement.importClause?.namedBindings;
    return names && ts.isNamedImports(names) && names.elements.some((element) => element.name.text === name);
  });
  const specifier = from && ts.isStringLiteral(from.moduleSpecifier) ? from.moduleSpecifier.text : undefined;
  if (!specifier?.startsWith('.')) return undefined;
  const target = resolve(dirname(file), specifier.replace(/\.js$/, '.ts'));
  const key = `${target} ${name}`;
  if (!importedTexts.has(key)) {
    let text: string;
    try { text = readFileSync(target, 'utf8'); } catch { return undefined; }
    importedTexts.set(key, new RegExp(`export const ${name}\\s*=\\s*['"\`]([^'"\`$]+)['"\`]`).exec(text)?.[1]);
  }
  return importedTexts.get(key);
}
