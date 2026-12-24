import { COMMON_WRITE_CASES, ASSET_GROUP_WRITE, type WriteRequestCase } from './common-write-cases.js';
import { SparqlHttpStore, type SparqlHttpConsistencyProfile } from '../../src/adapters/sparql-http.js';
import { recordWrite, type RecordedRequest } from './write-request-recording.js';

/** Records the HTTP requests SparqlHttpStore sends for each write method (see `write-request-recording.ts`). */
export function newSparqlHttpTestStore(consistencyProfile: SparqlHttpConsistencyProfile = 'atomic-readback'): SparqlHttpStore {
  return new SparqlHttpStore({
    queryEndpoint: 'http://oxigraph.invalid/query',
    updateEndpoint: 'http://oxigraph.invalid/update',
    consistencyProfile,
  });
}

export type SparqlHttpWriteCase = WriteRequestCase<SparqlHttpStore>;

export const SPARQL_HTTP_WRITE_CASES: readonly SparqlHttpWriteCase[] = [
  ...COMMON_WRITE_CASES.map(write => ({ ...write,
    dataRequest: ['deleteByPattern', 'deleteBySubjectPrefix'].includes(write.name) ? 1 : 0,
  })),
  { ...ASSET_GROUP_WRITE, dataRequest: 0 },
];
/** oxigraph-server's answer to a request that succeeds. */
function oxigraphServerAnswer(request: RecordedRequest): Response {
  if (!request.contentType.startsWith('application/sparql-query')) return new Response(null, { status: 204 });
  if (request.body.startsWith('ASK')) return Response.json({ head: {}, boolean: true });
  return Response.json({ head: { vars: ['c'] }, results: { bindings: [{ c: { type: 'literal', value: '0' } }] } });
}

/** Run one write against a recording fetch and return its normalized requests. */
export function recordSparqlHttpWrite(
  run: (store: SparqlHttpStore) => Promise<unknown>,
  options: { fail?: (request: RecordedRequest) => boolean; profile?: SparqlHttpConsistencyProfile } = {},
): Promise<{ requests: string[]; error?: unknown }> {
  return recordWrite(() => newSparqlHttpTestStore(options.profile), run, oxigraphServerAnswer, options.fail);
}
