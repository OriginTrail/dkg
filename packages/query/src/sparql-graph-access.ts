import type { SparqlEngineFamily } from '@origintrail-official/dkg-storage';
import { assertSafeIri } from '@origintrail-official/dkg-core';
import type { PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import { createBlankNodeRenamer, type VariableAllocator } from './sparql-rewrite-names.js';

import { MAX_CALLER_GRAPH_BRANCHES } from './sparql-caller-graph-read.js';

/** SELECT-free repeated compound paths use constant graphs within the branch budget. */
export function useConstantGraphs(scope: PreparedSparqlQuery, graphs: readonly string[], compound: (query: PreparedSparqlQuery) => boolean) {
  return graphs.length > 0 && graphs.length <= MAX_CALLER_GRAPH_BRANCHES && compound(scope);
}

/** Repeat only the graph-local body. Each branch gets its own blank labels. */
export function constantGraphBranches(
  scope: PreparedSparqlQuery, graphs: readonly string[], project?: (read: string) => string,
): string {
  const { openEnd, close } = scope.where!;
  const branch = createBlankNodeRenamer(scope);
  return graphs.map(graph => {
    const read = `GRAPH <${assertSafeIri(graph)}> { ${branch(openEnd, close)} }`;
    return `{ ${project ? project(read) : read} }`;
  }).join(' UNION ');
}

/**
 * values: the graphs are listed in the query. dataset: the query's dataset selects them,
 * with a conditional read for repeated paths. named: the query's FROM NAMED holds exactly
 * the read's graphs, so a graph variable ranges over them and no list is written.
 */
export type GraphAccessMode = 'values' | 'dataset' | 'named';

interface FilterBindings {
  readonly pattern: string;
  /** These booleans must cross the replay subquery's projection boundary. */
  readonly projectedVariables: readonly string[];
}

/** Backend barriers share the rewrite's private-variable allocator. */
export interface GraphAccess {
  readonly pureFilterPlacement: 'after-dedup' | 'before-dedup';
  candidate(inner: string, graph: string): string;
  replay(inner: string, graph: string, variables: string, bindings: FilterBindings): string;
  fallback(inner: string): string;
}

export function createGraphAccess(mode: GraphAccessMode, graphs: readonly string[], allocate: VariableAllocator, engine: SparqlEngineFamily | null = null): GraphAccess {
  // Access modes are shared by backends; only an explicit Blazegraph policy pushes filters.
  const pureFilterPlacement = engine === 'blazegraph' ? 'before-dedup' : 'after-dedup';
  const values = graphs.map(graph => `<${assertSafeIri(graph)}>`).join(' ');
  const viewGraph = allocate('__dkgViewGraph');
  if (mode === 'values' || mode === 'named') {
    const candidate = mode === 'named'
      ? (inner: string, graph: string) => `GRAPH ${graph} { ${inner} }`
      : (inner: string, graph: string) => `VALUES ${graph} { ${values} } GRAPH ${graph} { ${inner} }`;
    return {
      pureFilterPlacement,
      candidate,
      replay: (inner, graph, _variables, bindings) => `OPTIONAL { GRAPH ${graph} { ${inner} ${bindings.pattern} } }`,
      fallback: inner => candidate(inner, viewGraph),
    };
  }
  // The conditional read binds the graph before Blazegraph evaluates a repeated
  // path. Its marker removes unmatched graphs without expanding a UNION per graph.
  const matched = allocate('__dkgDedupMatched');
  const candidate = (inner: string, graph: string) =>
    `VALUES ${graph} { ${values} } OPTIONAL { GRAPH ${graph} { ${inner} } BIND(true AS ${matched}) } FILTER(${matched})`;
  return {
    pureFilterPlacement,
    candidate,
    replay: (inner, graph, variables, bindings) => {
      const read = candidate(`${inner} ${bindings.pattern}`, graph);
      // An independent replay subquery prevents Blazegraph from duplicating
      // hidden-path mappings by flattening both path evaluations into one group.
      return `{ SELECT ${variables} ${graph} ${bindings.projectedVariables.join(' ')} WHERE { ${read} } }`;
    },
    fallback: inner => `GRAPH ${viewGraph} { ${inner} }`,
  };
}
