/** Presence provenance belongs to each authorized candidate, not a parallel set of names. */
export type GraphCandidate = Readonly<{ graph: string; origin: 'inventory' | 'static' | 'metadata' }>;

export function graphCandidates(graphs: readonly string[], origin: GraphCandidate['origin']): GraphCandidate[] {
  return graphs.map(graph => ({ graph, origin }));
}

/** Keep first-seen order and the conservative probe requirement when sources overlap. */
export function mergeGraphCandidates(...groups: readonly (readonly GraphCandidate[])[]): GraphCandidate[] {
  const merged = new Map<string, GraphCandidate>();
  for (const group of groups) for (const candidate of group) {
    if (!merged.has(candidate.graph) || candidate.origin !== 'inventory') merged.set(candidate.graph, candidate);
  }
  return [...merged.values()];
}

export function graphCandidateIris(candidates: readonly GraphCandidate[]): string[] {
  return candidates.map(candidate => candidate.graph);
}
