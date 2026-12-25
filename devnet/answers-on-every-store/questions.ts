// SPDX-License-Identifier: Apache-2.0
/**
 * The data of the suite, the questions it asks, and the right rows. The right
 * rows come from the data below and from nothing a node said. This file knows
 * no node, so `questions.test.ts` can check it without a devnet.
 */

import { normTerm, unwrapIri, type SparqlBindingCell } from '../_bootstrap/select-response.js';

export interface Statement { subject: string; predicate: string; object: string }
export type Row = Record<string, string>;

/** One asset holds one task: every statement a question joins is inside one asset. */
export interface Task {
  id: string;
  title: string;
  kind: string;
  size: number;
  /** A task without a limit may have any size. */
  limit?: number;
  note?: string;
  /** What the task uses: something its own section allows, something only the other section allows, or both. */
  uses: readonly ('own' | 'other')[];
}

export interface Data {
  published: Task[];
  /** The first version of the last published task: no answer may show it once the update has arrived. */
  beforeUpdate: Task;
  shared: Task[];
  /** Shared only after the others have expired. */
  sharedLater: Task;
}

/**
 * Published and shared tasks each have one without a note, one over its limit,
 * one that uses something not allowed, and a kind that comes twice. The sizes
 * sort differently as numbers and as text.
 */
export function makeData(run: string): Data {
  const id = (n: number): string => `urn:answers:${run}:task-${n}`;
  return {
    published: [
      { id: id(1), title: 'Task 1', kind: 'red', size: 8, limit: 10, note: 'Note 1', uses: ['own', 'other'] },
      { id: id(2), title: 'Task 2', kind: 'green', size: 30, limit: 20, uses: ['own'] },
      { id: id(3), title: 'Task 3, second version', kind: 'red', size: 100, note: 'Note 3', uses: ['own'] },
    ],
    beforeUpdate: { id: id(3), title: 'Task 3, first version', kind: 'blue', size: 5, uses: ['other'] },
    shared: [
      { id: id(4), title: 'Task 4', kind: 'green', size: 9, limit: 5, note: 'Note 4', uses: ['own'] },
      { id: id(5), title: 'Task 5', kind: 'green', size: 40, limit: 50, uses: ['other'] },
      { id: id(6), title: 'Task 6', kind: 'yellow', size: 200, note: 'Note 6', uses: ['own'] },
    ],
    sharedLater: { id: id(7), title: 'Task 7', kind: 'red', size: 1, uses: ['own'] },
  };
}

const predicate = (name: string): string => `urn:answers:p:${name}`;
const [TITLE, KIND, SIZE, LIMIT, NOTE, IN, USES, ALLOWS] = ['title', 'kind', 'size', 'limit', 'note', 'in', 'uses', 'allows']
  .map((name) => `<${predicate(name)}>`);
const text = (value: string): string => `"${value}"`;
const number = (value: number): string => `"${value}"^^<http://www.w3.org/2001/XMLSchema#integer>`;

/** The statements of a task, as the node's API takes them. */
export function statementsOf(task: Task): Statement[] {
  const [own, other] = [`${task.id}:section-own`, `${task.id}:section-other`];
  const thing = (section: 'own' | 'other'): string => `${task.id}:thing-${section}`;
  const all: Array<[string, string, string]> = [
    [task.id, 'title', text(task.title)],
    [task.id, 'kind', text(task.kind)],
    [task.id, 'size', number(task.size)],
    ...(task.limit === undefined ? [] : [[task.id, 'limit', number(task.limit)] as [string, string, string]]),
    ...(task.note === undefined ? [] : [[task.id, 'note', text(task.note)] as [string, string, string]]),
    [task.id, 'in', own],
    ...task.uses.map((section): [string, string, string] => [task.id, 'uses', thing(section)]),
    [own, 'allows', thing('own')],
    [other, 'allows', thing('other')],
  ];
  return all.map(([subject, name, object]) => ({ subject, predicate: predicate(name), object }));
}

export interface Question {
  name: string;
  sparql: string;
  /** The right rows over these tasks. */
  want: (tasks: readonly Task[]) => Row[];
  /** The order of the rows is part of the answer. */
  ordered?: boolean;
  /**
   * Over published and shared data together, a node applies ORDER BY, LIMIT and
   * OFFSET to each part, the published rows first, unless the question counts
   * or groups (QueryOptions.includeSharedMemory). To be changed here with #4471.
   */
  eachPart?: boolean;
}

const XSD = 'http://www.w3.org/2001/XMLSchema#';
/**
 * A cell as the rows below spell it: an IRI and a plain text bare, anything
 * else with its datatype or language, so the number 3 is not the text "3".
 */
export function plainValue(cell: SparqlBindingCell): string {
  const term = unwrapIri(normTerm(cell));
  const literal = /^"((?:[^"\\]|\\.)*)"(?:\^\^<(.*)>|(@.+))?$/s.exec(term);
  if (!literal) return term;
  const [, value, datatype, language = ''] = literal;
  return `${value}${datatype === undefined || datatype === `${XSD}string` ? language : ` (${datatype.replace(XSD, '')})`}`;
}
const integer = (n: number): string => `${n} (integer)`;

const bySize = (tasks: readonly Task[]): Task[] => [...tasks].sort((a, b) => a.size - b.size);
const sizeRow = (task: Task): Row => ({ s: task.id, n: integer(task.size) });
const count = (n: number): Row[] => [{ n: integer(n) }];
function kinds(tasks: readonly Task[]): Array<{ k: string; n: number }> {
  const found = new Map<string, number>();
  for (const { kind } of tasks) found.set(kind, (found.get(kind) ?? 0) + 1);
  return [...found].map(([k, n]) => ({ k, n }));
}

export const EVERY_TITLE: Question = {
  name: 'a single pattern',
  sparql: `SELECT ?s ?o WHERE { ?s ${TITLE} ?o }`,
  want: (tasks) => tasks.map((t) => ({ s: t.id, o: t.title })),
};

export const QUESTIONS: readonly Question[] = [
  EVERY_TITLE,
  {
    name: 'UNION',
    sparql: `SELECT ?s ?o WHERE { { ?s ${TITLE} ?o } UNION { ?s ${KIND} ?o } }`,
    want: (tasks) => tasks.flatMap((t) => [{ s: t.id, o: t.title }, { s: t.id, o: t.kind }]),
  },
  {
    name: 'OPTIONAL',
    sparql: `SELECT ?s ?o WHERE { ?s ${TITLE} ?t OPTIONAL { ?s ${NOTE} ?o } }`,
    want: (tasks) => tasks.map((t): Row => (t.note === undefined ? { s: t.id } : { s: t.id, o: t.note })),
  },
  {
    name: 'FILTER NOT EXISTS',
    sparql: `SELECT ?s WHERE { ?s ${TITLE} ?t FILTER NOT EXISTS { ?s ${NOTE} ?o } }`,
    want: (tasks) => tasks.filter((t) => t.note === undefined).map((t) => ({ s: t.id })),
  },
  {
    name: 'FILTER NOT EXISTS that compares with a variable from outside',
    sparql: `SELECT ?s WHERE { ?s ${SIZE} ?n FILTER NOT EXISTS { ?s ${LIMIT} ?max FILTER(?max < ?n) } }`,
    want: (tasks) => tasks.filter((t) => t.limit === undefined || t.limit >= t.size).map((t) => ({ s: t.id })),
  },
  {
    name: 'FILTER NOT EXISTS in another one that needs a variable from outside both',
    sparql: `SELECT ?s WHERE { ?s ${IN} ?section FILTER NOT EXISTS { ?s ${USES} ?x FILTER NOT EXISTS { ?section ${ALLOWS} ?x } } }`,
    want: (tasks) => tasks.filter((t) => !t.uses.includes('other')).map((t) => ({ s: t.id })),
  },
  {
    name: 'COUNT',
    sparql: `SELECT (COUNT(*) AS ?n) WHERE { ?s ${TITLE} ?o }`,
    want: (tasks) => count(tasks.length),
  },
  {
    name: 'COUNT over a UNION',
    sparql: `SELECT (COUNT(*) AS ?n) WHERE { { ?s ${TITLE} ?o } UNION { ?s ${NOTE} ?o } }`,
    want: (tasks) => count(tasks.length + tasks.filter((t) => t.note !== undefined).length),
  },
  {
    name: 'GROUP BY with COUNT',
    sparql: `SELECT ?k (COUNT(?s) AS ?n) WHERE { ?s ${KIND} ?k } GROUP BY ?k`,
    want: (tasks) => kinds(tasks).map(({ k, n }) => ({ k, n: integer(n) })),
  },
  {
    name: 'GROUP BY with COUNT, the two largest groups',
    sparql: `SELECT ?k (COUNT(?s) AS ?n) WHERE { ?s ${KIND} ?k } GROUP BY ?k ORDER BY DESC(?n) ?k LIMIT 2`,
    want: (tasks) => kinds(tasks).sort((a, b) => b.n - a.n || (a.k < b.k ? -1 : 1)).slice(0, 2).map(({ k, n }) => ({ k, n: integer(n) })),
    ordered: true,
  },
  {
    name: 'DISTINCT',
    sparql: `SELECT DISTINCT ?k WHERE { ?s ${KIND} ?k }`,
    want: (tasks) => kinds(tasks).map(({ k }) => ({ k })),
  },
  {
    name: 'ORDER BY with LIMIT',
    sparql: `SELECT ?s ?n WHERE { ?s ${SIZE} ?n } ORDER BY DESC(?n) LIMIT 2`,
    want: (tasks) => bySize(tasks).reverse().slice(0, 2).map(sizeRow),
    ordered: true,
    eachPart: true,
  },
  {
    name: 'ORDER BY with LIMIT and OFFSET',
    // sparql-scan-allow: R3 -- OFFSET is what is compared between the stores here, over the few tasks of this scene
    sparql: `SELECT ?s ?n WHERE { ?s ${SIZE} ?n } ORDER BY ?n LIMIT 1 OFFSET 1`,
    want: (tasks) => bySize(tasks).slice(1, 2).map(sizeRow),
    ordered: true,
    eachPart: true,
  },
];

export interface Route {
  name: string;
  /** What the request says beside the question. */
  options: Record<string, unknown>;
  parts: ReadonlyArray<'published' | 'shared'>;
}

export const PUBLISHED_VIEW: Route = { name: 'the published view', options: { view: 'verifiable-memory' }, parts: ['published'] };
export const SHARED_VIEW: Route = { name: 'the shared view', options: { view: 'shared-working-memory' }, parts: ['shared'] };
export const ROUTES: readonly Route[] = [
  { name: 'no view', options: {}, parts: ['published'] },
  PUBLISHED_VIEW,
  SHARED_VIEW,
  { name: 'shared memory without a view', options: { graphSuffix: '_shared_memory' }, parts: ['shared'] },
  { name: 'no view, with shared memory', options: { includeSharedMemory: true }, parts: ['published', 'shared'] },
];

/** The right rows of a question on a route, when the graph holds these tasks. */
export function rightRows(question: Question, route: Route, held: { published: readonly Task[]; shared: readonly Task[] }): Row[] {
  return question.eachPart
    ? route.parts.flatMap((part) => question.want(held[part]))
    : question.want(route.parts.flatMap((part) => held[part]));
}

/** What is wrong with these rows, or null when they are the right ones. */
export function difference(got: readonly Row[], want: readonly Row[], ordered = false): string | null {
  const key = (row: Row): string => JSON.stringify(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1)));
  const [mine, right] = [got.map(key), want.map(key)];
  if (!ordered) { mine.sort(); right.sort(); }
  if (mine.join('\n') === right.join('\n')) return null;
  return `${got.length} rows instead of ${want.length}: got ${mine.join(' ') || 'none'}; right ${right.join(' ') || 'none'}`;
}
