import { createRequire } from 'node:module';
import path from 'node:path';

const ts = createRequire(import.meta.url)('typescript');
const frameworks = new Set(['vitest', '@playwright/test', 'node:test', 'bun:test']);
const bases = new Set(['test', 'it', 'describe', 'suite', 'xtest', 'xit', 'xdescribe', 'fit', 'fdescribe', 'ftest']);

/** Follow static local fixture exports without executing fixture code. */
export function createTestFixtureImportResolver(readSource) {
  const files = new Map();
  const parseFile = (file) => {
    if (!files.has(file)) {
      const source = readSource(file);
      files.set(file, source === undefined ? null : ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
    }
    return files.get(file);
  };
  const enter = (key, seen) => seen.has(key) || seen.size >= 64 ? null : new Set([...seen, key]);
  const hasExport = (node) => node.modifiers?.some(x => x.kind === ts.SyntaxKind.ExportKeyword);

  function resolveImport(module, name, from, seen = new Set()) {
    if (frameworks.has(module)) return bases.has(name) ? name : undefined;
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
    const next = enter(`${ast.fileName}:export:${name}`, seen);
    if (!next) return undefined;
    for (const statement of ast.statements) {
      if (ts.isExportDeclaration(statement)) {
        const module = statement.moduleSpecifier?.text;
        if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
          const binding = statement.exportClause.elements.find(x => x.name.text === name);
          if (binding) return module
            ? resolveImport(module, binding.propertyName?.text ?? name, ast.fileName, next)
            : resolveLocal(ast, binding.propertyName?.text ?? name, next);
        } else if (!statement.exportClause && module) {
          const result = resolveImport(module, name, ast.fileName, next);
          if (result) return result;
        }
      }
      if (ts.isVariableStatement(statement) && hasExport(statement)) {
        const binding = statement.declarationList.declarations.find(x => ts.isIdentifier(x.name) && x.name.text === name);
        if (binding) return resolveExpression(ast, binding.initializer, next);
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
  return resolveImport;
}
