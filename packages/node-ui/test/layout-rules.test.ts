// Layout rules (DESIGN.md, Checks): a card pads like a card, a table looks like a table, a
// button like a button. The value checks can't see these, because a wrong value here is
// usually a valid one somewhere else. The rules are in helpers/layout.ts.
//
// KNOWN holds what was off before the rules existed, and only gets shorter: a new mistake
// fails, and so does a line that has been fixed but is still listed.
import { describe, expect, it } from 'vitest';
import { COPY } from '../src/ui/marketplace/copy.generated.js';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EmptyState } from '../src/ui/components/ContextGraphPrimitives.js';
import { Card } from '../src/ui/components/ds/Card.js';
import { Note } from '../src/ui/components/ds/Note.js';
import { StatTile } from '../src/ui/components/ds/StatTile.js';
import { EligibilityVerdictBanner } from '../src/ui/components/Pca/EligibilityVerdictBanner.js';
import { WalletRow } from '../src/ui/components/Wallet/WalletRow.js';
import { SURFACE_COMPONENTS, bareButtons, buttonIcons, cardPadding, monoFigures, opacities, pageWidths, report, tables, type Finding, type Source } from './helpers/layout.js';
import { read, uiFiles, where } from './helpers/source.js';
import { KNOWN } from './layout-known.js';

/** The UI's own styles and screens; not the reference page, test pages or sample data. */
const ui: Source[] = uiFiles
  .filter((f) => /\.(css|tsx)$/.test(f))
  .map((f) => ({ file: where(f), text: '', path: f }))
  .filter(({ file }) => !/^design-system|(^|\/)__|^mocks\//.test(file))
  .map(({ file, path }) => ({ file, text: read(path) }));

const copy: Readonly<Record<string, string>> = COPY;
const RULES: Record<keyof typeof KNOWN, (sources: Source[]) => Finding[]> = {
  cardPadding, tables, bareButtons, monoFigures, opacities, pageWidths,
  buttonIcons: (sources) => buttonIcons(sources, copy),
};
const NAMES: Record<keyof typeof KNOWN, string> = {
  cardPadding: 'cards and what sits inside them use the padding tokens',
  tables: 'every table is a data-table',
  bareButtons: 'every button takes its look from the system',
  monoFigures: 'amounts, counts and times are not in the mono type',
  opacities: 'fading uses the opacity token',
  pageWidths: 'pages use the page widths',
  buttonIcons: 'Retry and Refresh have the refresh icon, and no button has a typed plus or arrow',
};

/** How many times each id appears: the same mistake twice in a file is two, so a second one can't hide behind the first. */
function count(list: readonly string[]): Map<string, number> {
  const n = new Map<string, number>();
  for (const id of list) n.set(id, (n.get(id) ?? 0) + 1);
  return n;
}

describe('layout rules', () => {
  for (const rule of Object.keys(RULES) as (keyof typeof KNOWN)[]) {
    const found = RULES[rule](ui);
    it(NAMES[rule], () => {
      const left = count(KNOWN[rule]);
      const fresh = found.filter(({ id }) => { const n = left.get(id) ?? 0; left.set(id, n - 1); return n <= 0; });
      expect(fresh.map(report)).toEqual([]);
    });
    it(`${NAMES[rule]}: the list of known cases holds only open ones`, () => {
      const open = count(found.map((f) => f.id));
      const fixed = KNOWN[rule].filter((id) => { const n = open.get(id) ?? 0; open.set(id, n - 1); return n <= 0; });
      expect(fixed, 'fixed: take these lines off layout-known.ts').toEqual([]);
    });
  }
});

it('a status tone is coloured only on its badge, so no other rule recolours every badge', () => {
  const loose = ui.filter((s) => s.file.endsWith('.css')).flatMap((s) => [...s.text.matchAll(/(?:^|[\s,}])(\.ds-tone-[\w-]+)(?=[\s,{])/g)].map((m) => `${s.file}: ${m[1]}`));
  expect(loose, 'use .ds-badge.ds-tone-… for a badge, or .ds-text-… for text').toEqual([]);
});

describe('the components that draw a card', () => {
  const PROPS: Record<string, [ComponentType<any>, object]> = {
    Card: [Card, {}], Note: [Note, {}], StatTile: [StatTile, { label: 'Peers' }], EmptyState: [EmptyState, { title: 'Nothing yet' }],
    WalletRow: [WalletRow, { address: '0x1111111111111111111111111111111111111111' }], EligibilityVerdictBanner: [EligibilityVerdictBanner, { verdict: 'unknown' }],
  };
  it.each(Object.entries(SURFACE_COMPONENTS))('<%s> puts its className on the card, with the classes listed', (name, classes) => {
    const [component, props] = PROPS[name]!;
    const html = renderToStaticMarkup(createElement(component, { ...props, className: 'given' }));
    const card = [...html.matchAll(/class="([^"]*)"/g)].map((m) => m[1]!.split(' ')).find((c) => c.includes('given'));
    expect(card).toEqual(expect.arrayContaining([...classes]));
  });
});

/** One file of each kind, so a rule that reads both sees both. */
const page = (tsx: string, css = ''): Source[] => [{ file: 'page.tsx', text: `export const Page = () => <>${tsx}</>;` }, { file: 'page.css', text: css }];
const ids = (findings: Finding[]) => findings.map((f) => f.id);

describe('layout rules catch the mistake they are for', () => {
  it('a card padded with a space token, though the space is on the scale', () => {
    const css = '.offer { padding: var(--space-24); } .offer.flush { padding: 0; } .offer .text { padding: var(--space-4); }';
    expect(ids(cardPadding(page('<div className="ds-card offer" />', css)))).toEqual(['page.css: .offer { padding: var(--space-24) }']);
    expect(cardPadding(page('<div className="ds-card offer" />', '.offer { padding: var(--pad-card); }'))).toEqual([]);
    expect(cardPadding(page('<div className="offer" />', css))).toEqual([]);
  });

  it('something inside a card padded like the card', () => {
    expect(ids(cardPadding(page('<div className="ds-card-nested tip" />', '.tip { padding: var(--pad-card); }')))).toEqual(['page.css: .tip { padding: var(--pad-card) }']);
    expect(cardPadding(page('<div className="ds-card-nested sort-menu" />', '.sort-menu { padding: var(--space-4); }'))).toEqual([]);
  });

  it('a padding put on a component that draws a card: <Card>, <Note> or <EmptyState>', () => {
    const found = (tsx: string, css: string) => ids(cardPadding(page(tsx, css)));
    expect(found('<EmptyState className="none" />', '.none { padding: var(--space-24); }')).toHaveLength(1);
    expect(found('<Card className="gate" /><Note className="tip" />', '.gate { padding: var(--space-24); } .tip { padding: var(--space-4); } .gate:not(.ds-card-stack) { padding: var(--space-4); }')).toHaveLength(2);
  });

  it('a class a card shares with other elements doesn\'t make them cards', () => {
    const tsx = '<div className="ds-card-nested profile active text-quiet" /><nav className="tabs"><button className="ds-tab sub active text-quiet" /></nav>';
    const css = '.tabs .sub.active { padding: var(--space-8); } .tabs .active { padding: var(--space-8); } .tabs > .text-quiet { padding: var(--space-4); }';
    expect(cardPadding(page(tsx, css))).toEqual([]);
    expect(ids(cardPadding(page(tsx, '.profile.active { padding: var(--space-8); }')))).toHaveLength(1);
    // With no place named it styles the card too, and so it does when the card is in that place.
    expect(ids(cardPadding(page(tsx, '.active { padding: var(--space-8); }')))).toHaveLength(1);
    expect(ids(cardPadding(page('<nav className="tabs"><div className="ds-card active" /></nav><i className="active" />', css)))).toEqual(['page.css: .tabs .active { padding: var(--space-8) }']);
  });

  it('a place in the selector counts the same whatever other markup there is', () => {
    const css = '.section .offer { padding: var(--space-24); }';
    const outside = '<div className="ds-card offer" />';
    const inside = `<div className="section">${outside}</div>`;
    for (const unrelated of ['', '<span className="offer" />']) {
      expect(cardPadding(page(outside + unrelated, css)), `outside ${unrelated}`).toEqual([]);
      expect(ids(cardPadding(page(inside + unrelated, css))), `inside ${unrelated}`).toEqual(['page.css: .section .offer { padding: var(--space-24) }']);
    }
  });

  it('a card in a narrow centre panel or the light theme, which are around every view', () => {
    const css = '.v10-center-content[data-narrow] .offer { padding: var(--space-8); } body.light .offer { padding: var(--space-8); }';
    expect(ids(cardPadding(page('<div className="ds-card offer" />', css)))).toHaveLength(2);
  });

  it('a card named inside :is()', () => {
    expect(ids(cardPadding(page('<div className="x"><div className="ds-card offer" /></div>', '.x :is(.row, .offer) { padding: var(--space-24); }')))).toHaveLength(1);
  });

  it('keeps what a :not() rules out, even around :is() and :where()', () => {
    const css = '.offer:not(:is(.flush, .compact)) { padding: var(--space-24); }';
    expect(ids(cardPadding(page('<div className="ds-card offer flush" />', css)))).toEqual([]);
    expect(ids(cardPadding(page('<div className="ds-card offer" />', css)))).toHaveLength(1);
    expect(ids(cardPadding(page('<div className="ds-card offer compact" />', '.offer:where(:not(.compact)) { padding: var(--space-24); }')))).toEqual([]);
    // A :not() that names no class, such as a state, doesn't rule the card out.
    expect(ids(cardPadding(page('<div className="ds-card offer" />', '.offer:not(:hover) { padding: var(--space-24); }')))).toHaveLength(1);
  });

  it('a card in only one of a selector list', () => {
    expect(ids(cardPadding(page('<div className="ds-card offer" />', '.row, .other .offer, .offer.big { padding: var(--space-24); }')))).toEqual([]);
    expect(ids(cardPadding(page('<div className="ds-card offer" />', '.row, .offer { padding: var(--space-24); }')))).toHaveLength(1);
  });

  it('a table without the shared look', () => {
    expect(ids(tables(page('<table className="rows" /><table className="data-table rows" />')))).toEqual(['page.tsx: <table rows>']);
  });

  it('a button with no shared class', () => {
    expect(ids(bareButtons(page('<button className="seller">A</button><button>B</button><button className={on ? "ds-tab on" : "ds-tab"}>C</button>')))).toEqual(['page.tsx: <button seller>', 'page.tsx: <button>']);
  });

  it('an amount in the mono type, but not an identifier, nor a figure with its own class', () => {
    const css = '.code { font-family: var(--font-mono); }';
    expect(ids(monoFigures(page('<b className="code">{fmtTrac(x)} TRAC</b>', css)))).toEqual(['page.tsx: <b code>']);
    expect(monoFigures(page('<b className="code">{fmtHex(x)}</b><p className="code">{id}<i className="fig">{fmtTrac(x)}</i></p>', css))).toEqual([]);
  });

  it('a faded row with its own opacity, but not a hidden one or an animation', () => {
    const css = '.row.off { opacity: .6; } .tip { opacity: 0; } .ok { opacity: var(--opacity-disabled); } @keyframes in { 50% { opacity: .5; } }';
    expect(ids(opacities(page('', css)))).toEqual(['page.css: .row.off { opacity: .6 }']);
  });

  it('a page with a width of its own', () => {
    expect(ids(pageWidths(page('', '.frame { max-width: 1040px; } .field { max-width: 360px; } .ok { max-width: var(--page-max-narrow); }')))).toEqual(['page.css: .frame { max-width: 1040px }']);
  });

  it('Retry or Refresh without its icon, also when the words come from the text table', () => {
    const table = { 'load.retry': 'Retry', 'load.now': 'Check now', 'state.working': 'Working…' };
    const found = (tsx: string) => ids(buttonIcons(page(tsx), table));
    expect(found('<button>Retry</button>')).toHaveLength(1);
    expect(found("<button>{copy('load.retry')}</button>")).toEqual(['page.tsx: "Retry" without the refresh icon']);
    expect(found("<Button>{busy ? copy('state.working') : copy('load.now')}</Button>")).toHaveLength(1);
    expect(found("<button>{copy(busy ? 'state.working' : 'load.now')}</button>")).toHaveLength(1);
    expect(found("<button><RefreshCw />{copy('load.retry')}</button><button>Reload page</button><button>Sign it again</button>")).toEqual([]);
  });

  it('a count that ends in a plus isn\'t a typed icon', () => {
    expect(buttonIcons(page('<button>{n}{more ? "+" : ""} entities</button>'), {})).toEqual([]);
  });

  it('reads a button\'s words as the writing checks read text: templates, constants and && too', () => {
    const table = { 'load.retry': 'Retry' };
    // A value in a template splits the words around it, as in JSX, so a plus beside a count is fine.
    expect(buttonIcons(page('<button>{open ? \'Show less\' : `+${n - 3} more`}</button>'), table)).toEqual([]);
    expect(ids(buttonIcons(page('<button>{`Retry ${name}`}</button>'), table))).toEqual(['page.tsx: "Retry" without the refresh icon']);
    expect(ids(buttonIcons(page('<button>{failed && copy(\'load.retry\')}</button>'), table))).toHaveLength(1);
  });

  it('a plus or an arrow typed on a button', () => {
    expect(ids(buttonIcons(page("<button>+ Add a buyer</button><button>{copy('next')}</button><button>A → B</button>"), { next: 'Continue →' }))).toEqual([
      'page.tsx: "+ Add a buyer" typed on a button', 'page.tsx: "Continue →" typed on a button',
    ]);
  });
});
