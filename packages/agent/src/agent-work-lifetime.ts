// SPDX-License-Identifier: Apache-2.0

import { PhysicalWork, trackPhysical } from '@origintrail-official/dkg-core';

/** One node lifetime for asynchronous work shared across agent subsystems.
 * Cancellation fences callers; physical ownership remains until dependencies settle.
 * Reopening never makes a continuation captured before close current again. */
export class AgentWorkLifetime {
  private controller = new AbortController();
  private epoch = 0;
  private readonly registry = new PhysicalWork();

  /** Read-only diagnostics; tracking owns retirement of every physical run. */
  get physicalRuns(): ReadonlySet<Promise<unknown>> { return this.registry.runs; }

  get signal(): AbortSignal { return this.controller.signal; }
  get generation(): number { return this.epoch; }
  get closed(): boolean { return this.signal.aborted; }

  close(reason?: unknown): void {
    if (this.closed) return;
    this.epoch++;
    this.controller.abort(reason);
  }

  open(): void {
    if (this.closed) this.controller = new AbortController();
  }

  /** Shutdown and an enclosing refresh share one retirement, including
   * dependencies that outlive the operator's own wait. */
  start<T>(run: () => Promise<T>): Promise<T> {
    const { result, retirement } = PhysicalWork.start(run);
    this.track(retirement);
    trackPhysical(retirement);
    return result;
  }

  readonly track = this.registry.track;
  drain(): Promise<void> { return this.registry.drain(); }
}
