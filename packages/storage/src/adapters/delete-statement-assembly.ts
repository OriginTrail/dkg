/** Terms passed here are already rendered and validated by their adapter's term boundary. */
export interface RenderedDeleteGraph {
  /** Empty for the default graph; otherwise an already-rendered graph term. */
  readonly graph: string;
  readonly triples: readonly string[];
}

/** Preserve both existing wire layouts while owning the DELETE DATA assembly once. */
export function assembleDeleteData(graphs: readonly RenderedDeleteGraph[], layout: 'per-quad' | 'grouped'): string {
  const separator = layout === 'per-quad' ? '\n' : ' ';
  const blocks = graphs.flatMap(({ graph, triples }) => {
    const groups = layout === 'per-quad' ? triples : [triples.join(' ')];
    return groups.map(triple => graph ? `GRAPH ${graph} { ${triple} }`
      : layout === 'per-quad' ? `{ ${triple} }` : triple);
  });
  return `DELETE DATA {${separator}${blocks.join(separator)}${separator}}`;
}

/** The GRAPH keyword is required even when `graph` is a variable. */
export function assemblePatternDelete(graph: string, triple: string): string {
  const pattern = `GRAPH ${graph} { ${triple} }`;
  return `DELETE { ${pattern} } WHERE { ${pattern} }`;
}
