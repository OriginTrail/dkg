import {
  assertSafeIri, createOperationContext, GRAPH_KA_CONTENT_SCOPE_VERSION, isSafeIri, isTrustLevelQuad, Logger,
} from '@origintrail-official/dkg-core';
import { deleteByPatternWithoutCount, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { computeFlatKCRootV10 } from './merkle.js';
import { toHex } from './metadata.js';
import { stripRdfLiteral } from './sparql-binding-literal.js';

const DKG = 'http://dkg.io/ontology/';
const SKOLEM_INFIX = '/.well-known/genid/';
const ROOTS_PER_QUERY = 500;
const log = new Logger('ReplacedVersionCopy');

/**
 * Up to 10.2.5 a publish also copied the statements of a graph-scoped KA into `<cg>/context/<on-chain id>`,
 * which the verifiable-memory view reads too. Call this under the KA's materialization lock, right before a
 * confirmed update replaces the KA's own graph: it removes the copy of the version being replaced.
 *
 * Only statements the KA's own graph holds at that moment are removed, so a crash at any point loses nothing,
 * and none that a root-scoped KA is proven from. Best effort: a failure is logged and never fails the update.
 */
export async function removeCopyOfReplacedVersion(store: TripleStore, update: {
  ual: string; assertionVersion: string | number | bigint; assertionGraph: string; metaGraph: string;
}): Promise<void> {
  try {
    if (BigInt(update.assertionVersion) <= 1n) return;
    const ual = assertSafeIri(update.ual);
    const metaGraph = assertSafeIri(update.metaGraph);
    const scopedPrefix = `${metaGraph.slice(0, -'/_meta'.length)}/context/`;
    const found = await store.query(`SELECT ?scopedMeta ?root ?privateRoot WHERE {
      GRAPH <${metaGraph}> {
        <${ual}> <${DKG}merkleRoot> ?root ; <${DKG}contentScopeVersion> ?scope .
        OPTIONAL { <${ual}> <${DKG}privateMerkleRoot> ?privateRoot }
      }
      GRAPH ?scopedMeta { <${ual}> <${DKG}merkleRoot> ?root }
      FILTER(STR(?scope) = "${GRAPH_KA_CONTENT_SCOPE_VERSION}" && STRSTARTS(STR(?scopedMeta), "${scopedPrefix}"))
    }`);
    for (const row of found.type === 'bindings' ? found.bindings : []) {
      const scopedMeta = row['scopedMeta'];
      if (!/^\d+\/_meta$/.test(scopedMeta.slice(scopedPrefix.length))) continue;
      const own = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${assertSafeIri(update.assertionGraph)}> { ?s ?p ?o } }`);
      const statements = own.type === 'quads' ? own.quads.filter((quad) => !isTrustLevelQuad(quad)) : [];
      const privateRoot = row['privateRoot'] ? [Buffer.from(stripRdfLiteral(row['privateRoot']), 'hex')] : [];
      // The own graph has to be the copied version still, or the rows left behind could not be told apart later.
      if (toHex(computeFlatKCRootV10(statements, privateRoot)) !== stripRdfLiteral(row['root'])) continue;
      const removable = await withoutRootScopedStatements(store, statements, [scopedMeta, metaGraph]);
      const scopedData = scopedMeta.slice(0, -'/_meta'.length);
      if (removable.length > 0) await store.delete(removable.map((quad) => ({ ...quad, graph: scopedData })));
      await deleteByPatternWithoutCount(store, { graph: scopedMeta, subject: ual });
    }
  } catch (err) {
    log.warn(createOperationContext('system'), `Could not remove the old copy of ${update.ual}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Drop the statements whose subject is a root entity of a root-scoped KA, or a skolem node under one. */
async function withoutRootScopedStatements(store: TripleStore, statements: Quad[], metaGraphs: string[]): Promise<Quad[]> {
  const possibleRoots = (subject: string): string[] => {
    const parts = subject.split(SKOLEM_INFIX);
    return parts.map((_, index) => parts.slice(0, index + 1).join(SKOLEM_INFIX));
  };
  const candidates = [...new Set(statements.flatMap((quad) => possibleRoots(quad.subject)))].filter(isSafeIri);
  const roots = new Set<string>();
  for (let offset = 0; offset < candidates.length; offset += ROOTS_PER_QUERY) {
    const values = candidates.slice(offset, offset + ROOTS_PER_QUERY).map((iri) => `<${iri}>`).join(' ');
    for (const metaGraph of metaGraphs) {
      const result = await store.query(`SELECT DISTINCT ?root WHERE { VALUES ?root { ${values} } GRAPH <${metaGraph}> { ?ka <${DKG}rootEntity> ?root } }`);
      if (result.type !== 'bindings') throw new Error('unexpected answer to the root entity query');
      for (const row of result.bindings) roots.add(row['root']);
    }
  }
  return statements.filter(({ subject }) => isSafeIri(subject) && !possibleRoots(subject).some((root) => roots.has(root)));
}
