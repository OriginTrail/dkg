// SPDX-License-Identifier: Apache-2.0

/**
 * What a VM reconcile pass makes of a chain read that the node's own RPC
 * admission refused.
 *
 * The transport marks a read whose attempt never left the process: its
 * deadline ran out while it waited for local admission, or the admission
 * queue was full. That attempt asked no endpoint and no contract, so the
 * refusal says nothing about the graph, and it ends on its own once the
 * node's other reads have drained (after a start, above all). A pass that
 * ends on such a read leaves its
 * graph waiting to be asked again shortly instead of waiting for the periodic
 * sweep. So does a slice that went on without one, when asking again repeats
 * nothing the slice did (see {@link VmReconcileRefusedSliceReads}).
 *
 * Asking again is bounded twice. The wait asks one graph at a time and
 * nothing for one delay after a refused attempt, so the node starts at most
 * one such pass per delay however many graphs wait. And a graph is asked
 * again only inside a window that opens with its first refused pass: when
 * its passes are still refused after it, the sweep retries the graph as
 * before, until one of its passes succeeds without meeting a refused read.
 *
 * Only the local refusal qualifies. A read that every endpoint failed or
 * throttled was sent, and asking again within seconds repeats it against the
 * endpoints that just refused it. An answer from the chain is an answer.
 */

import { isRpcRequestGovernorQueueFullError } from '@origintrail-official/dkg-chain';

/** Whether the node's own RPC admission refused the read, so it was never sent. */
export function isLocalRpcRefusal(error: unknown): boolean {
  return isRpcRequestGovernorQueueFullError(error);
}

function refusalMessage(refusal: unknown): string {
  return refusal instanceof Error ? refusal.message : String(refusal);
}

/**
 * An automatic pass ended on a refused read and its graph was left waiting to
 * be asked again. The refusal is the `cause` and gives the message. Reconcile
 * scheduling tells the pass apart by class: it was reported where the graph
 * was parked, and it does not wait for the periodic sweep.
 */
export class VmReconcileLocalRpcRefusalError extends Error {
  constructor(refusal: unknown) {
    super(refusalMessage(refusal), { cause: refusal });
    this.name = 'VmReconcileLocalRpcRefusalError';
  }
}

export type VmReadRefusal = {
  readonly reason: { code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' };
  readonly confirmedVm: boolean;
  readonly ual?: string;
};
export type VmRecoveryObservation = {
  readonly refusal?: VmReadRefusal;
  readonly committed: boolean;
};

/** Capture observations locally while concurrent ordinal checks are running.
 * The caller settles these in ordinal order after its currency check. */
export async function observeVmRead<T>(
  read: (record: (error: unknown, confirmedVm: boolean, ual?: string) => void) => Promise<T>,
) {
  let refusal: VmReadRefusal | undefined;
  const outcome = await read((reason, confirmedVm, ual) => {
    if (isRpcRequestGovernorQueueFullError(reason)) refusal = { reason, confirmedVm, ual };
  });
  return { outcome, refusal };
}

/**
 * The reads of one slice that failed where the pass goes on without them: the
 * head block, and the reads that resolve one ordinal.
 *
 * Such a slice is asked again shortly only when asking again repeats little of
 * what the slice did. That is so when it settled nothing: it had no head
 * block, or every ordinal it visited met a refused read. When that read was
 * the check of the binding, the next pass resolves the ordinals of this one
 * slice again. And it is so when the ordinals with a refused read are all that
 * is still outstanding for the graph. Otherwise the next pass reads again what
 * this one resolved and left pending for reasons of its own, and that is the
 * periodic sweep's work, not the retry of a read that was not sent.
 */
export class VmReconcileRefusedSliceReads {
  #headBlock: unknown;
  #sawLocalRefusal = false;
  readonly #ordinals = new Map<number, unknown>();

  /** The head-block read failed with `error`. */
  headBlockFailed(error: unknown): void {
    if (isLocalRpcRefusal(error)) this.#headBlock = error;
  }

  /** The final local check supersedes any earlier observation for that ordinal. */
  afterRecovery(ordinal: number, observation: VmRecoveryObservation): void {
    this.#ordinals.delete(ordinal);
    const { refusal, committed } = observation;
    if (!refusal) return;
    this.#sawLocalRefusal = true;
    if (refusal.confirmedVm || committed) this.#ordinals.set(ordinal, refusal.reason);
  }

  /** During the scan no recovery has been attempted yet. */
  ordinalFailed(error: unknown, ordinal: number): void {
    if (!isLocalRpcRefusal(error)) return;
    this.#sawLocalRefusal = true;
    if (!this.#ordinals.has(ordinal)) this.#ordinals.set(ordinal, error);
  }

  /** Whether the slice met a refused read at all, asked again for or not. */
  get met(): boolean {
    return this.#headBlock !== undefined || this.#sawLocalRefusal;
  }

  /**
   * The refusal to ask again for, or undefined when the slice is not asked
   * again. `visited` is how many ordinals the slice went through, and
   * `outstanding` how many the graph still has to reconcile after it.
   */
  askAgainFor(slice: { readonly visited: number; readonly outstanding: number }): unknown {
    if (this.#headBlock !== undefined) return this.#headBlock;
    // With no ordinal refused there is no refusal to return either way.
    return this.#ordinals.size === slice.visited || this.#ordinals.size === slice.outstanding
      ? this.#ordinals.values().next().value
      : undefined;
  }
}

/**
 * Leave a graph waiting after a pass that met `refusal`, and say so. True
 * when the graph will be asked again shortly. False, with nothing done, for
 * anything but a local refusal, for an operator's request, and when `defer`
 * did not take the graph: the pass then ends as it always did.
 */
export function askVmReconcileAgainAfterLocalRpcRefusal(input: {
  readonly contextGraphId: string;
  readonly refusal: unknown;
  /** A live or periodic pass. An operator's request gets its result as it is. */
  readonly automatic: boolean;
  /** Park the graph: `VmReconcileSchedulingRuntime.deferForLocalRpcRefusal`. */
  readonly defer: () => 'parked' | 'again' | undefined;
  readonly log: (level: 'info' | 'debug', message: string) => void;
}): boolean {
  if (!input.automatic || !isLocalRpcRefusal(input.refusal)) return false;
  const waiting = input.defer();
  if (waiting === undefined) return false;
  // Said where an operator sees it when the graph starts waiting, and when a
  // pass from elsewhere finds it still refused. The wait's own repeats stay
  // at debug.
  input.log(
    waiting === 'parked' ? 'info' : 'debug',
    `VM reconcile for "${input.contextGraphId}" is waiting for local RPC admission; `
      + `asking again shortly: ${refusalMessage(input.refusal)}`,
  );
  return true;
}
