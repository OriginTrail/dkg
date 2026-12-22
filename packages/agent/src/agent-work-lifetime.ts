// SPDX-License-Identifier: Apache-2.0

import { activePhysicalOwner, withPhysicalWork } from '@origintrail-official/dkg-core';
import { PhysicalWork } from './physical-work.js';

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

  /** Nested refreshes drain their own dependencies under this lifetime.
   * A standalone exact fetch registers its root and children here directly. */
  start<T>(run: () => Promise<T>): Promise<T> {
    const owner = activePhysicalOwner() ?? this.track;
    const root = withPhysicalWork(owner, run);
    owner(root);
    return root;
  }

  readonly track = this.registry.track;
  drain(): Promise<void> { return this.registry.drain(); }
}
