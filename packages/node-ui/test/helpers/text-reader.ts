// Reads the text a piece of code can show: string literals, templates, the branches of a
// choice, element children, and values kept elsewhere in the file. visible-text.ts uses it for
// the writing checks, and layout.ts for the words on a button.
import ts from 'typescript';

/**
 * Names people see or hear: JSX attributes, and object properties anywhere in `src/ui`.
 * In UI code an object's `message`, `body` or `reason` is nearly always copy, such as a toast
 * or an alert built in a hook. An object that is internal data instead can say so (see NOT_SHOWN).
 */
export const VISIBLE_ATTRIBUTES = new Set([
  'alt', 'aria-description', 'aria-label', 'body', 'caption', 'confirmLabel', 'cancelLabel', 'description',
  'detail', 'empty', 'emptyText', 'error', 'footnote', 'heading', 'help', 'helperText', 'hint', 'label', 'message',
  'note', 'placeholder', 'reason', 'subtitle', 'summary', 'text', 'title', 'tooltip',
]);
/**
 * A comment that marks an object property, or a whole object, as data that never reaches the screen:
 * `{ reason: 'not admitted' } // writing-rules: not shown` or `// writing-rules: not shown` on the line above.
 */
const NOT_SHOWN = /writing-rules:\s*not shown/;
export const VISIBLE_CALL = /^(toast|notify|alert|confirm|set(Error|Notice|Message|Warning)\w*)$|\.(toast|notify)$/;

export const clean = (text: string) => text.replace(/&apos;/g, "'").replace(/\s+/g, ' ').trim();

export const propertyName = (node: ts.PropertyAssignment) => node.name.getText().replace(/['"]/g, '');

/** Whether a node, or the object or statement it sits in, is marked NOT_SHOWN on its own line or on a comment line just above. */
const markedNotShown = (node: ts.Node) => {
  const file = node.getSourceFile();
  const lines = file.text.split('\n');
  for (let at: ts.Node | undefined = node; at && !ts.isSourceFile(at) && !ts.isFunctionLike(at); at = at.parent) {
    const line = file.getLineAndCharacterOfPosition(at.getStart(file)).line;
    const above = (lines[line - 1] ?? '').trim();
    if (NOT_SHOWN.test(lines[line] ?? '') || (above.startsWith('//') && NOT_SHOWN.test(above))) return true;
    if (ts.isStatement(at)) return false;
  }
  return false;
};
export const isProperty = (node: ts.Node): node is ts.PropertyAssignment => ts.isPropertyAssignment(node)
  && VISIBLE_ATTRIBUTES.has(propertyName(node)) && !markedNotShown(node);

export type Add = (text: string, at: ts.Node) => void;
/**
 * How to read: where text goes, a type checker to follow names to their declarations (without
 * one, names aren't followed), `call`, which reads a call the caller knows, such as a lookup
 * in a text table, and says whether it did, and `hole`, what stands in a template where a value
 * goes (a space unless said).
 */
export interface Reader { add: Add; checker?: ts.TypeChecker; call?: (call: ts.CallExpression) => boolean; hole?: string }
type FunctionWithBody = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;

/** One file on its own, with a type checker, so each name can be followed to the declaration it refers to. */
export const parse = (fileName: string, source: string) => {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [], jsx: ts.JsxEmit.Preserve };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) => (name.replace(/\\/g, '/').endsWith(fileName.replace(/\\/g, '/')) ? file : undefined);
  host.fileExists = (name) => name.replace(/\\/g, '/').endsWith(fileName.replace(/\\/g, '/'));
  host.readFile = () => source;
  host.writeFile = () => undefined;
  const checker = ts.createProgram({ rootNames: [fileName], options, host }).getTypeChecker();
  return { file, checker };
};

/** The `return` values of a function, not counting functions nested inside it. */
const returnsOf = (fn: FunctionWithBody): ts.Expression[] => {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return [fn.body];
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isReturnStatement(node) && node.expression) found.push(node.expression);
    else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
  };
  ts.forEachChild(fn.body, visit);
  return found;
};

const isFunctionWithBody = (node: ts.Node | undefined): node is FunctionWithBody => !!node
  && (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node));

/**
 * What a name refers to in this file: the value of a `const`, or a local function.
 * Imports, parameters and `let` are not followed.
 */
const declared = (name: ts.Identifier, checker: ts.TypeChecker | undefined) => {
  const symbol = checker?.getSymbolAtLocation(name);
  if (!symbol || symbol.flags & ts.SymbolFlags.Alias) return [];
  return (symbol.declarations ?? []).flatMap((declaration): { at: ts.Node; value?: ts.Expression; fn?: FunctionWithBody }[] => {
    if (ts.isFunctionDeclaration(declaration)) return [{ at: declaration, fn: declaration }];
    if (ts.isVariableDeclaration(declaration) && declaration.initializer
      && ts.isVariableDeclarationList(declaration.parent) && declaration.parent.flags & ts.NodeFlags.Const) {
      const init = declaration.initializer;
      return [isFunctionWithBody(init) ? { at: declaration, fn: init } : { at: declaration, value: init }];
    }
    return [];
  });
};

type Following = ReadonlySet<ts.Node>;

/** Wrappers that don't change a value: `(x)`, `x as T`, `x satisfies T`, `x!`. */
export const unwrap = (node: ts.Expression): ts.Expression => (
  ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)
  || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)
    ? unwrap(node.expression) : node
);

/** The object literal an expression stands for: written in place, or the value of a `const` it names. */
const objectOf = (node: ts.Expression, checker: ts.TypeChecker | undefined): ts.ObjectLiteralExpression | undefined => {
  const value = unwrap(node);
  if (ts.isObjectLiteralExpression(value)) return value;
  if (!ts.isIdentifier(value)) return undefined;
  const found = declared(value, checker).map((d) => d.value && unwrap(d.value)).find((v) => v && ts.isObjectLiteralExpression(v));
  return found as ts.ObjectLiteralExpression | undefined;
};

/** The values a lookup can produce: `labels.name` or `labels['name']` gives that property, `labels[key]` gives every value. */
const lookedUp = (node: ts.PropertyAccessExpression | ts.ElementAccessExpression, checker: ts.TypeChecker | undefined) => {
  const object = objectOf(node.expression, checker);
  if (!object) return [];
  const key = ts.isPropertyAccessExpression(node) ? node.name.text
    : ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
  return object.properties.filter(ts.isPropertyAssignment)
    .filter((property) => key === undefined || propertyName(property) === key)
    .map((property) => property.initializer);
};

/**
 * The text an expression can produce, read only from the forms listed here.
 * Anything else, such as a comparison, a condition, a call argument or a lookup key,
 * is opaque: it is code, not copy.
 */
export const literals = (node: ts.Node, reader: Reader, following: Following = new Set()): void => {
  const { add, checker, call, hole = ' ' } = reader;
  const read = (next: ts.Node, via = following) => literals(next, reader, via);
  const through = (at: ts.Node, values: ts.Node[]) => {
    if (!following.has(at)) values.forEach((value) => read(value, new Set(following).add(at)));
  };

  // Text itself.
  if (ts.isStringLiteralLike(node)) add(node.text, node);
  else if (ts.isTemplateExpression(node)) {
    add([node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(hole), node);
    node.templateSpans.forEach((span) => read(span.expression));
  }
  // Wrappers around a value.
  else if (ts.isJsxExpression(node)) { if (node.expression) read(node.expression); }
  else if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)
    || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)) read(node.expression);
  // A choice between values: the branches, never the condition.
  else if (ts.isConditionalExpression(node)) { read(node.whenTrue); read(node.whenFalse); }
  else if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) read(node.right);
    else if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.PlusToken) {
      read(node.left);
      read(node.right);
    }
  }
  // Elements: their text, and what their expressions produce.
  else if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
    for (const child of node.children) {
      if (ts.isJsxText(child)) add(child.text, child);
      else read(child);
    }
  }
  // A call the caller reads itself.
  else if (ts.isCallExpression(node) && call?.(node)) { /* read by `call` */ }
  // Values kept elsewhere in the file.
  else if (ts.isIdentifier(node)) {
    for (const { at, value } of declared(node, checker)) if (value) through(at, [value]);
  } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    for (const { at, fn } of declared(node.expression, checker)) if (fn) through(at, returnsOf(fn));
  } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    through(node, lookedUp(node, checker));
  }
  // Collections: every item of a list, and the properties people see on an object.
  else if (ts.isArrayLiteralExpression(node)) node.elements.forEach((element) => read(element));
  else if (ts.isObjectLiteralExpression(node)) {
    for (const property of node.properties) if (isProperty(property)) read(property.initializer);
  }
};
