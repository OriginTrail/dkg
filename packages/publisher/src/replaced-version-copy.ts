import {
  assertSafeIri, createOperationContext, GRAPH_KA_CONTENT_SCOPE_VERSION, isSafeIri, isTrustLevelQuad, Logger, sparqlString,
} from '@origintrail-official/dkg-core';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { computeFlatKCRootV10 } from './merkle.js';
import { toHex, withMaterializationLock } from './metadata.js';
import { stripRdfLiteral } from './sparql-binding-literal.js';

const DKG = 'http://dkg.io/ontology/';
const SKOLEM_INFIX = '/.well-known/genid/';
const IRIS_PER_QUERY = 500;
const log = new Logger('ReplacedVersionCopy');

/**
 * Up to 10.2.5 a publish also copied the statements of a graph-scoped KA into `<cg>/context/<on-chain id>`,
 * which the verifiable-memory view reads too. Call this under the KA's materialization lock, right before an
 * update replaces the KA's own graph: it removes the copy, of the version being replaced or of an earlier one.
 *
 * Statements are removed only when together they give the Merkle root stored with the copy. The KA's own graph is
 * not touched, so a crash at any point leaves the KA complete, and statements that a root-scoped KA is proven
 * from stay. Best effort: a failure is logged and never fails the update.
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
 * One page of the KAs of a context graph that were updated and still have a copy, in the order of their UALs.
 * Both graphs are named, so other context graphs are not read. A KA in its first version is left out: its copy
 * says the same as the KA.
 */
export async function listOldVersionCopies(store: TripleStore, page: {
  metaGraph: string; scopedMeta: string; after?: string; limit: number;
}): Promise<OldVersionCopy[]> {
  const { metaGraph, scopedMeta } = page;
  const result = await store.query(`SELECT ?ual ?assertionGraph WHERE {
    GRAPH <${assertSafeIri(scopedMeta)}> { ?ual <${DKG}merkleRoot> ?root }
    GRAPH <${assertSafeIri(metaGraph)}> {
      ?ual <${DKG}contentScopeVersion> ?scope ; <${DKG}assertionVersion> ?version ; <${DKG}assertionGraph> ?assertionGraph
    }
    FILTER(STR(?scope) = "${GRAPH_KA_CONTENT_SCOPE_VERSION}" && STR(?version) != "1")
    ${page.after === undefined ? '' : `FILTER(STR(?ual) > ${sparqlString(page.after)})`}
  } ORDER BY STR(?ual) LIMIT ${page.limit}`, { source: 'publisher.oldVersionCopies.page' });
  if (result.type !== 'bindings') throw new Error('unexpected answer to the query for old copies');
  return result.bindings.map((row) => ({ ual: row['ual'], assertionGraph: row['assertionGraph'], metaGraph, scopedMeta }));
}

/**
 * What became of a copy. `kept`: all or a part of it stays, because it can't be confirmed or an older KA needs it.
 * `statementsRead` tells a caller that works in steps how much this one took.
 */
export interface OldVersionCopyResult { outcome: 'none' | 'removed' | 'kept'; statementsRead: number }

/** Remove one copy that `listOldVersionCopies` returned, under the KA's lock and by the same rules as an update does. */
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
  const found = await store.query(`SELECT ?scopedMeta ?root ?privateRoot WHERE {
    GRAPH <${metaGraph}> {
      <${ual}> <${DKG}contentScopeVersion> ?scope .
      OPTIONAL { <${ual}> <${DKG}privateMerkleRoot> ?privateRoot }
    }
    GRAPH ${onlyIn ? `<${assertSafeIri(onlyIn)}>` : '?scopedMeta'} { <${ual}> <${DKG}merkleRoot> ?root }
    FILTER(STR(?scope) = "${GRAPH_KA_CONTENT_SCOPE_VERSION}"${onlyIn ? '' : ` && STRSTARTS(STR(?scopedMeta), "${scopedPrefix}")`})
  }`);
  for (const row of found.type === 'bindings' ? found.bindings : []) {
    const scopedMeta = onlyIn ?? row['scopedMeta'];
    if (!/^\d+\/_meta$/.test(scopedMeta.slice(scopedPrefix.length))) continue;
    const own = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${assertSafeIri(ka.assertionGraph)}> { ?s ?p ?o } }`);
    let statements = own.type === 'quads' ? own.quads.filter((quad) => !isTrustLevelQuad(quad)) : [];
    result.statementsRead += statements.length;
    const privateRoot = row['privateRoot'] ? [Buffer.from(stripRdfLiteral(row['privateRoot']), 'hex')] : [];
    const isCopied = () => toHex(computeFlatKCRootV10(statements, privateRoot)) === stripRdfLiteral(row['root']);
    const scopedData = scopedMeta.slice(0, -'/_meta'.length);
    if (!isCopied()) {
      // The copy is of an earlier version: what it says about the subjects the KA has now may be all of it.
      statements = await statementsAbout(store, scopedData, statements.map((quad) => quad.subject));
      result.statementsRead += statements.length;
      if (!isCopied()) { result.outcome = 'kept'; continue; }
    }
    const removable = await withoutRootScopedStatements(store, statements, [scopedMeta, metaGraph]);
    // Kept statements stay attributable through the KA's rows.
    const keepsRows = removable.length < statements.length;
    const rows = keepsRows ? undefined : await store.query(`CONSTRUCT { <${ual}> ?p ?o } WHERE { GRAPH <${scopedMeta}> { <${ual}> ?p ?o } }`);
    // In one request: rows without their statements, or a part of the statements, could not be confirmed any more.
    await store.delete([
      ...removable.map((quad) => ({ ...quad, graph: scopedData })),
      ...(rows?.type === 'quads' ? rows.quads : []).map((quad) => ({ ...quad, graph: scopedMeta })),
    ]);
    if (keepsRows) result.outcome = 'kept';
    else if (result.outcome === 'none') result.outcome = 'removed';
  }
  return result;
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
