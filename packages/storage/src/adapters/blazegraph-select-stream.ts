// SPDX-License-Identifier: Apache-2.0

/**
 * One SELECT read as a stream of rows, for a reader that takes them a batch at
 * a time over minutes: a read-graph build copying a member graph too large for
 * one copy (`../read-graph/member-window-copy.ts`). Blazegraph has no read by
 * position that holds while other graphs change, so the build reads such a
 * graph once.
 *
 * The request is admitted like any read, and gives its slot back once the
 * store answers: the build's own updates, which wait in the same lane, run
 * while the body is read. The rows come as SPARQL JSON, as every other read's
 * do: Blazegraph 2.1.5 writes a plain literal in TSV without quotes. The body is read only as fast as the reader takes
 * rows; while the reader works, the store waits to send. A stock Blazegraph
 * closes a connection that waits longer than its idle timeout, 30 s, and the
 * read then fails as cut short, so a reader takes each batch well within that.
 *
 * The request carries a `queryId`. A reader that stops early, or a read that
 * fails, closes the response and asks the store to cancel the query by it, as
 * an abandoned update is cancelled (`./blazegraph-update-cancel.ts`).
 */

import { readResponseTextBounded } from '../http-response-limit.js';
import type { SelectRowStream } from '../read-graph/adapter-contract.js';
import { streamSparqlJsonSelectRows } from '../sparql-json-select-stream.js';
import { StoreReadHttpResponseError } from '../store-read-transport-failure.js';
import { blazegraphUpdateRequest, cancelBlazegraphUpdate } from './blazegraph-update-cancel.js';
import { SPARQL_QUERY_CONTENT_TYPE } from './sparql-content-types.js';

/** The server's bound on one streamed read: far past any copy, it stops only a read whose client is gone. */
const STREAM_SERVER_DEADLINE_MS = 6 * 60 * 60 * 1000;
const JSON_RESULTS = 'application/sparql-results+json';

/** What the adapter lends a streamed read: its endpoint, and its admission of a read, with the admitted signal. */
export interface BlazegraphSelectStreamRequest {
  readonly url: string;
  readonly sparql: string;
  readonly admit: (send: (admitted: AbortSignal) => Promise<Response>) => Promise<Response>;
  readonly signal?: AbortSignal;
}

/** Send the SELECT and wait for the store's answer to begin; the rows are read through the returned stream. */
export async function openBlazegraphSelectStream(request: BlazegraphSelectStreamRequest): Promise<SelectRowStream> {
  const { url, id } = blazegraphUpdateRequest(request.url);
  const controller = new AbortController();
  const stop = () => controller.abort(request.signal?.reason);
  request.signal?.addEventListener('abort', stop, { once: true });
  let settled = false;
  const cancel = async (): Promise<void> => {
    if (settled) return;
    settled = true;
    request.signal?.removeEventListener('abort', stop);
    controller.abort();
    await cancelBlazegraphUpdate(request.url, id);
  };
  let response: Response;
  try {
    response = await request.admit(async (admitted) => {
      // Until the store answers, the admission's own deadline and abort stop the request; after it, only the reader.
      const unadmitted = () => controller.abort(admitted.reason);
      admitted.addEventListener('abort', unadmitted, { once: true });
      try {
        const answer = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': SPARQL_QUERY_CONTENT_TYPE, Accept: JSON_RESULTS, 'X-BIGDATA-MAX-QUERY-MILLIS': String(STREAM_SERVER_DEADLINE_MS) },
          body: request.sparql,
          signal: controller.signal,
        });
        if (!answer.ok) {
          const text = await readResponseTextBounded(answer, 64 * 1024).catch(() => '');
          throw new StoreReadHttpResponseError(answer.status, `Blazegraph streamed query failed (${answer.status}): ${text.slice(0, 300)}`);
        }
        if (!(answer.headers.get('content-type') ?? '').toLowerCase().includes('json')) {
          await answer.body?.cancel();
          throw new Error(`Blazegraph answered a streamed query with ${answer.headers.get('content-type') ?? 'no content type'}, not ${JSON_RESULTS}`);
        }
        return answer;
      } finally {
        admitted.removeEventListener('abort', unadmitted);
      }
    });
  } catch (error) {
    await cancel();
    throw error;
  }
  return {
    async read(batchSize, consume) {
      try {
        const rows = await streamSparqlJsonSelectRows(response, batchSize, consume);
        settled = true;
        request.signal?.removeEventListener('abort', stop);
        return rows;
      } catch (error) {
        await cancel();
        throw error;
      }
    },
    cancel,
  };
}
