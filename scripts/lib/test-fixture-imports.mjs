import { createRequire } from 'node:module';
import path from 'node:path';
import { frameworkTestBinding, isTestFramework } from './test-framework-bindings.mjs';

const ts = createRequire(import.meta.url)('typescript');

/** Follow static local fixture exports without executing fixture code. */
export function createTestFixtureImportResolver(readSource, { maxResolutionSteps = 10_000 } = {}) {
  if (!Number.isSafeInteger(maxResolutionSteps) || maxResolutionSteps < 1) throw new Error('Invalid fixture resolution budget');
  const files = new Map();
  const exports = new Map();
  let remaining = 0;
  let cycleGeneration = 0;
  const step = () => {
    if (--remaining < 0) throw new Error(`Test fixture export resolution exceeds ${maxResolutionSteps} steps`);
  };
  const parseFile = (file) => {
    if (!files.has(file)) {
      const source = readSource(file);
      files.set(file, source === undefined ? null : ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
    }
    return files.get(file);
  };
  const enter = (key, seen) => {
    step();
    if (seen.has(key)) { cycleGeneration++; return null; }
    if (seen.size >= 64) throw new Error('Test fixture export resolution exceeds the depth limit');
    return new Set([...seen, key]);
  };
  const hasExport = (node) => node.modifiers?.some(x => x.kind === ts.SyntaxKind.ExportKeyword);

  function resolveImport(module, name, from, seen = new Set()) {
    step();
    if (isTestFramework(module)) return frameworkTestBinding(module, name);
    if (!module.startsWith('./') && !module.startsWith('../')) return undefined;
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), module));
    const sourceBase = base.replace(/\.(m|c)?jsx?$/, (_, kind = '') => `.${kind}ts`);
    const candidates = /\.[cm]?[jt]sx?$/.test(base)
      ? [...new Set([sourceBase, sourceBase.replace(/\.ts$/, '.tsx'), base])]
      : [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}/index.ts`, `${base}/index.js`];
    for (const file of candidates) {
      const ast = parseFile(file);
      if (ast !== null) return resolveExport(ast, name, seen);
    }
    return undefined;
  }

  function resolveExport(ast, name, seen) {
    const key = `${ast.fileName}:export:${name}`;
    if (exports.has(key)) return exports.get(key);
    const generation = cycleGeneration;
    const next = enter(key, seen);
    if (!next) return undefined;
    const result = resolveExportBody(ast, name, next);
    // A cycle's provisional miss is path-dependent; do not cache it. Positive
    // provenance and completed acyclic misses can be reused by every barrel.
    if (result !== undefined || generation === cycleGeneration) exports.set(key, result);
    return result;
  }

  function declaresName(binding, name) {
    if (ts.isIdentifier(binding)) return binding.text === name;
    return binding.elements.some(element => ts.isBindingElement(element) && declaresName(element.name, name));
  }

  function resolveExportBody(ast, name, next) {
    // Explicit runtime exports shadow every star export, regardless of order.
    for (const statement of ast.statements) {
      if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
        const module = statement.moduleSpecifier?.text;
        if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
          const binding = statement.exportClause.elements.find(x => !x.isTypeOnly && x.name.text === name);
          if (binding) return module
            ? resolveImport(module, binding.propertyName?.text ?? name, ast.fileName, next)
            : resolveLocal(ast, binding.propertyName?.text ?? name, next);
        } else if (statement.exportClause && ts.isNamespaceExport(statement.exportClause)
          && statement.exportClause.name.text === name) return undefined;
      }
      if (hasExport(statement) && !statement.modifiers?.some(x => x.kind === ts.SyntaxKind.DefaultKeyword)) {
        if (ts.isVariableStatement(statement)) {
          const binding = statement.declarationList.declarations.find(x => declaresName(x.name, name));
          if (binding) return ts.isIdentifier(binding.name) ? resolveExpression(ast, binding.initializer, next) : undefined;
        } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)
          || ts.isEnumDeclaration(statement) || ts.isModuleDeclaration(statement)) && statement.name?.text === name) {
          return undefined;
        }
      }
    }
    for (const statement of ast.statements) {
      if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && !statement.exportClause && statement.moduleSpecifier) {
        const result = resolveImport(statement.moduleSpecifier.text, name, ast.fileName, next);
        if (result) return result;
      }
    }
    return undefined;
  }

  function resolveLocal(ast, name, seen) {
    const next = enter(`${ast.fileName}:local:${name}`, seen);
    if (!next) return undefined;
    for (const statement of ast.statements) {
      if (ts.isImportDeclaration(statement)) {
        const bindings = statement.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          const binding = bindings.elements.find(x => x.name.text === name);
          if (binding) return resolveImport(statement.moduleSpecifier.text, binding.propertyName?.text ?? name, ast.fileName, next);
        }
      }
      if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
        const binding = statement.declarationList.declarations.find(x => ts.isIdentifier(x.name) && x.name.text === name);
        if (binding) return resolveExpression(ast, binding.initializer, next);
      }
    }
    return undefined;
  }

  function resolveExpression(ast, expression, seen) {
    if (!expression) return undefined;
    if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) {
      return resolveExpression(ast, expression.expression, seen);
    }
    if (ts.isIdentifier(expression)) return resolveLocal(ast, expression.text, seen);
    if (ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression)
      && expression.expression.name.text === 'extend') {
      return resolveExpression(ast, expression.expression.expression, seen);
    }
    return undefined;
  }
  return (module, name, from) => {
    remaining = maxResolutionSteps;
    return resolveImport(module, name, from);
  };
}
