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
 * The count that ends such a copy can take minutes before it answers
 * ({@link readBlazegraphLongSelect}). It gives its slot back once it is sent,
 * and has a deadline of its own: background work has one slot, which on a node
 * with two or three CPUs all work but acknowledgements shares, and a write
 * that waits longer for it than the store queue allows fails.
 *
 * The request carries a `queryId`. A reader that stops early, or a read that
 * fails, closes the response and asks the store to cancel the query by it, as
 * an abandoned update is cancelled (`./blazegraph-update-cancel.ts`). Blazegraph
 * can still run a count to its end after that; no other request waits for it.
 */

import { readResponseTextBounded } from '../http-response-limit.js';
import type { SelectRowStream } from '../read-graph/adapter-contract.js';
import { decodeSparqlJsonQueryResult } from '../sparql-json-query-result.js';
import { streamSparqlJsonSelectRows } from '../sparql-json-select-stream.js';
import { StoreOperationTimeoutError } from '../store-operation-timeout.js';
import { StoreReadHttpResponseError } from '../store-read-transport-failure.js';
import { noteStoreRequestFailure, type StoreUpdateCancel } from '../store-request-failure.js';
import type { SelectResult } from '../triple-store.js';
import { blazegraphUpdateRequest, cancelBlazegraphUpdate } from './blazegraph-update-cancel.js';
import { SPARQL_QUERY_CONTENT_TYPE } from './sparql-content-types.js';
import { readSparqlResponseText } from './sparql-response-policy.js';

/** The server's bound on one streamed read: far past any copy, it stops only a read whose client is gone. */
const STREAM_SERVER_DEADLINE_MS = 6 * 60 * 60 * 1000;
/** The time a long read may take from when it is sent: short of the five minutes in which Node's fetch wants an answer to begin. */
export const LONG_SELECT_TIMEOUT_MS = 280_000;
/** The server's bound on a long read, past its own deadline: it too stops only a read whose client is gone. */
const LONG_SELECT_SERVER_DEADLINE_MS = LONG_SELECT_TIMEOUT_MS + 5_000;
const JSON_RESULTS = 'application/sparql-results+json';

/** What the adapter lends a read: its endpoint, and its admission of a read, whose slot is held until what it runs returns. */
export interface BlazegraphSelectRequest {
  readonly url: string;
  readonly sparql: string;
  readonly admit: <T>(send: (admitted: AbortSignal) => Promise<T>) => Promise<T>;
  readonly signal?: AbortSignal;
  /** The most bytes of the answer's body to read: a longer one fails the read. */
  readonly maxResponseBytes?: number;
}

/** One SELECT on its way to the store: it ends with its rows read, or with the caller's abort, {@link abort} or {@link cancel}. */
class BlazegraphSelect {
  private readonly endpoint: { readonly url: string; readonly id: string };
  private readonly controller = new AbortController();
  private readonly stop = () => this.abort(this.request.signal?.reason);
  private settled = false;
  /** When the request went out; until then the store has nothing to cancel. */
  private sentAt: number | undefined;

  constructor(private readonly request: BlazegraphSelectRequest, private readonly serverDeadlineMs: number) {
    this.endpoint = blazegraphUpdateRequest(request.url);
    request.signal?.addEventListener('abort', this.stop, { once: true });
  }

  /** The ID the store knows the query by, and when it was sent. */
  get sent(): { readonly queryId: string; readonly at: number } | undefined {
    return this.sentAt === undefined ? undefined : { queryId: this.endpoint.id, at: this.sentAt };
  }

  abort(reason: unknown): void {
    this.controller.abort(reason);
  }

  /** Send the SELECT, and wait for the store's answer to begin. */
  async send(): Promise<Response> {
    this.sentAt = performance.now();
    const answer = await fetch(this.endpoint.url, {
      method: 'POST',
      headers: { 'Content-Type': SPARQL_QUERY_CONTENT_TYPE, Accept: JSON_RESULTS, 'X-BIGDATA-MAX-QUERY-MILLIS': String(this.serverDeadlineMs) },
      body: this.request.sparql,
      signal: this.controller.signal,
    });
    if (!answer.ok) {
      const text = await readResponseTextBounded(answer, 64 * 1024).catch(() => '');
      // What ended the read is the failure, not the status of an answer that never came whole.
      this.controller.signal.throwIfAborted();
      throw new StoreReadHttpResponseError(answer.status, `Blazegraph streamed query failed (${answer.status}): ${text.slice(0, 300)}`);
    }
    if (!(answer.headers.get('content-type') ?? '').toLowerCase().includes('json')) {
      await answer.body?.cancel();
      throw new Error(`Blazegraph answered a streamed query with ${answer.headers.get('content-type') ?? 'no content type'}, not ${JSON_RESULTS}`);
    }
    return answer;
  }

  /** Read the answer to its end, a batch of rows at a time. */
  async read(answer: Response, batchSize: number, consume: (rows: Array<Record<string, string>>) => Promise<void>): Promise<number> {
    const rows = await streamSparqlJsonSelectRows(answer, batchSize, consume, this.request.maxResponseBytes);
    this.settle();
    return rows;
  }

  /** Read the answer to its end, whole. */
  async readWhole(answer: Response): Promise<string> {
    const text = await readSparqlResponseText(answer, { maxResponseBytes: this.request.maxResponseBytes, operation: 'query' });
    this.settle();
    return text;
  }

  /** Stop the read, and ask the store to cancel the query. Nothing once the rows are all read. */
  async cancel(): Promise<StoreUpdateCancel | undefined> {
    if (this.settled) return undefined;
    this.settle();
    this.controller.abort();
    return this.sentAt === undefined ? undefined : cancelBlazegraphUpdate(this.request.url, this.endpoint.id);
  }

  private settle(): void {
    this.settled = true;
    this.request.signal?.removeEventListener('abort', this.stop);
  }
}

/** Send the SELECT, its slot held until the store's answer begins; the rows are read through the returned stream. */
export async function openBlazegraphSelectStream(request: BlazegraphSelectRequest): Promise<SelectRowStream> {
  const select = new BlazegraphSelect(request, STREAM_SERVER_DEADLINE_MS);
  const orCancel = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } catch (error) {
      await select.cancel();
      throw error;
    }
  };
  const answer = await orCancel(request.admit(async (admitted) => {
    // Until the store answers, the admission's own deadline and abort stop the request; after it, only the reader.
    const unadmitted = () => select.abort(admitted.reason);
    admitted.addEventListener('abort', unadmitted, { once: true });
    try {
      return await select.send();
    } finally {
      admitted.removeEventListener('abort', unadmitted);
    }
  }));
  return {
    read: (batchSize, consume) => orCancel(select.read(answer, batchSize, consume)),
    cancel: async () => { await select.cancel(); },
  };
}

/**
 * One SELECT that may take minutes before it answers, read whole. Its slot goes back once it is sent.
 * A timer requests cancellation after {@link LONG_SELECT_TIMEOUT_MS}. If a delayed timer loses the race
 * to a complete response, the count is still usable. The builder checks ownership before publishing.
 */
export async function readBlazegraphLongSelect(request: BlazegraphSelectRequest): Promise<SelectResult> {
  const select = new BlazegraphSelect(request, LONG_SELECT_SERVER_DEADLINE_MS);
  const asked = performance.now();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const { answer } = await request.admit(async () => {
      deadline = setTimeout(() => select.abort(new StoreOperationTimeoutError({
        backend: 'blazegraph', operation: 'query', timeoutMs: LONG_SELECT_TIMEOUT_MS, outcome: 'indeterminate',
      })), LONG_SELECT_TIMEOUT_MS);
      deadline.unref();
      const answer = select.send();
      // It is awaited below, without the slot, unless the admission itself fails first.
      answer.catch(() => undefined);
      return { answer };
    });
    return decodeSparqlJsonQueryResult(await select.readWhole(await answer), 'select') as SelectResult;
  } catch (error) {
    const { sent } = select;
    const ranMs = sent && Math.round(performance.now() - sent.at);
    const cancel = await select.cancel();
    // The scheduler notes a request that fails while it holds its slot; this one gave it back (`../store-request-failure.ts`).
    if (sent) noteStoreRequestFailure(error, { storeOperation: 'query', queuedMs: Math.round(sent.at - asked), ranMs, queryId: sent.queryId, cancel });
    throw error;
  } finally {
    clearTimeout(deadline);
  }
}
