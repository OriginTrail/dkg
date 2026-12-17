// SPDX-License-Identifier: Apache-2.0

/**
 * Where a read-graph job was when it failed, for an operator: the step, the
 * batch it was sending, what the store noted about the request that failed
 * (`../store-request-failure.ts`), and the earlier failures the job went on
 * from. A job moves its trace on as it goes (`./rebuild.ts`); the failure
 * that ends it is kept beside its error, which reaches the caller as it was,
 * and the builder's warning reads it (`./builder.ts`). Nothing here changes
 * what a job does.
 */

import { storeRequestFailureOf, type StoreRequestFailure, type StoreUpdateCancel } from '../store-request-failure.js';

/** The steps of a job, in the order a build takes them. */
export type ReadGraphBuildStep =
  | 'registry refresh'
  | 'state transition'
  | 'progress record'
  | 'drop'
  | 'member listing'
  | 'copy of constant graphs'
  | 'copy of listed graphs'
  | 'member window'
  | 'publish';

/** What a step was sending, as far as it is known. */
export interface ReadGraphBuildBatch {
  /**
   * The change of the row (`create`, `mark-dirty`, `start-rebuild`, `reset`, …) or its `read`, the `read` or `write`
   * of a record of progress, or the count after the last window of a streamed copy.
   */
  readonly action?: string;
  /** The member graphs of a copy batch. */
  readonly graphs?: number;
  /** The triples counted for a copy before it was sent. */
  readonly triples?: number;
  /** The most triples a drop batch removes. */
  readonly limit?: number;
  /** A member graph that holds more triples than one copy may move. */
  readonly graph?: string;
  /** The window of that graph, from 1, and the triples of the graph before it. */
  readonly window?: { readonly number: number; readonly from: number };
  /** The send of a batch, from 1, and the most it gets. */
  readonly send?: readonly [number, number];
}

/** A failure the job went on from: a timeout whose batch went again, or a record of progress that did not land. */
export interface ReadGraphPassedFailure {
  readonly step: ReadGraphBuildStep;
  readonly action?: string;
  readonly request?: StoreRequestFailure;
}

export interface ReadGraphBuildFailure {
  readonly step: ReadGraphBuildStep;
  readonly batch?: ReadGraphBuildBatch;
  readonly request?: StoreRequestFailure;
  /** The last few failures the job went on from, and how many there were. */
  readonly earlier: readonly ReadGraphPassedFailure[];
  readonly earlierCount: number;
}

/** The failures the job went on from that a failure keeps: the last few, so that its warning stays short. */
const EARLIER_KEPT = 3;

const FAILURES = new WeakMap<object, ReadGraphBuildFailure>();

/** Where one job is. */
export class ReadGraphBuildTrace {
  #step: ReadGraphBuildStep | undefined;
  #batch: ReadGraphBuildBatch | undefined;
  readonly #earlier: ReadGraphPassedFailure[] = [];
  #earlierCount = 0;

  /** The job is at `step` now, sending `batch`. */
  at(step: ReadGraphBuildStep, batch?: ReadGraphBuildBatch): void {
    this.#step = step;
    this.#batch = batch;
  }

  /** More of what the batch at hand holds. */
  more(batch: ReadGraphBuildBatch): void {
    this.#batch = { ...this.#batch, ...batch };
  }

  /** The job goes on from a failure of the step it is at. */
  passed(error: unknown): void {
    if (this.#step === undefined) return;
    this.#earlierCount += 1;
    const action = this.#batch?.action === undefined ? {} : { action: this.#batch.action };
    this.#earlier.push(withRequest({ step: this.#step, ...action }, error));
    if (this.#earlier.length > EARLIER_KEPT) this.#earlier.shift();
  }

  /** Keep where the job was beside the error that ends it, in place of an earlier job's that ended with the same error. Returns the error. */
  failed(error: unknown): unknown {
    if (this.#step === undefined || typeof error !== 'object' || error === null) return error;
    const batch = this.#batch === undefined ? {} : { batch: this.#batch };
    FAILURES.set(error, withRequest({ step: this.#step, ...batch, earlier: [...this.#earlier], earlierCount: this.#earlierCount }, error));
    return error;
  }
}

/** Where the job that failed with `error` was. */
export function readGraphBuildFailureOf(error: unknown): ReadGraphBuildFailure | undefined {
  return typeof error === 'object' && error !== null ? FAILURES.get(error) : undefined;
}

/**
 * Where a job failed, as the end of its warning: ` (step: …; batch: …; request: …; earlier: …)`, each part where it
 * is known. Empty for a failure that carries no place.
 */
export function describeReadGraphBuildFailure(failure: ReadGraphBuildFailure | undefined): string {
  if (failure === undefined) return '';
  const action = failure.batch?.action === undefined ? '' : ` (${failure.batch.action})`;
  const parts = [`step: ${failure.step}${action}`];
  const batch = failure.batch === undefined ? '' : describeBatch(failure.batch);
  if (batch !== '') parts.push(`batch: ${batch}`);
  const request = failure.request === undefined ? '' : describeRequest(failure.request);
  if (request !== '') parts.push(`request: ${request}`);
  if (failure.earlierCount > 0) {
    const last = failure.earlierCount > failure.earlier.length ? `, the last ${failure.earlier.length}` : '';
    parts.push(`earlier: ${failure.earlierCount} failure(s) the job went on from${last}: ${failure.earlier.map(describePassed).join(', ')}`);
  }
  return ` (${parts.join('; ')})`;
}

function describeBatch(batch: ReadGraphBuildBatch): string {
  const parts: string[] = [];
  if (batch.graph !== undefined) {
    const window = batch.window === undefined ? '' : `, window ${batch.window.number} after its first ${batch.window.from} triple(s)`;
    parts.push(`member graph ${batch.graph}${window}`);
  }
  if (batch.graphs !== undefined) parts.push(`${batch.graphs} member graph(s)`);
  if (batch.triples !== undefined) parts.push(`${batch.triples} triple(s) counted`);
  if (batch.limit !== undefined) parts.push(`at most ${batch.limit} triple(s)`);
  if (batch.send !== undefined) parts.push(`send ${batch.send[0]} of ${batch.send[1]}`);
  return parts.join(', ');
}

function describeRequest(request: StoreRequestFailure): string {
  const operation = request.storeOperation ?? 'request';
  const parts: string[] = [];
  if (request.ranMs !== undefined) {
    parts.push(`the ${operation} ran ${request.ranMs} ms${request.queuedMs === undefined ? '' : ` after ${request.queuedMs} ms in the node's store queue`}`);
  } else if (request.queuedMs !== undefined) {
    parts.push(`the ${operation} was not sent: it waited ${request.queuedMs} ms in the node's store queue`);
  }
  if (request.queryId !== undefined) parts.push(describeUpdate(request));
  return parts.join(', ');
}

function describePassed(passed: ReadGraphPassedFailure): string {
  const action = passed.action === undefined ? '' : ` (${passed.action})`;
  const update = passed.request?.queryId === undefined ? '' : ` [${describeUpdate(passed.request)}]`;
  return `${passed.step}${action}${update}`;
}

/** An update's `queryId`, and how its cancel went. */
function describeUpdate(request: StoreRequestFailure): string {
  return `queryId ${request.queryId}${request.cancel === undefined ? '' : `, ${describeCancel(request.cancel)}`}`;
}

function describeCancel(cancel: StoreUpdateCancel): string {
  if (cancel.outcome === 'answered') return `cancel sent and answered with HTTP ${cancel.status} after ${cancel.ms} ms`;
  if (cancel.outcome === 'unanswered') return `cancel sent, no answer within ${cancel.ms} ms`;
  return `cancel failed after ${cancel.ms} ms: ${cancel.reason}`;
}

function withRequest<T extends object>(failure: T, error: unknown): T & { readonly request?: StoreRequestFailure } {
  const request = storeRequestFailureOf(error);
  return request === undefined ? failure : { ...failure, request };
}
