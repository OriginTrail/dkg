// The text a person can read in the node UI, for the writing checks (DESIGN.md, Writing).
// visibleLines reads one source file; shownLines is every piece of shown text in src/ui,
// with the file and line it is on. Checks that look at code syntax read the source instead.
import ts from 'typescript';
import { codeFiles, read, where } from './source.js';
import { VISIBLE_ATTRIBUTES, VISIBLE_CALL, clean, isProperty, literals, parse, propertyName, unwrap, type Add } from './text-reader.js';

/** One piece of visible text and where it is (`file:line`). */
export type Line = { text: string; where: string };

/**
 * A table of shown text: an object whose every property value is text a person reads, looked up by key
 * elsewhere. `skip` leaves out keys whose text never reaches a person using a node.
 */
export type ShownTable = { name: string; skip?: (key: string) => boolean };

/** The text a person can read in one source file, with the line each piece is on. */
export const visibleLines = (source: string, fileName = 'file.tsx', table?: ShownTable): Line[] => {
  const lines: Line[] = [];
  const seen = new Set<string>();
  const { file, checker } = parse(fileName, source);
  const add: Add = (raw, at) => {
    const text = clean(raw);
    if (!text) return;
    const from = at.getSourceFile();
    const start = at.getStart(from) + Math.max(at.getText(from).search(/\S/), 0);
    const where = `${fileName}:${from.getLineAndCharacterOfPosition(start).line + 1}`;
    const key = `${text}\0${where}`;
    if (seen.has(key)) return;
    seen.add(key);
    lines.push({ text, where });
  };
  const read = (node: ts.Node) => literals(node, { add, checker });
  const visit = (node: ts.Node) => {
    // The table's value may be wrapped, as in `{ … } as const satisfies Record<string, string>`.
    const tableObject = table && ts.isVariableDeclaration(node) && node.name.getText(file) === table.name && node.initializer
      ? unwrap(node.initializer) : undefined;
    if (tableObject && ts.isObjectLiteralExpression(tableObject)) {
      for (const property of tableObject.properties) {
        if (ts.isPropertyAssignment(property) && !table.skip?.(propertyName(property))) read(property.initializer);
      }
    } else if (ts.isJsxText(node)) add(node.text, node);
    else if (ts.isJsxExpression(node) && node.expression && !ts.isJsxAttribute(node.parent)) read(node.expression);
    else if (ts.isJsxAttribute(node) && node.initializer && VISIBLE_ATTRIBUTES.has(node.name.getText(file))) read(node.initializer);
    else if (isProperty(node)) read(node.initializer);
    else if (ts.isCallExpression(node) && VISIBLE_CALL.test(node.expression.getText(file))) node.arguments.forEach(read);
    else if (ts.isNewExpression(node) && node.expression.getText(file).endsWith('Error')) node.arguments?.forEach(read);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return lines;
};

/** The text a person can read in one source file. */
export const visibleText = (source: string, fileName = 'file.tsx') => new Set(visibleLines(source, fileName).map((line) => line.text));

// Findings name files from the package root (src/ui/…), so they can be opened as written.
const fromPackage = (file: string) => `src/ui/${where(file)}`;
// Sample data and the development-only reference page never reach a person using a node.
const sources = codeFiles.filter((file) => !/^(mocks|design-system)\b/.test(where(file)));
// The Marketplace keeps its text in one table that components read by key, so every value in it is shown.
// The development-only component gallery is left out, like the reference page above.
const SHOWN_TABLES: Record<string, ShownTable> = {
  'marketplace/copy.generated.ts': { name: 'COPY', skip: (key) => key.startsWith('gallery.') },
};
export const shownLines: Line[] = sources.flatMap((file) => visibleLines(read(file), fromPackage(file), SHOWN_TABLES[where(file)]));
export const shownText = new Set(shownLines.map((line) => line.text));
