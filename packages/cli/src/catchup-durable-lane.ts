// SPDX-License-Identifier: Apache-2.0

// Who carries a catch-up job's durable (VM) plane for a graph: the agent's
// legacy durable lane, or the graph's RFC-64 catalog receiver. The host bridge
// asks the agent; the worker keeps the answers of one run.

import type { DurableSyncCounters, DurableSyncResult } from '@origintrail-official/dkg-agent';
import type { CatchupPlaneNotAttempted } from './catchup-runner.js';

/**
 * A requested plane that no peer was asked for, because this node does not
 * run it through catch-up. Absent for a plane that ran, or that the walk
 * skipped as already proven.
 *
 * `durable: 'catalog-owned'`: the graph's active RFC-64 catalog receiver owns
 * its VM here, including when legacy sync is disabled. The host declined every request
 * of the run and no peer ran it. The catalog delivers the VM on its own. The
 * run holds no evidence about the VM either way, and nothing marks the plane
 * verified from it.
 */
export interface CatchupPlanesNotAttempted {
  readonly durable?: 'catalog-owned' | 'disabled';
}

/**
 * Ask the agent for its canonical durable-lane decision. The compatibility
 * fallback below is only for an older agent that does not expose this method.
 */
export async function legacyDurableSyncAllowed(agent: any, contextGraphId: string): Promise<boolean> {
  if (typeof agent.canUseLegacyDurableSyncForContextGraphV1 === 'function') {
    return agent.canUseLegacyDurableSyncForContextGraphV1(contextGraphId);
  }
  if (typeof agent.resolveRfc64CatalogReceiverAuthorityV1 !== 'function'
    || agent.resolveRfc64CatalogReceiverAuthorityV1(contextGraphId).legacySyncAllowed) return true;
  // An approved private member can use the legacy member lane for root SWM
  // while RFC-64 has no private receiver authority. Its finalized VM must be
  // allowed through the same member proof; otherwise catch-up permanently
  // leaves the durable plane unverified even when the curator can serve it.
  return typeof agent.rfc64PrivateRootSwmOnLegacyLaneV1 === 'function'
    && await agent.rfc64PrivateRootSwmOnLegacyLaneV1(contextGraphId) === true;
}

/**
 * Whether the graph's VM belongs to its RFC-64 catalog receiver on this node
 * now: the agent refuses the legacy durable lane for it, and catalog authority
 * governs its transport (`isRfc64CatalogTransportAuthorityActiveV1`). The lane
 * is also refused while that authority is still resolving, blocked or
 * inactive, and then nothing delivers the VM; that is not this.
 */
export async function catalogOwnsDurablePlane(agent: any, contextGraphId: string): Promise<boolean> {
  return typeof agent.isRfc64CatalogTransportAuthorityActiveV1 === 'function'
    && agent.isRfc64CatalogTransportAuthorityActiveV1(contextGraphId) === true
    && !(await legacyDurableSyncAllowed(agent, contextGraphId));
}

/** One durable answer across the Worker RPC: a peer's result, or the host's refusal. */
export type CatchupDurableResult = DurableSyncCounters & { complete: boolean };
export type DurableReply = CatchupDurableResult | CatchupPlaneNotAttempted;

/** Convert the public zero-counter sentinel to the host's tagged RPC refusal before cloning. */
export function durableWorkerReply(result: DurableSyncResult): DurableReply {
  const { notAttempted, ...answer } = result;
  if (!notAttempted) return answer;
  return { kind: 'catchup-plane-not-attempted',
    reason: notAttempted === true ? 'durable-skipped' : notAttempted };
}

/** The host's refusal of a durable request (`isCatchupPlaneNotAttempted`). */
function isRefusal(answer: DurableReply): answer is CatchupPlaneNotAttempted {
  return 'kind' in answer && answer.kind === 'catchup-plane-not-attempted';
}

/**
 * The host's answers to one run's durable requests. The run reports its VM
 * plane as the catalog's only when no peer ran the plane (a failed attempt
 * ran it), the host reported a disabled or catalog-authoritative lane,
 * and the host confirms ownership once the walk is over.
 */
export class CatchupDurableRequests {
  #refusedAsCatalogAuthoritative = 0;
  #disabled = false;
  #skipped = false;

  #attempted = 0;

  /** Peers whose durable request is open, and peers whose request ran. */
  readonly #open = new Set<string>();

  readonly #ran = new Set<string>();

  /**
   * Ask one peer and {@link record} its answer, noting what the walk needs
   * before it leaves a peer still answering (`catchup-straggler-settle.ts`).
   */
  async ask(peerId: string, send: () => Promise<DurableReply>): Promise<DurableReply> {
    this.#open.add(peerId);
    try {
      const answer = this.record(await send());
      if (!isRefusal(answer)) this.#ran.add(peerId);
      return answer;
    } finally {
      this.#open.delete(peerId);
    }
  }

  /** The peer has no durable request open and none that ran: its round adds nothing durable. */
  holdsNoDurableAnswer(peerId: string): boolean {
    return !this.#open.has(peerId) && !this.#ran.has(peerId);
  }

  /**
   * Count one answer. A refusal is returned as it came. A peer's result may
   * arrive without `verifiedPrivateOnlyResponses` (the RPC is structured-cloned
   * from the host, which proves nothing about the shape), so it is set to a
   * number here and accumulation never has to guard it.
   */
  record(reply: DurableReply): DurableReply {
    if (isRefusal(reply)) {
      if (reply.reason === 'durable-disabled') this.#disabled = true;
      if (reply.reason === 'durable-skipped') this.#skipped = true;
      if (reply.reason === 'catalog-authoritative') this.#refusedAsCatalogAuthoritative += 1;
      return reply;
    }
    this.#attempted += 1;
    return { ...reply, verifiedPrivateOnlyResponses: reply.verifiedPrivateOnlyResponses ?? 0 };
  }

  /**
   * The run's `planesNotAttempted`, as properties to spread into its result.
   * `catalogOwns` is asked once, after the walk, and only for such a run: on
   * a first subscribe the refusal can come before the graph's RFC-64
   * authority is in place. A host that cannot answer leaves the plane
   * required.
   */
  async report(
    catalogOwns: () => Promise<unknown>,
  ): Promise<{ planesNotAttempted?: CatchupPlanesNotAttempted }> {
    if (this.#attempted > 0) return {};
    if ((this.#refusedAsCatalogAuthoritative > 0 || this.#disabled)
      && await catalogOwns().then(answer => answer === true, () => false)) {
      return { planesNotAttempted: { durable: 'catalog-owned' } };
    }
    return this.#disabled && !this.#skipped && !this.#refusedAsCatalogAuthoritative
      ? { planesNotAttempted: { durable: 'disabled' } } : {};
  }
}
