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
 * The count that ends such a copy takes minutes before it answers
 * ({@link readBlazegraphLongSelect}). It gives its slot back once it is sent,
 * and has a deadline of its own: background work has one slot, which on a node
 * with two or three CPUs all work but acknowledgements shares, and a write
 * that waits longer for it than the store queue allows fails.
 *
 * The request carries a `queryId`. A reader that stops early, or a read that
 * fails, closes the response and asks the store to cancel the query by it, as
 * an abandoned update is cancelled (`./blazegraph-update-cancel.ts`).
 */

import { readResponseTextBounded } from '../http-response-limit.js';
import type { SelectRowStream } from '../read-graph/adapter-contract.js';
import { streamSparqlJsonSelectRows } from '../sparql-json-select-stream.js';
import { StoreOperationTimeoutError } from '../store-operation-timeout.js';
import { StoreReadHttpResponseError } from '../store-read-transport-failure.js';
import { noteStoreRequestFailure, type StoreUpdateCancel } from '../store-request-failure.js';
import type { SelectResult } from '../triple-store.js';
import { blazegraphUpdateRequest, cancelBlazegraphUpdate } from './blazegraph-update-cancel.js';
import { SPARQL_QUERY_CONTENT_TYPE } from './sparql-content-types.js';

/** The server's bound on one streamed read: far past any copy, it stops only a read whose client is gone. */
const STREAM_SERVER_DEADLINE_MS = 6 * 60 * 60 * 1000;
/** The server's bound on a read with a deadline of its own, past that deadline: it too stops only a read whose client is gone. */
const SERVER_DEADLINE_SLACK_MS = 5_000;
/** The time a long read may take, where the store gives one operation less. Short of the five minutes in which Node's fetch wants an answer to begin. */
export const LONG_SELECT_TIMEOUT_MS = 280_000;
/** Rows of a long read taken at a time. */
const LONG_SELECT_BATCH = 1_000;
const JSON_RESULTS = 'application/sparql-results+json';

/** What the adapter lends a read: its endpoint, and its admission of a read, with the admitted signal. */
export interface BlazegraphSelectRequest {
  readonly url: string;
  readonly sparql: string;
  readonly admit: <T>(send: (admitted: AbortSignal) => Promise<T>) => Promise<T>;
  readonly signal?: AbortSignal;
}

/**
 * Send the SELECT and wait for the store's answer to begin; the rows are read through the returned stream. With
 * `deadlineMs`, the slot goes back once the request is sent, and the read ends with a store timeout when it has not
 * ended that long after.
 */
export async function openBlazegraphSelectStream(request: BlazegraphSelectRequest, deadlineMs?: number): Promise<SelectRowStream> {
  const { url, id } = blazegraphUpdateRequest(request.url);
  const controller = new AbortController();
  const stop = () => controller.abort(request.signal?.reason);
  request.signal?.addEventListener('abort', stop, { once: true });
  const asked = performance.now();
  /** When the request went out; until then there is nothing to cancel. */
  let sent: number | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const settle = () => {
    settled = true;
    clearTimeout(deadline);
    request.signal?.removeEventListener('abort', stop);
  };
  const cancel = async (): Promise<StoreUpdateCancel | undefined> => {
    if (settled) return undefined;
    settle();
    controller.abort();
    return sent === undefined ? undefined : cancelBlazegraphUpdate(request.url, id);
  };
  const fail = async (error: unknown): Promise<never> => {
    const ranMs = sent === undefined ? undefined : Math.round(performance.now() - sent);
    const cancelled = await cancel();
    // The scheduler notes a request that fails while it holds its slot; this one gave it back (`../store-request-failure.ts`).
    if (deadlineMs !== undefined && sent !== undefined) {
      noteStoreRequestFailure(error, { storeOperation: 'query', queuedMs: Math.round(sent - asked), ranMs, queryId: id, cancel: cancelled });
    }
    throw error;
  };
  const send = async (): Promise<Response> => {
    sent = performance.now();
    const answer = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': SPARQL_QUERY_CONTENT_TYPE, Accept: JSON_RESULTS,
        'X-BIGDATA-MAX-QUERY-MILLIS': String(deadlineMs === undefined ? STREAM_SERVER_DEADLINE_MS : deadlineMs + SERVER_DEADLINE_SLACK_MS),
      },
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
  };
  let response: Response;
  try {
    const { answer } = await request.admit(async (admitted) => {
      if (deadlineMs !== undefined) {
        deadline = setTimeout(() => controller.abort(timedOut(deadlineMs)), deadlineMs);
        deadline.unref();
        const answer = send();
        // It is awaited below, unless the admission itself fails first.
        answer.catch(() => undefined);
        return { answer };
      }
      // Until the store answers, the admission's own deadline and abort stop the request; after it, only the reader.
      const unadmitted = () => controller.abort(admitted.reason);
      admitted.addEventListener('abort', unadmitted, { once: true });
      try {
        return { answer: await send() };
      } finally {
        admitted.removeEventListener('abort', unadmitted);
      }
    });
    response = await answer;
  } catch (error) {
    return fail(error);
  }
  return {
    async read(batchSize, consume) {
      try {
        const rows = await streamSparqlJsonSelectRows(response, batchSize, consume);
        settle();
        return rows;
      } catch (error) {
        return fail(error);
      }
    },
    cancel: async () => { await cancel(); },
  };
}

function timedOut(timeoutMs: number): StoreOperationTimeoutError {
  return new StoreOperationTimeoutError({ backend: 'blazegraph', operation: 'query', timeoutMs, outcome: 'indeterminate' });
}

/** One SELECT that may take minutes before it answers, read whole, within {@link LONG_SELECT_TIMEOUT_MS} or the store's own timeout, whichever is longer. */
export async function readBlazegraphLongSelect(request: BlazegraphSelectRequest, storeTimeoutMs: number): Promise<SelectResult> {
  const stream = await openBlazegraphSelectStream(request, Math.max(LONG_SELECT_TIMEOUT_MS, storeTimeoutMs));
  const bindings: Array<Record<string, string>> = [];
  await stream.read(LONG_SELECT_BATCH, async (rows) => { bindings.push(...rows); });
  return { type: 'bindings', bindings };
}
