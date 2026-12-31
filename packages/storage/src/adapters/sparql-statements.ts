import type { AtomicAssetReplacement } from '../atomic-asset-group.js';
/**
 * The SPARQL statements the storage adapters build by string interpolation.
 *
 * Each builder returns a plan: the statement, the store operation it runs as,
 * and for an update the graphs it may write. The same operation labels every
 * term the builder renders, and the write scope comes from the same pass that
 * builds the statement.
 *
 * Reporting is an invariant: {@link sparqlStatements} is the only statement
 * factory, and every renderer it creates reports each invalid term
 * (`sparql-term-observer.ts`) the moment it renders it: exactly once, and
 * before the adapter admits or dispatches anything. In reject mode the term
 * is reported, then the error is thrown. The same holds for
 * {@link SparqlStatements.checkIris}, which checks the terms of the writes
 * these builders do not render, one method per write.
 *
 * Each kind of statement renders with its own policy
 * ({@link ADAPTER_SPARQL_TERM_POLICIES}): queries observe, inserts and the
 * write checks reject, deletes reject what the grammar refuses.
 */
import type { SparqlTermPosition } from '@origintrail-official/dkg-core';
import type { GraphWriteScope } from '../graph-write-gen.js';
import type { Rfc64AuthorCommitCasUpdateV1 } from '../rfc64-author-commit-cas.js';
import type { Quad } from '../triple-store.js';
import { renderBlankNodeSafeDelete } from './blank-node-safe-delete.js';
import { assemblePatternDelete } from './pattern-delete-statement.js';
import { reportInvalidSparqlTerm } from './sparql-term-observer.js';
import {
  ADAPTER_SPARQL_TERM_POLICIES,
  type AdapterSparqlTermPolicies,
  type SparqlTermPolicy,
  type SparqlTermRenderer,
  type SparqlTermSite,
} from './sparql-term-policy.js';

export type SparqlQueryOperation = 'hasGraph' | 'countQuads';
/**
 * The term check for each write whose terms no builder here renders: an
 * N-Quads insert, or an atomic-replace or RFC-64 update, whose own builder
 * checks the rest of the syntax. Each takes the write's own arguments, labels
 * its own operation, and checks every IRI the write carries, a literal's
 * datatype included. It builds nothing, so the write is unchanged.
 */
export interface WriteIriChecks {
  replaceAssetGroup(assets: readonly AtomicAssetReplacement[]): void;
  /**
   * An N-Quads load has no grammar check of its own, so every term is
   * rendered as {@link SparqlStatements.insertData} renders it, and the
   * rendering is discarded.
   */
  insert(quads: readonly Quad[]): void;
  replaceGraph(graphUri: string, quads: readonly Quad[]): void;
  replaceGraphAndSubject(
    graphUri: string,
    graphQuads: readonly Quad[],
    metaGraphUri: string,
    metadataSubject: string,
    metadataQuads: readonly Quad[],
  ): void;
  replaceSubject(graphUri: string, subject: string, quads: readonly Quad[]): void;
  replaceSubjectAndInsert(graphUri: string, subject: string, quads: readonly Quad[]): void;
  rfc64AuthorCommitCasV1(
    plan: Pick<Rfc64AuthorCommitCasUpdateV1, 'semanticQuads' | 'controlTerms'>,
  ): void;
}
export type SparqlUpdateOperation =
  | 'insert'
  | 'delete'
  | 'deleteByPattern'
  | 'deleteBySubjectPrefix'
  | 'dropGraph';

/** A query, and the store operation it runs as. */
export interface SparqlQueryPlan<O extends SparqlQueryOperation = SparqlQueryOperation> {
  readonly operation: O;
  readonly sparql: string;
}

/** An update, the store operation it runs as, and the graphs it may write. */
export interface SparqlUpdatePlan<O extends SparqlUpdateOperation = SparqlUpdateOperation> {
  readonly operation: O;
  readonly update: string;
  readonly scope: GraphWriteScope;
}

/** Each builder's plan is typed by its exact operation. */
export interface SparqlStatements {
  /** `INSERT DATA` for `quads`, grouped by graph; subjects and objects may be blank nodes. */
  insertData(quads: readonly Quad[]): SparqlUpdatePlan<'insert'>;
  /**
   * An update deleting exactly `quads`, blank-node-bearing ones included, or
   * null when there are none (see `blank-node-safe-delete.ts`).
   */
  deleteData(quads: Quad[]): SparqlUpdatePlan<'delete'> | null;
  /**
   * Delete every quad matching `pattern`, where an unset term matches
   * anything. A DELETE template cannot hold a blank node.
   */
  deleteByPattern(pattern: Partial<Quad>): SparqlUpdatePlan<'deleteByPattern'>;
  /** Delete every quad in `graph` whose subject IRI starts with `prefix`. */
  deleteBySubjectPrefix(graph: string, prefix: string): SparqlUpdatePlan<'deleteBySubjectPrefix'>;
  dropGraph(graph: string): SparqlUpdatePlan<'dropGraph'>;
  hasGraph(graph: string): SparqlQueryPlan<'hasGraph'>;
  /**
   * Count the quads in `graph`, or in the default graph and every named graph.
   * On Blazegraph the default graph is all graphs together, and quads stored
   * without a graph are in one that it names itself: `GRAPH ?g` alone is the count.
   */
  countQuads(graph?: string): SparqlQueryPlan<'countQuads'>;
  /**
   * The absolute-IRI check for a write these builders do not render. Call the
   * one matching the write, once, after its own builder has succeeded.
   */
  readonly checkIris: WriteIriChecks;
}

type SparqlUpdateBody = Omit<SparqlUpdatePlan, 'operation'>;
type SparqlQueryBody = Omit<SparqlQueryPlan, 'operation'>;

/**
 * The adapters' statement factory (see the module comment for its reporting
 * invariant). `terms` is one policy for every statement, or one per kind.
 */
export function sparqlStatements(
  adapter: SparqlTermSite['adapter'],
  terms: SparqlTermPolicy | AdapterSparqlTermPolicies = ADAPTER_SPARQL_TERM_POLICIES,
): SparqlStatements {
  const policies: AdapterSparqlTermPolicies = 'renderer' in terms
    ? { query: terms, write: terms, delete: terms }
    : terms;
  /** A renderer for one statement at `operation` that reports each invalid term. */
  const renderer = (
    policy: SparqlTermPolicy,
    operation: SparqlTermSite['operation'],
  ): SparqlTermRenderer => policy.renderer({ adapter, operation }, reportInvalidSparqlTerm);

  // The plan's operation comes from the same value that labelled its terms,
  // so the two cannot diverge.
  function update<O extends SparqlUpdateOperation>(
    operation: O,
    render: (renderer: SparqlTermRenderer) => SparqlUpdateBody,
  ): SparqlUpdatePlan<O>;
  function update<O extends SparqlUpdateOperation>(
    operation: O,
    render: (renderer: SparqlTermRenderer) => SparqlUpdateBody | null,
  ): SparqlUpdatePlan<O> | null;
  function update<O extends SparqlUpdateOperation>(
    operation: O,
    render: (renderer: SparqlTermRenderer) => SparqlUpdateBody | null,
  ): SparqlUpdatePlan<O> | null {
    const policy = operation === 'insert' ? policies.write : policies.delete;
    const body = render(renderer(policy, operation));
    return body === null ? null : { operation, ...body };
  }

  function query<O extends SparqlQueryOperation>(
    operation: O,
    render: (renderer: SparqlTermRenderer) => SparqlQueryBody,
  ): SparqlQueryPlan<O> {
    return { operation, ...render(renderer(policies.query, operation)) };
  }
  const graphs = (...graphUris: string[]): GraphWriteScope => ({ kind: 'graphs', graphs: graphUris });

  /**
   * Check a write's standalone terms, then each quad's subject, predicate and
   * object, then each distinct graph once, as `insertData` renders a graph
   * once per block.
   */
  function checkIris(
    operation: keyof WriteIriChecks,
    quads: readonly Quad[],
    standalone: readonly Readonly<{ term: string; position: SparqlTermPosition }>[] = [],
  ): void {
    const render = renderer(policies.write, operation);
    const graphUris = new Set<string>();
    for (const { term, position } of standalone) {
      if (position === 'graph') graphUris.add(term);
      else render.checkIri(term, position);
    }
    for (const q of quads) {
      render.checkIri(q.subject, 'subject');
      render.checkIri(q.predicate, 'predicate');
      render.checkIri(q.object, 'object');
      if (q.graph) graphUris.add(q.graph);
    }
    for (const graphUri of graphUris) render.checkIri(graphUri, 'graph');
  }

  return {
    insertData(quads) {
      return update('insert', (render) => {
        const byGraph = new Map<string, Quad[]>();
        for (const q of quads) {
          const g = q.graph || '';
          if (!byGraph.has(g)) byGraph.set(g, []);
          byGraph.get(g)!.push(q);
        }
        const parts: string[] = [];
        for (const [graph, list] of byGraph) {
          const triples = list.map((q) =>
            `${render.rdf(q.subject, 'subject', 'allow')} ${render.iri(q.predicate, 'predicate')} ${render.rdf(q.object, 'object', 'allow')} .`,
          ).join('\n    ');
          if (graph) {
            parts.push(`GRAPH ${render.iri(graph, 'graph')} {\n    ${triples}\n  }`);
          } else {
            parts.push(triples);
          }
        }
        return {
          update: `INSERT DATA {\n  ${parts.join('\n  ')}\n}`,
          scope: graphs(...byGraph.keys()),
        };
      });
    },

    deleteData(quads) {
      return update('delete', (render) => {
        const statement = renderBlankNodeSafeDelete(quads, render);
        if (statement === null) return null;
        return { update: statement, scope: graphs(...new Set(quads.map((q) => q.graph || ''))) };
      });
    },

    deleteByPattern(pattern) {
      return update('deleteByPattern', (render) => {
        const s = pattern.subject ? render.iri(pattern.subject, 'subject') : '?s';
        const p = pattern.predicate ? render.iri(pattern.predicate, 'predicate') : '?p';
        const o = pattern.object ? render.rdf(pattern.object, 'object', 'reject') : '?o';
        const triple = `${s} ${p} ${o}`;
        // The template needs the `GRAPH` keyword even for the graph variable:
        // `{ ?g_ctx { … } }` is a syntax error that a spec-compliant endpoint
        // rejects with HTTP 400.
        const graph = pattern.graph ? render.iri(pattern.graph, 'graph') : '?g_ctx';
        return {
          update: assemblePatternDelete(graph, triple),
          scope: pattern.graph ? graphs(pattern.graph) : { kind: 'all' },
        };
      });
    },

    deleteBySubjectPrefix(graphUri, prefix) {
      return update('deleteBySubjectPrefix', (render) => {
        const graph = render.iri(graphUri, 'graph');
        return {
          update: `DELETE { GRAPH ${graph} { ?s ?p ?o } } WHERE { GRAPH ${graph} { ?s ?p ?o . FILTER(STRSTARTS(STR(?s), ${render.prefix(prefix)})) } }`,
          scope: graphs(graphUri),
        };
      });
    },

    dropGraph(graphUri) {
      return update('dropGraph', (render) => ({
        update: `DROP SILENT GRAPH ${render.iri(graphUri, 'graph')}`,
        scope: graphs(graphUri),
      }));
    },

    hasGraph(graphUri) {
      return query('hasGraph', (render) => ({
        sparql: `ASK { GRAPH ${render.iri(graphUri, 'graph')} { ?s ?p ?o } }`,
      }));
    },

    countQuads(graphUri) {
      return query('countQuads', (render) => ({
        sparql: graphUri
          ? `SELECT (COUNT(*) AS ?c) WHERE { GRAPH ${render.iri(graphUri, 'graph')} { ?s ?p ?o } }`
          : adapter === 'blazegraph'
            // sparql-scan-allow: R2 -- a count of the whole store is what a call without a graph asks for; no caller in the node makes one, and the query before it went over everything twice
            ? 'SELECT (COUNT(*) AS ?c) WHERE { GRAPH ?g { ?s ?p ?o } }'
            : 'SELECT (COUNT(*) AS ?c) WHERE { { ?s ?p ?o } UNION { GRAPH ?g { ?s ?p ?o } } }',
      }));
    },

    checkIris: {
      replaceAssetGroup: assets => {
        for (const a of assets) {
          const quads = [...a.graphQuads, ...a.metadataQuads];
          checkIris('replaceAssetGroup', quads, [
            { term: a.graphUri, position: 'graph' }, { term: a.metaGraphUri, position: 'graph' },
            { term: a.metadataSubject, position: 'subject' },
          ]);
        }
      },
      insert: (quads) => {
        const render = renderer(policies.write, 'insert');
        const graphUris = new Set<string>();
        for (const q of quads) {
          render.rdf(q.subject, 'subject', 'allow');
          render.iri(q.predicate, 'predicate');
          render.rdf(q.object, 'object', 'allow');
          if (q.graph) graphUris.add(q.graph);
        }
        for (const graphUri of graphUris) render.iri(graphUri, 'graph');
      },
      replaceGraph: (graphUri, quads) =>
        checkIris('replaceGraph', quads, [{ term: graphUri, position: 'graph' }]),
      replaceGraphAndSubject: (graphUri, graphQuads, metaGraphUri, metadataSubject, metadataQuads) =>
        checkIris('replaceGraphAndSubject', [...graphQuads, ...metadataQuads], [
          { term: graphUri, position: 'graph' },
          { term: metaGraphUri, position: 'graph' },
          { term: metadataSubject, position: 'subject' },
        ]),
      replaceSubject: (graphUri, subject, quads) =>
        checkIris('replaceSubject', quads, [
          { term: graphUri, position: 'graph' },
          { term: subject, position: 'subject' },
        ]),
      replaceSubjectAndInsert: (graphUri, subject, quads) =>
        checkIris('replaceSubjectAndInsert', quads, [
          { term: graphUri, position: 'graph' },
          { term: subject, position: 'subject' },
        ]),
      rfc64AuthorCommitCasV1: (plan) =>
        checkIris('rfc64AuthorCommitCasV1', plan.semanticQuads, plan.controlTerms),
    },
  };
}
