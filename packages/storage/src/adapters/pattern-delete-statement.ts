/** The GRAPH keyword is required even when `graph` is a variable. */
export function assemblePatternDelete(graph: string, triple: string): string {
  const pattern = `GRAPH ${graph} { ${triple} }`;
  return `DELETE { ${pattern} } WHERE { ${pattern} }`;
}
