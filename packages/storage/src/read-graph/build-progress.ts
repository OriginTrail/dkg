// SPDX-License-Identifier: Apache-2.0

/**
 * How far a read-graph build got, recorded in the state graph of its context
 * graph, so a build that fails, or a process that stops, leaves its copies to
 * the next build instead of an emptied read graph and a full copy again.
 *
 * A build empties the read graph, then copies its member graphs in a fixed
 * order (`./member-listing.ts`): the membership's constant names, then the
 * listed graphs in code-point order. Once the read graph is empty, and then at
 * most every `checkpointMs` while it copies, the build records how far it got:
 * one literal on the read graph,
 * `v2 {generation} {constants copied} {membership fingerprint} {journals}[ {last listed graph copied}]`,
 * fenced by the row's state and generation, and sent only after the copies it
 * counts have returned, so a record never counts more than its generation
 * copied. `{journals}` names, comma-separated or `-` for none, the data
 * directories whose journals held every dirty mark the store had refused in
 * that process as the record was written (`./mark-journal.ts`), and take the
 * later ones. A member graph's name is a safe IRI, with no space,
 * quote or backslash, so the literal needs no escapes. State rows are found by
 * their own predicates, so the record is never taken for one.
 *
 * A member graph copied from one streamed read (`./member-window-copy.ts`)
 * ends its copy with a count, which for a large graph takes a while. Once the
 * read reaches the graph's end, and before it counts, the build records that
 * the graph's count is due, under a tag of its own:
 * `v2-count {generation} {constants copied} {membership fingerprint} {journals} {graphs to count}[ {last listed graph copied}]`.
 * It names every graph whose count is due, with `|` between them: a second one
 * where a large graph joins before the first and its count fails as well. A
 * later build that goes on from it begins the copy of such a graph with the
 * count, and reads the graph again only where the count falls short. An
 * earlier builder finds no record under that tag, and starts its build over.
 *
 * A later build goes on from the record only while the row is still
 * `building` or `rebuilding` at the recorded generation, under the current
 * rule and builder, and the membership gives the recorded fingerprint. Every
 * dirty mark moves the row on, so a write the layer could not maintain, a
 * membership change, a failed check, or a mark the store refused (which the
 * mirror keeps) leaves the record behind. Under the lock hold that read the
 * row, the build starts a rebuild two generations on, which fences out
 * whatever the earlier attempt left in flight, and carries the record there in
 * the same request, so no failure in between leaves it behind. It keeps the
 * read graph and skips the member graphs the record counts: every write since
 * the row existed carried its read-graph operations, so those copies, and any
 * member graph created since, are as current as the members.
 *
 * A start-up marks dirty every row it does not keep ready. For a build an
 * earlier process left with a record at its generation, it then starts the
 * rebuild itself and carries the record to the new generation in the same
 * request, before anything writes ({@link resumeReadGraphBuildsAtStart}). It
 * does so only in a data directory the record names, whose journal holds no
 * mark of the row at that generation. Every mark the recording process could
 * not store reached that journal, so a write the kept copies miss would have
 * left one there. Another data directory took no journal in that process: a
 * mark left there may sit only in the journal of an agent that starts later,
 * or not at all, so its start-up starts the build over.
 */

import { createHash } from 'node:crypto';
import { READ_GRAPH_SEGMENT, assertSafeIri, parseReadGraphIri, readGraphStateGraphIri, sparqlString, type ReadGraphKey } from '@origintrail-official/dkg-core';
import { parseRdfLiteralTerm } from '@origintrail-official/dkg-rdf-utils';
import type { QueryOptions, TripleStore } from '../triple-store.js';
import type { GraphNameTest } from './membership.js';
import {
  MAX_READ_GRAPH_GENERATION,
  nextReadGraphState,
  readGraphStateCompareAndSet,
  readGraphStateFencePattern,
  rebuildReadGraphFrom,
  type ReadGraphState,
  type ReadGraphStateRow,
  type ReadGraphVersions,
} from './state.js';

export const READ_GRAPH_BUILD_PROGRESS_PREDICATE = 'http://dkg.io/ontology/readGraphBuildProgress';

const FORMAT = 'v2';
/** The form of a record with counts due, which names their graphs before the last listed graph copied. */
const COUNT_DUE_FORMAT = 'v2-count';
/** Between the graphs of one record whose counts are due: no graph's name holds it. */
const COUNT_DUE_SEPARATOR = '|';
const FINGERPRINT = /^[0-9a-f]{64}$/;
/** A data directory, as `readGraphDataDirectoryId` gives it. */
const DIRECTORY = /^[0-9a-f]{16}$/;
const STATE_GRAPH_FILTER = 'FILTER(STRSTARTS(STR(?stateGraph), "did:dkg:context-graph:") && '
  + `STRENDS(STR(?stateGraph), ${sparqlString(`/${READ_GRAPH_SEGMENT}/state`)}))`;
/** Rows per start-up request; each takes two operations. */
const ROWS_PER_REQUEST = 128;

/** How far a build got. */
interface CopyPosition {
  /** The generation of the row the copies were made under. */
  readonly generation: number;
  /** The membership they were made under, as {@link readGraphMembershipFingerprint} gives it. */
  readonly membership: string;
  /** How many of the membership's constant names were copied. */
  readonly constants: number;
  /** The last listed member graph copied, in code-point order; none before the first. */
  readonly after?: string;
  /** The member graphs after those copied that a copy read to its end, while the count that ends that copy is due. */
  readonly counting?: readonly string[];
}

/** A live cursor has no authority to name the journals for a new write. */
export interface ReadGraphBuildProgress extends CopyPosition {
  readonly journals?: never;
}

/** Only a decoded record supplies evidence for the prior generation. */
export interface StoredReadGraphBuildProgress extends CopyPosition {
  readonly journals: readonly string[];
}

/** How a build's record and the counts that end its copies from a streamed read (`./member-window-copy.ts`) meet. */
export interface MemberCounts {
  /** Whether the count of `graph` is due: a copy of it that begins now begins with that count. */
  readonly due: (graph: string) => boolean;
  /** Put the count of `graph`, which was read to its end, on record as due, as far as the store takes it. `false` when the read graph's row moved on. */
  readonly record: (graph: string) => Promise<boolean>;
}

/** A start-up's data directories, as `readGraphDataDirectoryId` gives them. */
export interface ReadGraphStartJournals {
  /** The one whose journal the start-up read: only a record that names it may go on. */
  readonly own: string;
  /** The runtime's whose journals hold every mark (`readGraphMarkJournalIds`): a record the start-up carries on names these. */
  readonly all: readonly string[];
}

/** A fingerprint of a membership test: memberships with the same one hold the same graphs. */
export function readGraphMembershipFingerprint(membership: GraphNameTest): string {
  return createHash('sha256').update(JSON.stringify(membership)).digest('hex');
}

/** A row a build may go on from: one left in the middle of a build under the current rule and builder. */
export function mayResumeReadGraphBuild(row: ReadGraphStateRow, versions: ReadGraphVersions): boolean {
  return (row.state === 'building' || row.state === 'rebuilding')
    && row.ruleVersion === versions.ruleVersion && row.builderVersion === versions.builderVersion
    && row.generation <= MAX_READ_GRAPH_GENERATION - 2;
}

/**
 * The progress a build goes on from: `recorded`, read under the lock hold in
 * which the build moved the stored row `stored` on to `started`, when it was
 * made under `stored`, `started` is the rebuild two generations on, and the
 * build's membership gives the recorded fingerprint. It is carried to
 * `started`'s generation.
 */
export function resumableReadGraphBuildProgress(
  recorded: StoredReadGraphBuildProgress | undefined,
  stored: ReadGraphStateRow | undefined,
  started: ReadGraphStateRow,
  membership: GraphNameTest,
  versions: ReadGraphVersions,
): ReadGraphBuildProgress | undefined {
  if (recorded === undefined || stored === undefined || !mayResumeReadGraphBuild(stored, versions)) return undefined;
  if (recorded.generation !== stored.generation || started.state !== 'rebuilding' || started.generation !== stored.generation + 2) return undefined;
  if (recorded.membership !== readGraphMembershipFingerprint(membership)) return undefined;
  const { journals: _previous, ...cursor } = recorded;
  return { ...cursor, generation: started.generation };
}

/**
 * The rebuild started from a stored row ({@link rebuildReadGraphFrom}), with the progress `recorded` under that row
 * where the build goes on from it ({@link resumableReadGraphBuildProgress}), and then the update that carries the
 * record to the rebuild's row: for the request that changes the row, before the change. It is fenced by the row `from`
 * that the request changes. The rebuild's own row would not do: a request the store runs late may find it put there by
 * a later build, whose record it would replace.
 */
export function readGraphRebuildFrom(
  stored: ReadGraphStateRow,
  recorded: StoredReadGraphBuildProgress | undefined,
  membership: GraphNameTest,
  versions: ReadGraphVersions,
  journals: readonly string[],
  from: ReadGraphStateRow = stored,
): { readonly row: ReadGraphStateRow; readonly kept: ReadGraphBuildProgress | undefined; readonly carry: readonly string[] } {
  const row = rebuildReadGraphFrom(stored, versions);
  const kept = resumableReadGraphBuildProgress(recorded, stored, row, membership, versions);
  return { row, kept, carry: kept === undefined ? [] : [readGraphBuildProgressUpdate(stored.readGraph, from.state, kept, journals, from.generation)] };
}

/**
 * Replace a read graph's record with `progress`, only while its row is
 * `state` at `generation`, the one the progress was made under unless given,
 * naming the data directories `journals` (`readGraphMarkJournalIds`). Throws
 * for progress the format cannot carry.
 */
export function readGraphBuildProgressUpdate(
  readGraph: string,
  state: ReadGraphState,
  progress: ReadGraphBuildProgress,
  journals: readonly string[],
  generation = progress.generation,
): string {
  const stateGraph = stateGraphOf(readGraph);
  const record = `"${encodeProgress(progress, journals)}"`;
  const triple = (object: string) => `GRAPH <${stateGraph}> { <${readGraph}> <${READ_GRAPH_BUILD_PROGRESS_PREDICATE}> ${object} }`;
  return `DELETE { ${triple('?readGraphProgress')} }\nINSERT { ${triple(record)} }\nWHERE {\n`
    + `${readGraphStateFencePattern(readGraph, state, generation)}\n`
    + `  OPTIONAL { ${triple('?readGraphProgress')} FILTER(!sameTerm(?readGraphProgress, ${record})) }\n}`;
}

/** Remove a read graph's record, whatever it holds. */
export function readGraphBuildProgressDelete(readGraph: string): string {
  return `DELETE WHERE { GRAPH <${stateGraphOf(readGraph)}> { <${readGraph}> <${READ_GRAPH_BUILD_PROGRESS_PREDICATE}> ?readGraphProgress } }`;
}

/** The record of one read graph. Read with {@link parseReadGraphBuildProgress}. */
export function readGraphBuildProgressQuery(readGraph: string): string {
  return `SELECT ?readGraph ?progress WHERE {\n  VALUES ?readGraph { <${readGraph}> }\n`
    + `  GRAPH <${stateGraphOf(readGraph)}> { ?readGraph <${READ_GRAPH_BUILD_PROGRESS_PREDICATE}> ?progress }\n}`;
}

/** Every read graph's record, in any context graph's state graph. Read with {@link parseReadGraphBuildProgress}. */
export function readGraphBuildProgressRecordsQuery(): string {
  return `SELECT ?stateGraph ?readGraph ?progress WHERE {\n`
    + `  GRAPH ?stateGraph { ?readGraph <${READ_GRAPH_BUILD_PROGRESS_PREDICATE}> ?progress }\n  ${STATE_GRAPH_FILTER}\n}`;
}

/**
 * The records of a {@link readGraphBuildProgressQuery} or
 * {@link readGraphBuildProgressRecordsQuery} answer, by read graph. A read
 * graph with more than one record, one outside its own state graph, or one
 * that does not parse, gets `undefined`: it has no record to go on from.
 */
export function parseReadGraphBuildProgress(
  bindings: readonly Readonly<Record<string, string | undefined>>[],
): Map<string, StoredReadGraphBuildProgress | undefined> {
  const found = new Map<string, Array<StoredReadGraphBuildProgress | undefined>>();
  for (const { stateGraph, readGraph, progress } of bindings) {
    if (readGraph === undefined || progress === undefined || parseReadGraphIri(readGraph) === undefined) continue;
    const placed = stateGraph === undefined || stateGraph === stateGraphOf(readGraph);
    found.set(readGraph, [...(found.get(readGraph) ?? []), placed ? decodeProgress(progress) : undefined]);
  }
  return new Map([...found].map(([readGraph, records]) => [readGraph, records.length === 1 ? records[0] : undefined]));
}

/** The stored record of one read graph, read below the layer. */
export async function readStoredReadGraphBuildProgress(
  store: TripleStore,
  readGraph: string,
  options: QueryOptions = {},
): Promise<StoredReadGraphBuildProgress | undefined> {
  const result = await store.query(readGraphBuildProgressQuery(readGraph), options);
  if (result.type !== 'bindings') throw new Error('A read-graph progress read expected bindings');
  return parseReadGraphBuildProgress(result.bindings).get(readGraph);
}

/**
 * The part of a start-up that lets builds an earlier process left go on. It
 * runs after the start-up marks, which gave every candidate the next
 * generation and the state `dirty`, and before anything writes. For each
 * candidate, as found before the marks, whose record was made under that row
 * and whose membership under the registry read at start (`membershipOf`)
 * gives the record's fingerprint, one request carries the record over and
 * starts the rebuild at the generation after the mark, both only while the row
 * is as the mark left it. Only a record that names the start-up's own data
 * directory goes on, and it then names all of the runtime's. The
 * caller passes only rows it may let go on: maintained, with no unstored mark
 * journaled at their generation in that directory. Returns how many rebuilds
 * it sent; the rows read back show which landed.
 */
export async function resumeReadGraphBuildsAtStart(
  store: TripleStore,
  candidates: readonly ReadGraphStateRow[],
  versions: ReadGraphVersions,
  membershipOf: (key: ReadGraphKey) => Promise<GraphNameTest>,
  options: QueryOptions,
  journals: ReadGraphStartJournals,
): Promise<number> {
  const rows = candidates.filter((row) => mayResumeReadGraphBuild(row, versions));
  if (rows.length === 0 || !store.update) return 0;
  const result = await store.query(readGraphBuildProgressRecordsQuery(), options);
  if (result.type !== 'bindings') throw new Error('Read-graph start-up expected progress bindings');
  const records = parseReadGraphBuildProgress(result.bindings);
  const operations: string[] = [];
  for (const row of rows) {
    const recorded = records.get(row.readGraph);
    if (recorded?.generation !== row.generation || !recorded.journals.includes(journals.own)) continue;
    const marked = nextReadGraphState(row, { kind: 'mark-dirty' });
    const rebuild = readGraphRebuildFrom(row, recorded, await membershipOf(parseReadGraphIri(row.readGraph)!), versions, journals.all, marked);
    if (rebuild.kept === undefined) continue;
    operations.push(...rebuild.carry, readGraphStateCompareAndSet(marked, rebuild.row));
  }
  for (let at = 0; at < operations.length; at += 2 * ROWS_PER_REQUEST) {
    await store.update(operations.slice(at, at + 2 * ROWS_PER_REQUEST).join(';\n'), options);
  }
  return operations.length / 2;
}

function encodeProgress(progress: ReadGraphBuildProgress, journals: readonly string[]): string {
  const { generation, constants, membership, after, counting = [] } = progress;
  if (!Number.isSafeInteger(generation) || generation < 1) throw new Error(`Invalid read-graph progress generation: ${generation}`);
  if (!Number.isSafeInteger(constants) || constants < 0) throw new Error(`Invalid read-graph progress count: ${constants}`);
  if (!FINGERPRINT.test(membership)) throw new Error('Invalid read-graph membership fingerprint');
  if (![...counting, ...(after === undefined ? [] : [after])].every(isPlainName)) throw new Error('A read-graph progress record cannot carry this member graph name');
  if (!journals.every((journal) => DIRECTORY.test(journal))) throw new Error('Invalid read-graph data directory digest');
  const named = [...new Set(journals)].sort().join(',') || '-';
  return [counting.length === 0 ? FORMAT : COUNT_DUE_FORMAT, String(generation), String(constants), membership, named,
    ...(counting.length === 0 ? [] : [counting.join(COUNT_DUE_SEPARATOR)]), ...(after === undefined ? [] : [after])].join(' ');
}

function decodeProgress(term: string): StoredReadGraphBuildProgress | undefined {
  let text = term;
  if (term.startsWith('"')) {
    const literal = parseRdfLiteralTerm(term, { combineSurrogatePairs: true });
    if (!literal || literal.kind === 'language') return undefined;
    text = literal.value;
  }
  const [format, generation, constants, membership, named, ...graphs] = text.split(' ');
  const counts = format === COUNT_DUE_FORMAT;
  // The graphs to count, under their tag only, then the last listed graph copied, where there is one.
  const [due, after, ...rest] = counts ? graphs : [undefined, ...graphs];
  if ((format !== FORMAT && !counts) || (counts && due === undefined) || rest.length > 0) return undefined;
  const counting = due?.split(COUNT_DUE_SEPARATOR);
  if (generation === undefined || constants === undefined || membership === undefined || named === undefined) return undefined;
  if (![...(counting ?? []), ...(after === undefined ? [] : [after])].every(isPlainName)) return undefined;
  if (!/^[1-9][0-9]*$/.test(generation) || !/^(?:0|[1-9][0-9]*)$/.test(constants) || !FINGERPRINT.test(membership)) return undefined;
  const journals = named === '-' ? [] : named.split(',');
  if (!journals.every((journal) => DIRECTORY.test(journal))) return undefined;
  const progress = {
    generation: Number(generation), constants: Number(constants), membership, journals,
    ...(after === undefined ? {} : { after }), ...(counting === undefined ? {} : { counting }),
  };
  return Number.isSafeInteger(progress.generation) && Number.isSafeInteger(progress.constants) ? progress : undefined;
}

/** A safe IRI with nothing a plain literal would need to escape. */
function isPlainName(graph: string): boolean {
  if (/[\s"\\]/.test(graph)) return false;
  try {
    assertSafeIri(graph);
    return true;
  } catch {
    return false;
  }
}

function stateGraphOf(readGraph: string): string {
  const key = parseReadGraphIri(readGraph);
  if (!key) throw new Error(`Not a read-graph IRI: ${readGraph}`);
  assertSafeIri(readGraph);
  return assertSafeIri(readGraphStateGraphIri(key.scope.contextGraphId));
}
