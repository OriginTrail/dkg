/**
 * How many nodes and leaves of its triple indexes a Blazegraph namespace has looked up so far, from the server's page of
 * performance counters. An update has no `explain`, so this is the way to see how much one reads: the difference across it
 * grows with the triples it goes through, cached or not, and not with the load on the server.
 */
export async function blazegraphIndexLookups(sparqlUrl: string): Promise<number> {
  const [, base, namespace] = /^(.*)\/namespace\/([^/]+)\/sparql\/?$/.exec(sparqlUrl) ?? [];
  if (base === undefined) throw new Error(`Not the SPARQL endpoint of a Blazegraph namespace: ${sparqlUrl}`);
  const response = await fetch(`${base}/counters?path=${encodeURIComponent('/Journal/Index Manager')}`, { headers: { Accept: 'application/xml' } });
  if (!response.ok) throw new Error(`Blazegraph's performance counters answered HTTP ${response.status}`);
  const lookups = [...(await response.text()).matchAll(/<cs path="([^"]*)"\s*>(.*?)<\/cs\s*>/gs)]
    .filter(([, path]) => path!.startsWith(`/Journal/Index Manager/${namespace}.spo.`) && path!.endsWith('/IO'))
    .map(([, , counters]) => Number(/<c name="cacheTests"[^>]* value="([0-9]+)"/.exec(counters!)?.[1]));
  if (lookups.length === 0 || lookups.some(Number.isNaN)) throw new Error('Blazegraph lists no lookups for the indexes of the namespace');
  return lookups.reduce((sum, count) => sum + count, 0);
}
