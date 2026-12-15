// SPDX-License-Identifier: Apache-2.0

/**
 * The windows in which a build copies a member graph that holds more triples
 * than one copy may move (`triplesPerCopy`).
 *
 * A window is the triples at a run of positions in the store's order of the
 * graph, read under the read graph's lock and copied by keys that name them
 * ({@link readGraphCopyKeyed}). An update cannot page the graph itself:
 * Blazegraph reads no position in an update, and pages one by `OFFSET` in an
 * order that changes from one request to the next. A read of a whole window
 * is not in order either: Blazegraph returns the right triples for the
 * positions, in chunks whose order changes. So a plan takes the window's
 * triples as a set, and learns the triples just before and after it from
 * reads of one or two triples, which come back in order.
 *
 * Blazegraph's order of a graph keeps the triples of a subject together, and
 * those of a subject and predicate together within them. So every subject of
 * a window but the one it starts in and the one that runs on past it lies
 * whole in it, and is named whole. The two subjects at its edges are named by
 * subject and predicate, and the predicate cut at an edge triple by triple:
 * by its object, a literal by its lexical form and its language tag or
 * datatype, which name it alone in a lookup by index. An order that
 * scatters a subject's triples (Oxigraph's in-memory store reads a graph in
 * the reverse order of its writes) makes a whole subject name more than the
 * window, so the build counts what the keys name and plans the window again
 * by triple when they name more ({@link planMemberWindow}'s `byTriple`).
 *
 * A blank node has no name an operation can carry, so a triple with a
 * blank-node subject is named with every triple of its predicate that has
 * one, and a triple with a blank-node object that is named alone, with every
 * such triple of its subject and predicate. Those wider keys
 * ({@link MemberWindowKeys.spread}) can name triples outside the window, each
 * one a triple of the graph.
 */

import { parseRdfLiteralTerm, XSD_STRING_DATATYPE } from '@origintrail-official/dkg-rdf-utils';
import type { ReadGraphCopyKeys } from './statements.js';

/** One triple of a member graph as a store reads it: a bare IRI, a `_:` blank node or a canonical literal in each place. */
export type MemberTriple = readonly [subject: string, predicate: string, object: string];

/** The keys that copy one window of a member graph. */
export interface MemberWindowKeys {
  /** Keys that name only triples of the window, in an order that keeps a subject's triples together. */
  readonly exact: ReadGraphCopyKeys;
  /** Keys for triples that a blank node keeps from being named alone, which can name more of the graph. */
  readonly spread: ReadGraphCopyKeys;
}

/**
 * Plan the keys of one window: `triples` are its triples in any order,
 * `previous` the triple just before it in the store's order and `next` the
 * one just after it, if any. With `byTriple`, every triple is named alone.
 */
export function planMemberWindow(
  triples: readonly MemberTriple[],
  previous: MemberTriple | undefined,
  next: MemberTriple | undefined,
  options: { readonly byTriple?: boolean } = {},
): MemberWindowKeys {
  const keys = new WindowKeys();
  for (const [subject, rows] of groupBy(triples, 0)) {
    if (isBlankNode(subject)) {
      for (const [, predicate] of rows) keys.blankSubject(predicate);
      continue;
    }
    const before = previous?.[0] === subject;
    const beyond = next?.[0] === subject;
    if (options.byTriple !== true && !before && !beyond) {
      keys.subject(subject);
      continue;
    }
    for (const [predicate, part] of groupBy(rows, 1)) {
      const cut = options.byTriple === true || (before && previous?.[1] === predicate) || (beyond && next?.[1] === predicate);
      if (!cut) keys.pair(subject, predicate);
      else for (const [, , object] of part) keys.object(subject, predicate, object);
    }
  }
  return { exact: keys.exact(), spread: keys.spread() };
}

/** The spread keys of `keys` that are not in `done`, which then holds them all. */
export function spreadKeysNotDone(keys: ReadGraphCopyKeys, done: Set<string>): ReadGraphCopyKeys {
  const fresh = <T>(list: readonly T[] | undefined, kind: string) => (list ?? []).filter((key) => {
    const id = JSON.stringify([kind, key]);
    if (done.has(id)) return false;
    done.add(id);
    return true;
  });
  return { blankObjects: fresh(keys.blankObjects, 'o'), blankSubjects: fresh(keys.blankSubjects, 's') };
}

/** `keys` cut into parts of at most `rows` keys each, one kind of key to a part, so no operation grows with the window. */
export function copyKeyParts(keys: ReadGraphCopyKeys, rows: number): ReadGraphCopyKeys[] {
  const parts: ReadGraphCopyKeys[] = [];
  for (const kind of KINDS) {
    const list: readonly unknown[] = keys[kind] ?? [];
    for (let at = 0; at < list.length; at += rows) parts.push({ [kind]: list.slice(at, at + rows) });
  }
  return parts;
}

/** How many keys `keys` hold, of every kind. */
export function copyKeyCount(keys: ReadGraphCopyKeys): number {
  return KINDS.reduce((count, kind) => count + (keys[kind]?.length ?? 0), 0);
}

/** Whether `keys` name nothing. */
export function noCopyKeys(keys: ReadGraphCopyKeys): boolean {
  return copyKeyCount(keys) === 0;
}

const KINDS = ['subjects', 'pairs', 'triples', 'literals', 'blankObjects', 'blankSubjects'] as const satisfies readonly (keyof ReadGraphCopyKeys)[];

class WindowKeys {
  private readonly subjects = new Set<string>();
  private readonly pairs = new Map<string, readonly [string, string]>();
  private readonly triples = new Map<string, readonly [string, string, string]>();
  private readonly literals = new Map<string, readonly [string, string, string, string, string]>();
  private readonly blankObjects = new Map<string, readonly [string, string]>();
  private readonly blankSubjects = new Set<string>();

  subject(subject: string): void {
    this.subjects.add(subject);
  }

  pair(subject: string, predicate: string): void {
    this.pairs.set(JSON.stringify([subject, predicate]), [subject, predicate]);
  }

  object(subject: string, predicate: string, object: string): void {
    if (isBlankNode(object)) {
      this.blankObjects.set(JSON.stringify([subject, predicate]), [subject, predicate]);
      return;
    }
    if (!object.startsWith('"')) {
      this.triples.set(JSON.stringify([subject, predicate, object]), [subject, predicate, object]);
      return;
    }
    const literal = parseRdfLiteralTerm(object, { combineSurrogatePairs: true });
    if (literal === null) throw new Error(`A read-graph copy cannot read the literal ${object.slice(0, 80)}`);
    const language = literal.kind === 'language' ? literal.language : '';
    const datatype = literal.kind === 'typed' && literal.datatype !== XSD_STRING_DATATYPE ? literal.datatype : '';
    const key = [subject, predicate, literal.value, language, datatype] as const;
    this.literals.set(JSON.stringify(key), key);
  }

  blankSubject(predicate: string): void {
    this.blankSubjects.add(predicate);
  }

  exact(): ReadGraphCopyKeys {
    return { subjects: [...this.subjects], pairs: [...this.pairs.values()], triples: [...this.triples.values()], literals: [...this.literals.values()] };
  }

  spread(): ReadGraphCopyKeys {
    return { blankObjects: [...this.blankObjects.values()], blankSubjects: [...this.blankSubjects] };
  }
}

/** `triples` by subject (`0`) or by predicate (`1`), in the order each first appears. */
function groupBy(triples: readonly MemberTriple[], place: 0 | 1): Map<string, MemberTriple[]> {
  const groups = new Map<string, MemberTriple[]>();
  for (const triple of triples) {
    const group = groups.get(triple[place]);
    if (group === undefined) groups.set(triple[place], [triple]);
    else group.push(triple);
  }
  return groups;
}

function isBlankNode(term: string): boolean {
  return term.startsWith('_:');
}
