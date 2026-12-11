// The layout rules (DESIGN.md, Checks): what a value is for, not only whether it's on the
// scale. 24px is a valid space, so a card with 24px padding passes every value check; here
// it doesn't, because a card's padding is --pad-card. test/layout-rules.test.ts runs these
// over the UI and over deliberate mistakes.
import postcss from 'postcss';
import ts from 'typescript';
import { classNames, parseTsx, tagName, walkJsx, type Jsx } from '../../scripts/jsx.mjs';

/** A file as the rules read it: its place in src/ui, and its text. */
export interface Source { file: string; text: string }
/** One mistake. `id` has no line number, so it stays the same when the file around it changes. */
export interface Finding { id: string; line: number; use: string }

/** A finding as a failure shows it: where, what, and what to do instead. */
export const report = (f: Finding): string => `${f.id} (line ${f.line})\n    → ${f.use}`;

const isCss = (s: Source) => s.file.endsWith('.css');
const isTsx = (s: Source) => s.file.endsWith('.tsx');

interface Rule { file: string; selector: string; line: number; decls: { prop: string; value: string }[] }

/** Every style rule, outside @keyframes: its selectors one by one, and its declarations. */
function cssRules(sources: Source[]): Rule[] {
  const out: Rule[] = [];
  for (const { file, text } of sources.filter(isCss)) {
    postcss.parse(text).walkRules((rule) => {
      if (rule.parent?.type === 'atrule' && /keyframes$/i.test((rule.parent as postcss.AtRule).name)) return;
      const decls = rule.nodes.filter((n): n is postcss.Declaration => n.type === 'decl').map((d) => ({ prop: d.prop.toLowerCase(), value: d.value }));
      for (const selector of rule.selectors) out.push({ file, selector: selector.replace(/\s+/g, ' '), line: rule.source?.start?.line ?? 0, decls });
    });
  }
  return out;
}

/** The classes on the element a selector styles, not on its ancestors or in :not(). */
function subjectClasses(selector: string): string[] {
  const plain = selector.replace(/:not\([^)]*\)/g, '');
  let depth = 0; let start = 0;
  for (let i = 0; i < plain.length; i++) {
    if (plain[i] === '(' || plain[i] === '[') depth++;
    else if (plain[i] === ')' || plain[i] === ']') depth--;
    else if (!depth && /[\s>+~]/.test(plain[i]!)) start = i + 1;
  }
  return [...plain.slice(start).matchAll(/\.([\w-]+)/g)].map((m) => m[1]!);
}

interface Element { file: string; line: number; node: Jsx; tag: string; classes: string[] }

function elements(sources: Source[]): Element[] {
  const out: Element[] = [];
  for (const { file, text } of sources.filter(isTsx)) {
    const tree = parseTsx(text, file);
    walkJsx(tree, (node) => {
      out.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1, node, tag: tagName(node), classes: classNames(node) });
    });
  }
  return out;
}

/** An element's name in a finding: its classes, or its tag when it has none. */
const named = (e: Element) => `${e.file}: <${e.tag}${e.classes.length ? ` ${e.classes.join(' ')}` : ''}>`;

/** The components that draw a card; a class on one is a class on the card. */
const CARDS = new Set(['Card', 'StatTile']);

/** A card pads with --pad-card or --pad-compact, and what sits inside one with --pad-nested or --pad-nested-sm; 0 when its parts pad themselves. */
export function cardPadding(sources: Source[]): Finding[] {
  const card = new Set(['ds-card']);
  const nested = new Set(['ds-card-nested']);
  for (const { tag, classes } of elements(sources)) {
    if (CARDS.has(tag) || classes.includes('ds-card')) classes.forEach((c) => card.add(c));
    if (tag === 'Note' || classes.includes('ds-card-nested')) classes.forEach((c) => nested.add(c));
  }
  return cssRules(sources).filter((r) => !r.selector.includes('::')).flatMap((r) => {
    const classes = subjectClasses(r.selector);
    // A menu shares the nested corners, but pads its rows instead.
    const isNested = classes.some((c) => nested.has(c)) && !classes.some((c) => /-(menu|popover)$/.test(c));
    const isCard = classes.some((c) => card.has(c)) && !/:not\(\.ds-card(-stack)?\)/.test(r.selector);
    if (!isNested && !isCard) return [];
    const allowed = isNested ? /^(0|var\(--pad-nested(-sm)?\))$/ : /^(0|var\(--pad-(card|compact)\))$/;
    return r.decls.filter((d) => /^padding(-|$)/.test(d.prop) && !allowed.test(d.value)).map((d) => ({
      id: `${r.file}: ${r.selector} { ${d.prop}: ${d.value} }`, line: r.line,
      use: isNested ? 'inside a card, use var(--pad-nested) or var(--pad-nested-sm)' : 'use <Card>, which pads itself, or var(--pad-card) (var(--pad-compact) for small cards in a dense grid)',
    }));
  });
}

/** Every table has the shared look. */
export function tables(sources: Source[]): Finding[] {
  return elements(sources).filter((e) => e.tag === 'table' && !e.classes.includes('data-table'))
    .map((e) => ({ id: named(e), line: e.line, use: 'add the data-table class, inside a ds-table-scroll, with column headings' }));
}

/** The shared classes that give a <button> its look. */
const BUTTON_LOOK = /^ds-(btn|tab|seg-item|filter|toggle|row-open|entity-chip|crumb)$/;

/** Every <button> takes its look from the system. */
export function bareButtons(sources: Source[]): Finding[] {
  return elements(sources).filter((e) => e.tag === 'button' && !e.classes.some((c) => BUTTON_LOOK.test(c)))
    .map((e) => ({ id: named(e), line: e.line, use: 'use <Button>, or ds-btn with ds-ghost or ds-link when it reads as text' }));
}

/** Formatters whose result is an amount, a time or a count, never an identifier. */
const FIGURE = /^(fmtTrac\w*|fmtUsd\w*|fmtAt|fmtTime\w*|relAt|formatNumber|formatTrac|formatEth|formatDateTime|formatTime|formatBytes|formatBps)$/;

/** Mono is for identifiers, queries and code: a figure in it reads as one of those. */
export function monoFigures(sources: Source[]): Finding[] {
  const mono = new Set(cssRules(sources).filter((r) => r.decls.some((d) => /^font(-family)?$/.test(d.prop) && d.value.includes('--font-mono'))).flatMap((r) => subjectClasses(r.selector)));
  return elements(sources).filter((e) => e.classes.some((c) => mono.has(c)) && ts.isJsxElement(e.node) && callsIn(e.node, true).some((c) => FIGURE.test(c.name)))
    .map((e) => ({ id: named(e), line: e.line, use: 'figures use the interface type with tabular numbers (ds-num, mkt-figure); keep mono for the identifier beside them' }));
}

/** Faded text and controls take a token: --opacity-disabled, or a text colour for quieter text. */
export function opacities(sources: Source[]): Finding[] {
  return cssRules(sources).flatMap((r) => r.decls
    .filter((d) => d.prop === 'opacity' && Number(d.value) > 0 && Number(d.value) < 1)
    .map((d) => ({ id: `${r.file}: ${r.selector} { opacity: ${d.value} }`, line: r.line, use: 'use var(--opacity-disabled) for something off, or --text-secondary or --text-tertiary for quieter text' })));
}

/** A page's own frame takes the page widths, so its edges line up with every other page. */
const WIDE = 800;
export function pageWidths(sources: Source[]): Finding[] {
  // Dialogs and drawers open over a page; their width is their own.
  return cssRules(sources).filter((r) => !/dialog|drawer|modal/.test(r.selector)).flatMap((r) => r.decls
    .filter((d) => /^(max-)?width$/.test(d.prop) && [...d.value.matchAll(/(\d+(?:\.\d+)?)px/g)].some((m) => Number(m[1]) >= WIDE))
    .map((d) => ({ id: `${r.file}: ${r.selector} { ${d.prop}: ${d.value} }`, line: r.line, use: 'put ds-page (and ds-page-narrow for text and forms) on the page, or use var(--page-max) or var(--page-max-narrow)' })));
}

/** Words on a button that tries something again. "Reload page" isn't a Retry (DESIGN.md, Feedback states). */
const AGAIN = /^(Retry\b|Refresh\b|Try (now|again)\b|Check (now|again)\b|(Read|Prepare|Load) .*\bagain$)/;
/** A plus or an arrow typed at the edge of a label. A plus on its own counts only as the whole label: beside a number it means "or more". */
const TYPED = /^[+←→]|[→←]$/;

/** A control's icon is an icon: the refresh icon on Retry and Refresh, and no typed plus or arrow. */
export function buttonIcons(sources: Source[], copy: Readonly<Record<string, string>>): Finding[] {
  return elements(sources).filter((e) => e.tag === 'button' || e.tag === 'Button').flatMap((e) => {
    const words = ts.isJsxElement(e.node) ? wordsIn(e.node, copy) : [];
    const out: Finding[] = [];
    const again = words.find((w) => AGAIN.test(w));
    if (again && !hasElement(e.node, 'RefreshCw')) out.push({ id: `${e.file}: "${again}" without the refresh icon`, line: e.line, use: 'use <RetryButton> for Retry, or put <RefreshCw aria-hidden="true" /> before the words' });
    for (const w of words.filter((x) => TYPED.test(x) && (x !== '+' || words.length === 1))) out.push({ id: `${e.file}: "${w}" typed on a button`, line: e.line, use: 'use the icon instead: <Plus />, <ArrowRight />, <ArrowLeft />' });
    return out;
  });
}

/** Every call inside an element's children, by name. `own` leaves out what sits in an element with classes of its own. */
function callsIn(node: ts.JsxElement, own: boolean): { name: string; call: ts.CallExpression }[] {
  const out: { name: string; call: ts.CallExpression }[] = [];
  const visit = (n: ts.Node) => {
    if (own && (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) && classNames(n).length) return;
    if (ts.isJsxAttribute(n)) return;
    if (ts.isCallExpression(n)) out.push({ name: n.expression.getText(), call: n });
    ts.forEachChild(n, visit);
  };
  node.children.forEach(visit);
  return out;
}

/** What a button can say: its text, the strings it picks between, and text-table entries named by key. */
function wordsIn(node: ts.JsxElement, copy: Readonly<Record<string, string>>): string[] {
  const out: string[] = [];
  const shown = (n: ts.Expression): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
    else if (ts.isParenthesizedExpression(n)) shown(n.expression);
    else if (ts.isConditionalExpression(n)) { shown(n.whenTrue); shown(n.whenFalse); }
    else if (ts.isBinaryExpression(n)) { shown(n.left); shown(n.right); }
    else if (ts.isCallExpression(n) && n.expression.getText() === 'copy' && n.arguments[0]) {
      const key = (k: ts.Expression): void => {
        if (ts.isStringLiteral(k)) out.push(copy[k.text] ?? '');
        else if (ts.isParenthesizedExpression(k)) key(k.expression);
        else if (ts.isConditionalExpression(k)) { key(k.whenTrue); key(k.whenFalse); }
      };
      key(n.arguments[0]);
    } else visitChildren(n);
  };
  const visitChildren = (n: ts.Node): void => { if (ts.isJsxElement(n) || ts.isJsxFragment(n)) n.children.forEach(child); };
  const child = (n: ts.JsxChild): void => {
    if (ts.isJsxText(n)) out.push(n.text.replace(/\s+/g, ' '));
    else if (ts.isJsxExpression(n)) { if (n.expression) shown(n.expression); } else visitChildren(n);
  };
  node.children.forEach(child);
  return out.map((w) => w.trim()).filter(Boolean);
}

function hasElement(node: Jsx, name: string): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if ((ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) && tagName(n) === name) found = true;
    else ts.forEachChild(n, visit);
  };
  ts.forEachChild(node, visit);
  return found;
}
