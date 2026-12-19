import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { parseRdfLiteralTerm, XSD_STRING_DATATYPE } from '@origintrail-official/dkg-rdf-utils';
import {
  copyKeyParts,
  noCopyKeys,
  planMemberWindow,
  spreadKeysNotDone,
  type MemberTriple,
} from '../src/read-graph/member-windows.js';
import { readGraphCountDeadlineMs } from '../src/read-graph/member-window-copy.js';
import type { ReadGraphCopyKeys } from '../src/read-graph/statements.js';
import { propertyOptions } from '../../../scripts/testing/property-options.js';

const t = (s: string, p: string, o: string): MemberTriple => [s, p, o];
const XSD_INTEGER = 'http://www.w3.org/2001/XMLSchema#integer';

/** The triples of `graph` that `keys` name, as the keyed copy statement names them. */
function named(graph: readonly MemberTriple[], keys: ReadGraphCopyKeys): MemberTriple[] {
  const blank = (term: string) => term.startsWith('_:');
  // A literal key names the one literal of its lexical form and its language tag or datatype (neither when plain).
  const literal = (term: string, lexical: string, language: string, datatype: string) => {
    const parsed = term.startsWith('"') ? parseRdfLiteralTerm(term, { combineSurrogatePairs: true }) : null;
    if (parsed === null || parsed.value !== lexical) return false;
    if (parsed.kind === 'language') return parsed.language === language;
    return language === '' && (parsed.kind === 'typed' && parsed.datatype !== XSD_STRING_DATATYPE ? parsed.datatype : '') === datatype;
  };
  return graph.filter(([s, p, o]) =>
    (keys.subjects ?? []).includes(s)
    || (keys.pairs ?? []).some(([ks, kp]) => ks === s && kp === p)
    || (keys.triples ?? []).some(([ks, kp, ko]) => ks === s && kp === p && ko === o)
    || (keys.literals ?? []).some(([ks, kp, lexical, language, datatype]) => ks === s && kp === p && literal(o, lexical, language, datatype))
    || (keys.blankObjects ?? []).some(([ks, kp]) => ks === s && kp === p && blank(o))
    || (keys.blankSubjects ?? []).some((kp) => kp === p && blank(s)));
}

/**
 * Walk `graph`, in the store's order, in windows of `size` as a build does: each window read as a set in the order
 * `shuffle` gives it, its edges read in order, the keys counted and planned again by triple when they name more.
 */
function walk(graph: readonly MemberTriple[], size: number, shuffle: (rows: MemberTriple[]) => MemberTriple[]) {
  const windows: Array<{ exact: MemberTriple[]; spread: MemberTriple[] }> = [];
  const done = new Set<string>();
  let previous: MemberTriple | undefined;
  for (let position = 0; position < graph.length; position += size) {
    const rows = shuffle(graph.slice(position, position + size));
    const next = graph[position + rows.length];
    let keys = planMemberWindow(rows, previous, next);
    if (named(graph, keys.exact).length > size) keys = planMemberWindow(rows, previous, next, { byTriple: true });
    windows.push({ exact: named(graph, keys.exact), spread: named(graph, spreadKeysNotDone(keys.spread, done)) });
    previous = graph[position + rows.length - 1];
  }
  return windows;
}

describe('read-graph member windows', () => {
  it('names each subject inside a window whole, in any order of the window', () => {
    const rows = [t('urn:b', 'urn:p', '"3"'), t('urn:a', 'urn:q', '"2"'), t('urn:a', 'urn:p', '"1"')];
    expect(planMemberWindow(rows, undefined, undefined)).toEqual({
      exact: { subjects: ['urn:b', 'urn:a'], pairs: [], triples: [], literals: [] },
      spread: { blankObjects: [], blankSubjects: [] },
    });
  });

  it('names the subjects at its edges by predicate, and the predicates cut at its edges by triple', () => {
    // urn:a began before the window in urn:p, and urn:c runs on past it in urn:q.
    const rows = [
      t('urn:c', 'urn:q', 'urn:o1'), t('urn:a', 'urn:p', '"1"'), t('urn:c', 'urn:p', '"x\\"y"@en'), t('urn:a', 'urn:q', '"2"'),
      t('urn:b', 'urn:p', '"3"'), t('urn:c', 'urn:q', '_:b1'), t('urn:c', 'urn:q', '"4"^^<urn:dt>'),
    ];
    expect(planMemberWindow(rows, t('urn:a', 'urn:p', '"0"'), t('urn:c', 'urn:q', '"5"'))).toEqual({
      exact: {
        subjects: ['urn:b'],
        pairs: [['urn:c', 'urn:p'], ['urn:a', 'urn:q']],
        triples: [['urn:c', 'urn:q', 'urn:o1']],
        literals: [['urn:c', 'urn:q', '4', '', 'urn:dt'], ['urn:a', 'urn:p', '1', '', '']],
      },
      spread: { blankObjects: [['urn:c', 'urn:q']], blankSubjects: [] },
    });
    // A subject that fills the window and runs on past both of its edges, in one predicate.
    expect(planMemberWindow([t('urn:a', 'urn:p', 'urn:o2')], t('urn:a', 'urn:p', 'urn:o1'), t('urn:a', 'urn:p', 'urn:o3')))
      .toMatchObject({ exact: { subjects: [], pairs: [], triples: [['urn:a', 'urn:p', 'urn:o2']] } });
  });

  it('names a triple with a blank-node subject by its predicate, and every triple alone by triple', () => {
    const rows = [t('_:b1', 'urn:p', '"1"'), t('_:b1', 'urn:q', '_:b2'), t('_:b2', 'urn:p', '"2"'), t('urn:a', 'urn:p', '_:b1'), t('urn:a', 'urn:p', '"3"^^<urn:dt>')];
    expect(planMemberWindow(rows, undefined, undefined)).toMatchObject({ exact: { subjects: ['urn:a'] }, spread: { blankObjects: [], blankSubjects: ['urn:p', 'urn:q'] } });
    expect(planMemberWindow(rows, undefined, undefined, { byTriple: true })).toEqual({
      exact: { subjects: [], pairs: [], triples: [], literals: [['urn:a', 'urn:p', '3', '', 'urn:dt']] },
      spread: { blankObjects: [['urn:a', 'urn:p']], blankSubjects: ['urn:p', 'urn:q'] },
    });
    expect(() => planMemberWindow([t('urn:a', 'urn:p', '"unclosed')], undefined, undefined, { byTriple: true })).toThrow(/cannot read the literal/);
  });

  it('names a literal by its lexical form with its language tag or datatype, so one key names one triple', () => {
    const rows = [t('urn:a', 'urn:p', '"7"'), t('urn:a', 'urn:p', '"7"@en-us'), t('urn:a', 'urn:p', `"7"^^<${XSD_INTEGER}>`), t('urn:a', 'urn:p', `"x"^^<${XSD_INTEGER}>`)];
    const { exact } = planMemberWindow(rows, undefined, undefined, { byTriple: true });
    expect(exact.literals).toEqual([
      ['urn:a', 'urn:p', '7', '', ''], ['urn:a', 'urn:p', '7', 'en-us', ''], ['urn:a', 'urn:p', '7', '', XSD_INTEGER], ['urn:a', 'urn:p', 'x', '', XSD_INTEGER],
    ]);
    // A literal typed xsd:string is plain in the form a store reads it, and keyed as one.
    expect(planMemberWindow([t('urn:a', 'urn:p', `"7"^^<${XSD_STRING_DATATYPE}>`)], undefined, undefined, { byTriple: true }).exact.literals).toEqual([['urn:a', 'urn:p', '7', '', '']]);
    for (const key of exact.literals!) expect(named(rows, { literals: [key] })).toHaveLength(1);
  });

  it('gives each wider key once, and cuts keys into parts of one kind', () => {
    const done = new Set<string>();
    expect(spreadKeysNotDone({ blankSubjects: ['urn:p', 'urn:q'], blankObjects: [['urn:a', 'urn:p']] }, done)).toEqual({ blankSubjects: ['urn:p', 'urn:q'], blankObjects: [['urn:a', 'urn:p']] });
    const again = spreadKeysNotDone({ blankSubjects: ['urn:q', 'urn:r'], blankObjects: [['urn:a', 'urn:p']] }, done);
    expect(again).toEqual({ blankSubjects: ['urn:r'], blankObjects: [] });
    expect(noCopyKeys({ blankSubjects: [], blankObjects: [] })).toBe(true);
    expect(noCopyKeys(again)).toBe(false);
    expect(copyKeyParts({ subjects: ['urn:a', 'urn:b', 'urn:c'], pairs: [['urn:a', 'urn:p']] }, 2))
      .toEqual([{ subjects: ['urn:a', 'urn:b'] }, { subjects: ['urn:c'] }, { pairs: [['urn:a', 'urn:p']] }]);
  });

  it('copies every triple of a graph, each window within its size, whatever order the store and its reads keep', () => {
    const term = fc.constantFrom('urn:a', 'urn:b', 'urn:c', 'urn:d', '_:b1', '_:b2');
    const object = fc.constantFrom('urn:o1', 'urn:o2', '"1"', '"1"@en', '"x\\"y"', '"2"^^<urn:dt>', '_:b1', '_:b3');
    const triple = fc.tuple(term, fc.constantFrom('urn:p', 'urn:q', 'urn:r'), object);
    const graphs = fc.uniqueArray(triple, { selector: (row) => row.join(' '), maxLength: 60 });
    fc.assert(fc.property(graphs, fc.integer({ min: 1, max: 12 }), fc.boolean(), fc.integer(), (rows, size, together, seed) => {
      // Blazegraph's order keeps subjects and their predicates together, and a read of a window comes back shuffled;
      // Oxigraph's in-memory order need not keep them together.
      const graph = together ? [...rows].sort((x, y) => (x.join(' ') < y.join(' ') ? -1 : 1)) : rows;
      const shuffle = (window: MemberTriple[]) => window.map((row, at) => ({ row, key: (at * 7919 + seed) % 101 })).sort((x, y) => x.key - y.key).map(({ row }) => row);
      const windows = walk(graph, size, shuffle);
      const copied = new Set(windows.flatMap(({ exact, spread }) => [...exact, ...spread].map((row) => row.join(' '))));
      expect([...copied].sort()).toEqual(graph.map((row) => row.join(' ')).sort());
      for (const { exact } of windows) expect(exact.length).toBeLessThanOrEqual(size);
    }), propertyOptions());
  });
});

describe('the deadline of the count that ends a copy from one streamed read', () => {
  it('grows with the triples the read handed out, doubles with each attempt, and stays short of five minutes', () => {
    // 10 s per million triples: about 100 s for a member graph of ten million.
    expect([1, 2, 3, 4].map((attempt) => readGraphCountDeadlineMs(9_951_951, attempt))).toEqual([99_520, 199_040, 280_000, 280_000]);
    expect(readGraphCountDeadlineMs(50_001, 1)).toBe(501);
    expect(readGraphCountDeadlineMs(0, 1)).toBe(0);
    expect(readGraphCountDeadlineMs(100_000_000, 1)).toBe(280_000);
  });
});
