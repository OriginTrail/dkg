import { COMMON_WRITE_CASES, ASSET_GROUP_WRITE, type WriteRequestCase } from './common-write-cases.js';
import { BlazegraphStore } from '../../src/adapters/blazegraph.js';
import { ASSET, q, recordWrite, S, type RecordedRequest } from './write-request-recording.js';

/** Records the HTTP requests BlazegraphStore sends for each write method (see `write-request-recording.ts`). */
export const BLAZEGRAPH_TEST_ENDPOINT = 'http://blazegraph.invalid/bigdata/namespace/kb/sparql';

export type BlazegraphWriteCase = WriteRequestCase<BlazegraphStore>;

export const BLAZEGRAPH_WRITE_CASES: readonly BlazegraphWriteCase[] = [
  ...COMMON_WRITE_CASES.map(write => ({ ...write,
    dataRequest: ['deleteByPattern', 'deleteBySubjectPrefix'].includes(write.name) ? 1 : 0,
  })),
  { ...ASSET_GROUP_WRITE, dataRequest: 1 },
  { name: 'replaceAssetGroup in one direct update', dataRequest: 0,
    // Two literals Blazegraph may store as one term select the direct update.
    run: (store, options) => store.replaceAssetGroup([{
      ...ASSET, graphQuads: [q(S, '"one"@en'), q(S, '"one"@EN')],
    }], options) },
];
/** Blazegraph's answer to a request that succeeds. */
function blazegraphAnswer(request: RecordedRequest): Response {
  if (!request.contentType.startsWith('application/sparql-query')) return new Response('', { status: 200 });
  if (request.body.startsWith('ASK')) return Response.json({ head: {}, boolean: true });
  return Response.json({ head: { vars: ['c'] }, results: { bindings: [{ c: { type: 'literal', value: '0' } }] } });
}

/** Run one write against a recording fetch and return its normalized requests. */
export function recordBlazegraphWrite(
  run: (store: BlazegraphStore) => Promise<unknown>,
  fail?: (request: RecordedRequest) => boolean,
): Promise<{ requests: string[]; error?: unknown }> {
  return recordWrite(() => new BlazegraphStore(BLAZEGRAPH_TEST_ENDPOINT), run, blazegraphAnswer, fail);
}
