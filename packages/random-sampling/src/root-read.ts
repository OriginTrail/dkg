import { isSafeIri } from '@origintrail-official/dkg-core';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';

/**
 * How the statements of one root entity, its own and those of the skolem nodes
 * under `<root>/.well-known/genid/`, are collected from a graph it shares with
 * other KAs:
 *
 * - `full`: every subject that is the root or starts with the skolem prefix.
 *   Always complete, but the store reads the whole graph to answer it.
 * - `linked`: the root, then the skolem nodes that the statements read so far
 *   point to. The store answers each step by index. It misses a skolem node
 *   that nothing points to, which exists when a publisher sent statements that
 *   were already skolemized. So a caller MUST check the result against the
 *   on-chain commitment, and read in `full` when it does not match.
 */
export type RootReadMode = 'full' | 'linked';

const LINKED_READ_BATCH_SIZE = 200;
/** A read that needs more (a very long blank-node list) stays incomplete, for the `full` read to settle. */
const LINKED_READ_MAX_QUERIES = 1_000;

/** `graph` and `root` must be safe IRIs. */
export async function readRootStatements(
  store: TripleStore,
  graph: string,
  root: string,
  mode: RootReadMode,
): Promise<Quad[]> {
  const read = async (pattern: string): Promise<Quad[]> => {
    const result = await store.query(
      `CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${graph}> { ${pattern} } }`,
    );
    return result.type === 'quads' ? result.quads : [];
  };

  const genidPrefix = `${root}/.well-known/genid/`;
  if (mode === 'full') {
    return read(`?s ?p ?o . FILTER(?s = <${root}> || STRSTARTS(STR(?s), "${genidPrefix}"))`);
  }

  const statements: Quad[] = [];
  const found = new Set([root]);
  const pending = [root];
  for (let queries = 0; pending.length > 0 && queries < LINKED_READ_MAX_QUERIES; queries += 1) {
    const subjects = pending.splice(0, LINKED_READ_BATCH_SIZE).map((iri) => `<${iri}>`).join(' ');
    for (const statement of await read(`VALUES ?s { ${subjects} } ?s ?p ?o .`)) {
      statements.push(statement);
      const { object } = statement;
      if (object.startsWith(genidPrefix) && !found.has(object) && isSafeIri(object)) {
        found.add(object);
        pending.push(object);
      }
    }
  }
  return statements;
}
