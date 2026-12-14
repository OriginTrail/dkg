// SPDX-License-Identifier: Apache-2.0

// Who carries a catch-up job's durable (VM) plane for a graph: the agent's
// legacy durable lane, or the graph's RFC-64 catalog receiver. The host bridge
// asks the agent; the worker keeps the answers of one run.

import type { DKGAgent, DurableSyncResult } from '@origintrail-official/dkg-agent';
import type { CatchupPlaneNotAttempted } from './catchup-runner.js';

/**
 * A requested plane that no peer was asked for, because this node does not
 * run it through catch-up. Absent for a plane that ran, or that the walk
 * skipped as already proven.
 *
 * `durable: 'catalog-owned'`: the graph's active RFC-64 catalog receiver owns
 * its VM here, so the agent refused the legacy durable lane on every request
 * of the run and no peer ran it. The catalog delivers the VM on its own. The
 * run holds no evidence about the VM either way, and nothing marks the plane
 * verified from it.
 */
export interface CatchupPlanesNotAttempted {
  readonly durable?: 'catalog-owned';
}

/**
 * Whether the graph's VM belongs to its RFC-64 catalog receiver on this node
 * now: the agent refuses the legacy durable lane for it, and catalog authority
 * governs its transport (`isRfc64CatalogTransportAuthorityActiveV1`). The lane
 * is also refused while that authority is still resolving, blocked or
 * inactive, and then nothing delivers the VM; that is not this.
 */
export async function catalogOwnsDurablePlane(agent: {
  canUseLegacyDurableSyncForContextGraphV1: OmitThisParameter<DKGAgent['canUseLegacyDurableSyncForContextGraphV1']>;
  isRfc64CatalogTransportAuthorityActiveV1?: OmitThisParameter<DKGAgent['isRfc64CatalogTransportAuthorityActiveV1']>;
}, contextGraphId: string): Promise<boolean> {
  return typeof agent.isRfc64CatalogTransportAuthorityActiveV1 === 'function'
    && agent.isRfc64CatalogTransportAuthorityActiveV1(contextGraphId) === true
    && !(await agent.canUseLegacyDurableSyncForContextGraphV1(contextGraphId));
}

/** One durable answer across the Worker RPC: a peer's result, or the host's refusal. */
type DurableAnswer = DurableSyncResult | CatchupPlaneNotAttempted;

/** The host's refusal of a durable request (`isCatchupPlaneNotAttempted`). */
function isRefusal(answer: DurableAnswer): answer is CatchupPlaneNotAttempted {
  return 'kind' in answer && answer.kind === 'catchup-plane-not-attempted';
}

/**
 * The host's answers to one run's durable requests. The run reports its VM
 * plane as the catalog's only when no peer ran the plane (a failed attempt
 * ran it), the host refused its durable requests as catalog-authoritative,
 * and the host confirms ownership once the walk is over.
 */
export class CatchupDurableRequests {
  #refusedAsCatalogAuthoritative = 0;

  #attempted = 0;

  /**
   * Count one answer. A refusal is returned as it came. A peer's result may
   * arrive without `verifiedPrivateOnlyResponses` (the RPC is structured-cloned
   * from the host, which proves nothing about the shape), so it is set to a
   * number here and accumulation never has to guard it.
   */
  record(answer: DurableAnswer): DurableAnswer {
    if (isRefusal(answer)) {
      if (answer.reason === 'catalog-authoritative') this.#refusedAsCatalogAuthoritative += 1;
      return answer;
    }
    this.#attempted += 1;
    return { ...answer, verifiedPrivateOnlyResponses: answer.verifiedPrivateOnlyResponses ?? 0 };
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
    if (this.#refusedAsCatalogAuthoritative === 0 || this.#attempted > 0) return {};
    const owned = await catalogOwns().then((answer) => answer === true, () => false);
    return owned ? { planesNotAttempted: { durable: 'catalog-owned' } } : {};
  }
}
