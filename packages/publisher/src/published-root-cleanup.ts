// SPDX-License-Identifier: Apache-2.0
import {
  DKG_ENTITY, DKG_ROOT_ENTITY_LEGACY, ENTITY_PRED_ALT, WORKSPACE_OWNER_PREDICATE,
  isSafeIri, sparqlIri, sparqlString,
} from '@origintrail-official/dkg-core';
import { deleteByPatternWithoutCount, tryUpdateWithTouchedGraphs, type TripleStore } from '@origintrail-official/dkg-storage';

const GENID = '/.well-known/genid/';
const MAX_ROOTS = 64;
const MAX_ROOT_BYTES = 16 * 1024;

/** Check the full plan before the first operation, even on a fallback backend. */
export function validateCleanupTargets(roots: readonly string[], graphs: readonly string[]): void {
  for (const values of [roots, graphs]) {
    for (const iri of values) {
      if (!isSafeIri(iri)) throw new Error('Invalid graph or root IRI in published SWM cleanup');
    }
  }
}

function* batches(roots: readonly string[]) {
  let part: string[] = [];
  let bytes = 0;
  for (const root of new Set(roots)) {
    const size = Buffer.byteLength(root, 'utf8') + 3;
    if (part.length && (part.length === MAX_ROOTS || bytes + size > MAX_ROOT_BYTES)) {
      yield part;
      part = [];
      bytes = 0;
    }
    part.push(root);
    bytes += size;
  }
  if (part.length) yield part;
}

// Match exact subjects through VALUES. Join skolem descendants by their one
// prefix before the genid separator, without a graph scan for every root.
function dataUpdate(graph: string, roots: string[]): string | undefined {
  // A nested genid prefix cannot be classified by the first separator.
  if (roots.some(root => root.includes(GENID))) return undefined;
  const target = sparqlIri(graph);
  return `DELETE { GRAPH ${target} { ?s ?p ?o } } WHERE {
    { VALUES ?s { ${roots.map(sparqlIri).join(' ')} } GRAPH ${target} { ?s ?p ?o } }
    UNION
    {
      { GRAPH ${target} { ?s ?p ?o }
        FILTER(isIRI(?s) && CONTAINS(STR(?s), "${GENID}"))
        BIND(STRBEFORE(STR(?s), "${GENID}") AS ?prefix)
      }
      VALUES ?prefix { ${roots.map(sparqlString).join(' ')} }
    }
  }`;
}

// Remove just the selected owner rows and membership links. An operation
// loses its remaining metadata only with its last member. Distinct operation
// subjects prevent multiplying each membership by every row of the operation.
function metadataUpdate(graph: string, roots: string[]): string {
  const target = sparqlIri(graph);
  const members = roots.map(sparqlIri);
  const selected = members.join(' ');
  const links = `${sparqlIri(DKG_ENTITY)} ${sparqlIri(DKG_ROOT_ENTITY_LEGACY)}`;
  return `DELETE { GRAPH ${target} { ?s ?p ?o } } WHERE {
    { VALUES ?s { ${selected} } VALUES ?p { ${sparqlIri(WORKSPACE_OWNER_PREDICATE)} }
      GRAPH ${target} { ?s ?p ?o } }
    UNION
    { VALUES ?o { ${selected} } VALUES ?p { ${links} }
      GRAPH ${target} { ?s ?p ?o } }
    UNION
    {
      { SELECT DISTINCT ?s WHERE {
          VALUES ?member { ${selected} } VALUES ?link { ${links} }
          GRAPH ${target} { ?s ?link ?member }
      } }
      MINUS {
        VALUES ?otherLink { ${links} }
        GRAPH ${target} { ?s ?otherLink ?remaining }
        FILTER(!isIRI(?remaining) || ?remaining NOT IN (${members.join(', ')}))
      }
      GRAPH ${target} { ?s ?p ?o }
    }
  }`;
}

interface CleanupOperation {
  source: string;
  build: (graph: string, roots: string[]) => string | undefined;
  fallback: (root: string) => Promise<void>;
}

async function runBatches(
  store: TripleStore,
  graph: string,
  roots: readonly string[],
  operation: CleanupOperation,
  onRemoved?: (root: string) => void,
): Promise<void> {
  let supportsUpdate = true;
  for (const part of batches(roots)) {
    // An oversized root is always in a batch of its own.
    const fits = part.length > 1 || Buffer.byteLength(part[0], 'utf8') + 3 <= MAX_ROOT_BYTES;
    const update = supportsUpdate && fits ? operation.build(graph, part) : undefined;
    if (update) {
      supportsUpdate = await tryUpdateWithTouchedGraphs(store, update, [graph], {
        source: operation.source, writtenGraphs: [graph],
      });
      if (supportsUpdate) {
        if (onRemoved) for (const root of part) onRemoved(root);
        continue;
      }
    }
    for (const root of part) {
      await operation.fallback(root);
      onRemoved?.(root);
    }
  }
}

export async function deletePublishedRootData(
  store: TripleStore, graphs: readonly string[], roots: readonly string[],
  source = 'publisher.clearPublishedSwmRoots.data',
): Promise<void> {
  for (const graph of graphs) {
    await runBatches(store, graph, roots, {
      source,
      build: dataUpdate,
      async fallback(subject) {
        // The root last: a caller that looks for the root finds a delete that was cut short again.
        await store.deleteBySubjectPrefix(graph, subject + GENID);
        await deleteByPatternWithoutCount(store, { graph, subject });
      },
    });
  }
}

/** Unlink one root without deleting metadata still shared by another root. */
export async function deleteMetaForRoot(store: TripleStore, graph: string, root: string): Promise<void> {
  const target = sparqlIri(graph);
  const result = await store.query(
    `SELECT DISTINCT ?op WHERE { GRAPH ${target} { ?op ${ENTITY_PRED_ALT} ${sparqlIri(root)} } }`,
  );
  if (result.type !== 'bindings') return;
  for (const { op } of result.bindings) {
    if (!op) continue;
    const operation = sparqlIri(op);
    await store.delete([
      { subject: op, predicate: DKG_ROOT_ENTITY_LEGACY, object: root, graph },
      { subject: op, predicate: DKG_ENTITY, object: root, graph },
    ]);
    const remaining = await store.query(
      `SELECT ?r WHERE { GRAPH ${target} { ${operation} ${ENTITY_PRED_ALT} ?r } } LIMIT 1`,
    );
    if (remaining.type === 'bindings' && remaining.bindings.length === 0) {
      await deleteByPatternWithoutCount(store, { graph, subject: op });
    }
  }
}

export async function deletePublishedRootMetadata(
  store: TripleStore, graph: string, roots: readonly string[], onRemoved: (root: string) => void,
): Promise<void> {
  await runBatches(store, graph, roots, {
    source: 'publisher.clearPublishedSwmRoots.metadata',
    build: metadataUpdate,
    async fallback(subject) {
      await deleteByPatternWithoutCount(store, { graph, subject, predicate: WORKSPACE_OWNER_PREDICATE });
      await deleteMetaForRoot(store, graph, subject);
    },
  }, onRemoved);
}
