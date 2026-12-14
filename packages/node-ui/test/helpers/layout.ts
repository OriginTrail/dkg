// The layout rules (DESIGN.md, Checks): what a value is for, not only whether it's on the
// scale. 24px is a valid space, so a card with 24px padding passes every value check; here
// it doesn't, because a card's padding is --pad-card. test/layout-rules.test.ts runs these
// over the UI and over deliberate mistakes.
import postcss from 'postcss';
import selectorParser from 'postcss-selector-parser';
import ts from 'typescript';
import { isSharedButton } from '../../scripts/design-core.mjs';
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

/**
 * A selector, read by postcss-selector-parser: its alternatives, each a list of compounds
 * (one element's part of it), the styled element last. Combinators only separate them.
 */
const parseSelector = (text: string): Selector => {
  try { return selectorParser().astSync(text); } catch { return selectorParser().astSync('*'); }
};
type Selector = ReturnType<ReturnType<typeof selectorParser>['astSync']>;
type Complex = Selector['nodes'][number];
type Part = Complex['nodes'][number];

/** A complex selector's compounds, each the nodes between two combinators. */
function compoundsOf(complex: Complex): Part[][] {
  const out: Part[][] = [[]];
  for (const node of complex.nodes) {
    if (node.type === 'combinator') out.push([]);
    else out[out.length - 1]!.push(node);
  }
  return out.filter((c) => c.length);
}

const pseudoName = (node: Part) => (node.type === 'pseudo' ? node.value.toLowerCase() : '');
/** The selectors inside a :is(), :where() or :not(). */
const inner = (node: Part) => (node.type === 'pseudo' ? (node.nodes as Complex[]) : []);

/** Whether a compound names a class, itself or in a :is() or :where(), so it can only style elements that have it. */
function namesClass(compound: Part[]): boolean {
  return compound.some((n) => n.type === 'class'
    || ([':is', ':where'].includes(pseudoName(n)) && inner(n).some((c) => compoundsOf(c).at(-1) && namesClass(compoundsOf(c).at(-1)!))));
}

/**
 * Whether a compound can style an element with these classes. A part counts by its classes:
 * tags, states and attributes are ignored, and so is what's inside :has(), which is about
 * other elements. :is() and :where() need one of their selectors; :not() rules out an element
 * one of its selectors matches, when that selector names a class. Around the element (`isOwn`
 * false), :not() is ignored, since the classes there come from every element around it.
 */
function compoundMatches(compound: Part[], classes: ReadonlySet<string>, around: ReadonlySet<string>, isOwn: boolean): boolean {
  return compound.every((n) => {
    if (n.type === 'class') return classes.has(n.value);
    const name = pseudoName(n);
    if (name === ':is' || name === ':where') return inner(n).some((c) => complexMatches(c, classes, around));
    if (name === ':not') return !isOwn || !inner(n).some((c) => namesClass(compoundsOf(c).at(-1) ?? []) && complexMatches(c, classes, around));
    return true;
  });
}

/** A complex selector: its last compound on the element, every compound before it on what's around it. */
function complexMatches(complex: Complex, classes: ReadonlySet<string>, around: ReadonlySet<string>): boolean {
  const parts = compoundsOf(complex);
  const own = parts.pop();
  return !!own && compoundMatches(own, classes, around, true) && parts.every((part) => compoundMatches(part, around, around, false));
}

/** What the app puts around every view, always in another file: the theme and the centre panel. */
const AROUND_EVERY_VIEW = ['light', 'v10-center-content'];

/**
 * Whether a selector styles this element, from the selector and the element alone: its
 * last part by the classes on the element, and every part before it by the classes on the
 * elements around it in its file. A part counts by its classes (compoundMatches says how),
 * and whether it's a direct child is ignored. A place that only another file names doesn't
 * count, except what's around every view.
 */
function styles(selector: string, e: Element): boolean {
  const classes = new Set(e.classes);
  return parseSelector(selector).nodes.some((complex) => {
    const own = compoundsOf(complex).at(-1);
    return !!own && namesClass(own) && complexMatches(complex, classes, e.around);
  });
}

interface Element { file: string; line: number; node: Jsx; tag: string; classes: string[]; /** The classes on the elements around it in its file. */ around: ReadonlySet<string> }

function elements(sources: Source[]): Element[] {
  const out: Element[] = [];
  for (const { file, text } of sources.filter(isTsx)) {
    const tree = parseTsx(text, file);
    walkJsx(tree, (node, ancestors) => {
      out.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1, node, tag: tagName(node), classes: classNames(node), around: new Set([...AROUND_EVERY_VIEW, ...ancestors.flatMap(classNames)]) });
    });
  }
  return out;
}

/** An element's name in a finding: its classes, or its tag when it has none. */
const named = (e: Element) => `${e.file}: <${e.tag}${e.classes.length ? ` ${e.classes.join(' ')}` : ''}>`;

const isSurface = (classes: readonly string[]) => classes.includes('ds-card') || classes.includes('ds-card-nested');

/**
 * The components that draw a surface and put the className they're given on it, with the
 * classes they add: a class on one is a class on the card. Add a new one here; the test
 * renders each and compares.
 */
export const SURFACE_COMPONENTS: Readonly<Record<string, readonly string[]>> = {
  Card: ['ds-card', 'ds-card-stack'],
  StatTile: ['ds-card', 'stat-card'],
  EmptyState: ['ds-card', 'v10-empty-state'],
  Note: ['ds-card-nested', 'ds-note'],
  WalletRow: ['ds-card-nested', 'v10-wallet-row'],
  EligibilityVerdictBanner: ['ds-card-nested', 'v10-pca-verdict-banner'],
};

/** A card pads with --pad-card or --pad-compact, and what sits inside one with --pad-nested or --pad-nested-sm; 0 when its parts pad themselves. */
export function cardPadding(sources: Source[]): Finding[] {
  const all = elements(sources).map((e) => ({ ...e, classes: [...(SURFACE_COMPONENTS[e.tag] ?? []), ...e.classes] }));
  // A menu shares the nested corners, but pads its rows instead.
  const surfaces = all.filter((e) => isSurface(e.classes) && !e.classes.some((c) => /-(menu|popover)$/.test(c)));
  return cssRules(sources).filter((r) => !r.selector.includes('::') && r.decls.some((d) => /^padding(-|$)/.test(d.prop))).flatMap((r) => {
    const styled = surfaces.filter((e) => styles(r.selector, e));
    if (!styled.length) return [];
    const isNested = styled.some((e) => e.classes.includes('ds-card-nested'));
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

/** Every <button> takes its look from the system. */
export function bareButtons(sources: Source[]): Finding[] {
  return elements(sources).filter((e) => e.tag === 'button' && !isSharedButton(e.classes))
    .map((e) => ({ id: named(e), line: e.line, use: 'use <Button>, or ds-btn with ds-ghost or ds-link when it reads as text' }));
}

/** Formatters whose result is an amount, a time or a count, never an identifier. */
const FIGURE = /^(fmtTrac\w*|fmtUsd\w*|fmtAt|fmtTime\w*|relAt|formatNumber|formatTrac|formatEth|formatDateTime|formatTime|formatBytes|formatBps)$/;

/** Mono is for identifiers, queries and code: a figure in it reads as one of those. */
export function monoFigures(sources: Source[]): Finding[] {
  const mono = cssRules(sources).filter((r) => r.decls.some((d) => /^font(-family)?$/.test(d.prop) && d.value.includes('--font-mono')));
  return elements(sources).filter((e) => mono.some((r) => styles(r.selector, e)) && ts.isJsxElement(e.node) && callsIn(e.node, true).some((c) => FIGURE.test(c.name)))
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
