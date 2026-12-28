import {
  assertSafeIri, createOperationContext, GRAPH_KA_CONTENT_SCOPE_VERSION, isSafeIri, isTrustLevelQuad, Logger,
} from '@origintrail-official/dkg-core';
import { asChangelogReader, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { computeFlatKCRootV10 } from './merkle.js';
import { toHex, withMaterializationLock } from './metadata.js';
import { stripRdfLiteral } from './sparql-binding-literal.js';

const DKG = 'http://dkg.io/ontology/';
const SKOLEM_INFIX = '/.well-known/genid/';
const IRIS_PER_QUERY = 500;
/** Most other copies that are checked before one copy goes, and the most rows of one lookup that names them. */
const OTHER_COPIES_CHECKED = 20;
const OTHER_COPY_ROWS = 5_000;
const log = new Logger('ReplacedVersionCopy');

/**
 * Up to 10.2.5 a publish also copied the statements of a graph-scoped KA into `<cg>/context/<on-chain id>`,
 * which the verifiable-memory view reads too. Call this under the KA's materialization lock, right before an
 * update replaces the KA's own graph: it removes the copy, of the version being replaced or of an earlier one.
 *
 * Statements are removed only when together they give the Merkle root stored with the copy, and only while the KA's
 * own graph gives the KA's current one: the update that follows can still fail. The own graph is not touched, and
 * statements that a root-scoped KA is proven from, or that another KA's copy holds too, stay. Best effort: a failure is logged and never fails the update;
 * `listOldVersionCopies` finds the copy again then.
 */
export async function removeCopyOfReplacedVersion(store: TripleStore, update: {
  ual: string; assertionVersion: string | number | bigint; assertionGraph: string; metaGraph: string;
}): Promise<void> {
  try {
    if (BigInt(update.assertionVersion) > 1n) await removeCopies(store, update);
  } catch (err) {
    log.warn(createOperationContext('system'), `Could not remove the old copy of ${update.ual}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A graph-scoped KA that was updated while a copy of one of its earlier versions stayed in `scopedMeta`'s graph. */
export interface OldVersionCopy { ual: string; assertionGraph: string; metaGraph: string; scopedMeta: string }

/**
 * Up to `limit` KAs of a context graph that were updated and still have a copy, in no particular order: sorting them
 * would cost a store the whole list each time. Both graphs are named, so other context graphs are not read. A KA in
 * its first version is left out: its copy says the same as the KA.
 */
export async function listOldVersionCopies(store: TripleStore, page: {
  metaGraph: string; scopedMeta: string; limit: number;
}): Promise<OldVersionCopy[]> {
  const { metaGraph, scopedMeta } = page;
  const result = await store.query(`SELECT DISTINCT ?ual ?assertionGraph WHERE {
    GRAPH <${assertSafeIri(scopedMeta)}> { ?ual <${DKG}merkleRoot> ?root }
    GRAPH <${assertSafeIri(metaGraph)}> {
      ?ual <${DKG}contentScopeVersion> ?scope ; <${DKG}assertionVersion> ?version ; <${DKG}assertionGraph> ?assertionGraph
    }
    FILTER(STR(?scope) = "${GRAPH_KA_CONTENT_SCOPE_VERSION}" && STR(?version) != "1")
  } LIMIT ${page.limit}`, { source: 'publisher.oldVersionCopies.page' });
  if (result.type !== 'bindings') throw new Error('unexpected answer to the query for old copies');
  return result.bindings.map((row) => ({ ual: row['ual'], assertionGraph: row['assertionGraph'], metaGraph, scopedMeta }));
}

/**
 * What became of a copy. `kept`: all or a part of it stays, because it can't be confirmed or is still needed.
 * `incomplete`: it stays, because the KA's own graph doesn't give the KA's Merkle root.
 * `statementsRead` tells a caller that works in steps how much this one took.
 */
export interface OldVersionCopyResult { outcome: 'none' | 'removed' | 'kept' | 'incomplete'; statementsRead: number }

/**
 * Remove one copy that `listOldVersionCopies` returned, under the KA's lock and by the same rules as an update does.
 */
export async function removeOldVersionCopy(store: TripleStore, copy: OldVersionCopy): Promise<OldVersionCopyResult> {
  return withMaterializationLock(copy.metaGraph, copy.ual, () => removeCopies(store, copy, copy.scopedMeta));
}

async function removeCopies(
  store: TripleStore, ka: { ual: string; assertionGraph: string; metaGraph: string }, onlyIn?: string,
): Promise<OldVersionCopyResult> {
  const result: OldVersionCopyResult = { outcome: 'none', statementsRead: 0 };
  const ual = assertSafeIri(ka.ual);
  const metaGraph = assertSafeIri(ka.metaGraph);
  const scopedPrefix = `${metaGraph.slice(0, -'/_meta'.length)}/context/`;
  const found = await store.query(`SELECT ?scopedMeta ?root ?currentRoot ?privateRoot WHERE {
    GRAPH <${metaGraph}> {
      <${ual}> <${DKG}contentScopeVersion> ?scope .
      OPTIONAL { <${ual}> <${DKG}merkleRoot> ?currentRoot }
      OPTIONAL { <${ual}> <${DKG}privateMerkleRoot> ?privateRoot }
    }
    GRAPH ${onlyIn ? `<${assertSafeIri(onlyIn)}>` : '?scopedMeta'} { <${ual}> <${DKG}merkleRoot> ?root }
    FILTER(STR(?scope) = "${GRAPH_KA_CONTENT_SCOPE_VERSION}"${onlyIn ? '' : ` && STRSTARTS(STR(?scopedMeta), "${scopedPrefix}")`})
  }`);
  const rows = (found.type === 'bindings' ? found.bindings : []).map((row): Record<string, string> => ({ ...row, scopedMeta: onlyIn ?? row['scopedMeta'] }))
    .filter((row) => /^\d+\/_meta$/.test(row['scopedMeta'].slice(scopedPrefix.length)));
  if (rows.length === 0) return result;
  const current = await ownStatements(store, ka.assertionGraph, result);
  // A later version can have the content of an earlier one, and then the copy may be the only complete place.
  if (!rows.every((row) => givesRoot(current, row, row['currentRoot']))) return { ...result, outcome: 'incomplete' };
  for (const row of rows) {
    // One at a time per graph: two KAs that hold the same statement must not both leave it to the other.
    const outcome = await withMaterializationLock(row['scopedMeta'], 'old copies', () => removeCopy(store, { ual, metaGraph }, row, current, result));
    if (outcome === 'kept' || result.outcome === 'none') result.outcome = outcome;
  }
  return result;
}

async function removeCopy(
  store: TripleStore, ka: { ual: string; metaGraph: string }, row: Record<string, string>, current: Quad[], result: OldVersionCopyResult,
): Promise<'removed' | 'kept'> {
  const { ual, metaGraph } = ka;
  const scopedMeta = row['scopedMeta'];
  const scopedData = scopedMeta.slice(0, -'/_meta'.length);
  const statements = await confirmedCopy(store, scopedData, row, current, result);
  if (!statements) return 'kept';
  const removable = await withoutRootScopedStatements(store, statements, [scopedMeta, metaGraph]);
  // Kept statements stay attributable through the KA's rows.
  const keepsRows = removable.length < statements.length;
  const copyRows = keepsRows ? undefined : await store.query(`CONSTRUCT { <${ual}> ?p ?o } WHERE { GRAPH <${scopedMeta}> { <${ual}> ?p ?o } }`);
  if (!keepsRows && asChangelogReader(store) && await isLastIn(store, scopedMeta, ual, scopedData, removable.length)) return 'kept';
  const alsoHeld = await heldByOtherCopies(store, { ...ka, scopedMeta, scopedData }, removable, result);
  // In one request: rows without their statements, or a part of the statements, could not be confirmed any more.
  await store.delete([
    ...removable.filter((quad) => !alsoHeld.has(statementKey(quad))).map((quad) => ({ ...quad, graph: scopedData })),
    ...(copyRows?.type === 'quads' ? copyRows.quads : []).map((quad) => ({ ...quad, graph: scopedMeta })),
  ]);
  return keepsRows ? 'kept' : 'removed';
}

/** The statements of a copy, or nothing when those about the KA's present subjects don't give the copy's Merkle root. */
async function confirmedCopy(
  store: TripleStore, scopedData: string, row: Record<string, string>, current: Quad[], result: OldVersionCopyResult,
): Promise<Quad[] | undefined> {
  if (givesRoot(current, row, row['root'])) return current;
  // The copy is of an earlier version: what it says about the subjects the KA has now may be all of it.
  const statements = await statementsAbout(store, scopedData, current.map((quad) => quad.subject));
  result.statementsRead += statements.length;
  return givesRoot(statements, row, row['root']) ? statements : undefined;
}

/**
 * Which statements of a confirmed copy belong to another KA's copy as well. The graph has them once, and without them
 * the other copy could not be confirmed any more. They go with the last copy that holds them, so every write leaves the
 * other copies whole. A KA in its first version has the same statements in its own graph. For an updated one its copy
 * is confirmed; one that can't be confirmed holds nothing back. What is still undecided after a number of them stays.
 * Not covered: a KA whose own graph is missing or lacks the statement. Its copy can still lose that statement here.
 */
async function heldByOtherCopies(
  store: TripleStore, copy: { ual: string; metaGraph: string; scopedMeta: string; scopedData: string }, statements: Quad[],
  result: OldVersionCopyResult,
): Promise<Set<string>> {
  const { ual, metaGraph, scopedMeta, scopedData } = copy;
  const held = new Set<string>();
  const others = new Map<string, { row: Record<string, string>; subjects: Set<string> }>();
  const otherKa = `GRAPH <${metaGraph}> { ?ual <${DKG}assertionGraph> ?g ; <${DKG}assertionVersion> ?version }
      GRAPH <${scopedMeta}> { ?ual <${DKG}merkleRoot> ?root }`;
  for (const values of iriBatches(statements.map((quad) => quad.subject))) {
    // Joined and not asked for with EXISTS: the embedded store would go through all copies for each statement then.
    // sparql-scan-allow: R2 -- ?s is VALUES-bound to at most 500 subjects, so the store looks up only these
    const same = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { SELECT DISTINCT ?s ?p ?o WHERE {
      VALUES ?s { ${values} } GRAPH <${scopedData}> { ?s ?p ?o } GRAPH ?g { ?s ?p ?o } ${otherKa}
      FILTER(?ual != <${ual}> && STR(?version) = "1")
    } }`);
    if (same.type === 'quads') for (const quad of same.quads) held.add(statementKey(quad));
    const updatedKa = `VALUES ?s { ${values} } GRAPH ?g { ?s ?p ?o } ${otherKa} FILTER(?ual != <${ual}> && STR(?version) != "1")`;
    const updated = await store.query(`SELECT DISTINCT ?s ?ual ?g ?root ?privateRoot WHERE { ${updatedKa}
      OPTIONAL { GRAPH <${metaGraph}> { ?ual <${DKG}privateMerkleRoot> ?privateRoot } }
    } LIMIT ${OTHER_COPY_ROWS}`);
    if (updated.type !== 'bindings') throw new Error('unexpected answer to the query for other copies');
    if (updated.bindings.length === OTHER_COPY_ROWS) {
      // Too many to go through: what this copy says about a subject that one of them has stays for them, the rest goes.
      const shared = await store.query(`SELECT DISTINCT ?s WHERE { ${updatedKa} }`);
      if (shared.type !== 'bindings') throw new Error('unexpected answer to the query for shared subjects');
      const subjects = new Set(shared.bindings.map((row) => row['s']));
      for (const quad of statements) if (subjects.has(quad.subject)) held.add(statementKey(quad));
      continue;
    }
    for (const row of updated.bindings) {
      // One entry per copy: a KA can have rows of more than one there.
      const key = `${row['ual']} ${row['root']} ${row['privateRoot'] ?? ''}`;
      const other = others.get(key) ?? { row, subjects: new Set() };
      others.set(key, { ...other, subjects: other.subjects.add(row['s']) });
    }
  }
  let checked = 0;
  for (const { row, subjects } of others.values()) {
    const undecided = statements.filter((quad) => subjects.has(quad.subject) && !held.has(statementKey(quad)));
    if (undecided.length === 0) continue;
    const theirs = checked++ < OTHER_COPIES_CHECKED
      ? await confirmedCopy(store, scopedData, row, await ownStatements(store, row['g'], result), result) : undecided;
    for (const quad of theirs ?? []) held.add(statementKey(quad));
  }
  return held;
}

async function ownStatements(store: TripleStore, assertionGraph: string, result: OldVersionCopyResult): Promise<Quad[]> {
  const own = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${assertSafeIri(assertionGraph)}> { ?s ?p ?o } }`);
  const statements = own.type === 'quads' ? own.quads.filter((quad) => !isTrustLevelQuad(quad)) : [];
  result.statementsRead += statements.length;
  return statements;
}

const statementKey = ({ subject, predicate, object }: Quad) => `${subject} ${predicate} ${object}`;
const givesRoot = (statements: Quad[], row: Record<string, string>, root: string | undefined) => root !== undefined
  && toHex(computeFlatKCRootV10(statements, row['privateRoot'] ? [hexBytes(row['privateRoot'])] : [])) === hex(root);
const hex = (literal: string) => stripRdfLiteral(literal).replace(/^0x/i, '').toLowerCase();
const hexBytes = (literal: string) => Buffer.from(hex(literal), 'hex');

/**
 * True when removing the copy would leave one of its graphs empty. With `store.changelog` on, peers are told that such
 * a graph was dropped. A peer that follows this node then drops its own, with what only it holds there.
 */
async function isLastIn(store: TripleStore, scopedMeta: string, ual: string, scopedData: string, statements: number): Promise<boolean> {
  const others = await store.query(`ASK { GRAPH <${scopedMeta}> { ?other ?p ?o FILTER(?other != <${ual}>) } }`);
  return !(others.type === 'boolean' && others.value) || await store.countQuads(scopedData) <= statements;
}

async function statementsAbout(store: TripleStore, graph: string, subjects: string[]): Promise<Quad[]> {
  const found: Quad[] = [];
  for (const values of iriBatches(subjects)) {
    const result = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { VALUES ?s { ${values} } GRAPH <${graph}> { ?s ?p ?o } }`);
    if (result.type === 'quads') found.push(...result.quads);
  }
  return found;
}

function iriBatches(values: string[]): string[] {
  const iris = [...new Set(values)].filter(isSafeIri).map((iri) => `<${iri}>`);
  return Array.from({ length: Math.ceil(iris.length / IRIS_PER_QUERY) }, (_, index) =>
    iris.slice(index * IRIS_PER_QUERY, (index + 1) * IRIS_PER_QUERY).join(' '));
}

/** Drop the statements whose subject is a root entity of a root-scoped KA, or a skolem node under one. */
async function withoutRootScopedStatements(store: TripleStore, statements: Quad[], metaGraphs: string[]): Promise<Quad[]> {
  const possibleRoots = (subject: string): string[] => {
    const parts = subject.split(SKOLEM_INFIX);
    return parts.map((_, index) => parts.slice(0, index + 1).join(SKOLEM_INFIX));
  };
  const roots = new Set<string>();
  for (const values of iriBatches(statements.flatMap((quad) => possibleRoots(quad.subject)))) {
    for (const metaGraph of metaGraphs) {
      const result = await store.query(`SELECT DISTINCT ?root WHERE { VALUES ?root { ${values} } GRAPH <${metaGraph}> { ?ka <${DKG}rootEntity> ?root } }`);
      if (result.type !== 'bindings') throw new Error('unexpected answer to the root entity query');
      for (const row of result.bindings) roots.add(row['root']);
    }
  }
  return statements.filter(({ subject }) => isSafeIri(subject) && !possibleRoots(subject).some((root) => roots.has(root)));
}
