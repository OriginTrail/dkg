// SPDX-License-Identifier: Apache-2.0

import { createOperationContext, type Logger } from '@origintrail-official/dkg-core';

/** A batch that took this long, with the time its graphs waited for it, is written at info level. */
export const RESPONSIBILITY_BATCH_INFO_MS = 1_000;

/**
 * Where the time of the scheduled responsibility batches goes: how long the
 * first graph waited for its batch, how long the batch read the authority
 * index of the chain, and the rest, which is the node's own store and the
 * selections. One line per batch.
 */
export class ResponsibilityBatchTiming {
  #queuedSince: number | undefined;

  /** A graph waits for the next batch from now on. */
  queued(): void {
    this.#queuedSince ??= Date.now();
  }

  /** A batch takes every graph that waits. */
  take(graphs: number, log: Pick<Logger, 'info' | 'debug'>): ResponsibilityBatchRun {
    const startedAt = Date.now();
    const queuedMs = startedAt - (this.#queuedSince ?? startedAt);
    this.#queuedSince = undefined;
    return new ResponsibilityBatchRun(graphs, queuedMs, startedAt, log);
  }
}

export class ResponsibilityBatchRun {
  #chainMs = 0;
  #written = false;

  constructor(
    private readonly graphs: number,
    private readonly queuedMs: number,
    private readonly startedAt: number,
    private readonly log: Pick<Logger, 'info' | 'debug'>,
  ) {}

  async chain<T>(read: Promise<T>): Promise<T> {
    const startedAt = Date.now();
    try {
      return await read;
    } finally {
      this.#chainMs += Date.now() - startedAt;
    }
  }

  /** The batch has ended, or pauses before a retry. Writes its line the first time only. */
  end(): void {
    if (this.#written) return;
    this.#written = true;
    const batchMs = Date.now() - this.startedAt;
    this.log[this.queuedMs + batchMs >= RESPONSIBILITY_BATCH_INFO_MS ? 'info' : 'debug'](
      createOperationContext('system'),
      `RFC-64 responsibility batch: graphs=${this.graphs} queued=${this.queuedMs}ms `
      + `chain=${this.#chainMs}ms store=${batchMs - this.#chainMs}ms`,
    );
  }
}
