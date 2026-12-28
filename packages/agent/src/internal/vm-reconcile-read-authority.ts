// SPDX-License-Identifier: Apache-2.0

/**
 * What a VM reconcile pass makes of a read-authority check that was not
 * allowed.
 *
 * A denial closes the pass, and so does an authority source that answered
 * "unknown". A chain read that was never answered is different: the node's own
 * RPC budget did not admit it, or the endpoint did not reply in time. That
 * says nothing about the graph, and the same question may be answered a
 * moment later, so the pass is told apart and its graph can be asked again
 * without waiting for the periodic sweep.
 */

import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import type {
  ContextGraphReadAuthorityDecision,
  UnavailableContextGraphReadAuthorityDecision,
} from '../context-graph-read-authority.js';
import { ContextGraphNotFoundError } from '../dkg-agent-types.js';
import type { ContextGraphAuthorityReadMode } from '../registered-context-graph-authority.js';
import { isUnansweredChainReadAuthorityDecision } from './context-graph-authority/unanswered-authority-read.js';

/** Whether the decision is "no answer from the chain" rather than a refusal. */
export function isUnansweredVmReconcileReadAuthority(
  decision: ContextGraphReadAuthorityDecision | undefined,
): decision is UnavailableContextGraphReadAuthorityDecision {
  return isUnansweredChainReadAuthorityDecision(decision);
}

/**
 * The pass could not confirm read authority because the chain read behind the
 * check got no answer. To a caller it is the refusal it always was, a
 * {@link ContextGraphNotFoundError} with the same message; reconcile
 * scheduling tells it apart by class.
 */
export class VmReconcileReadAuthorityUnansweredError extends ContextGraphNotFoundError {
  /** `source/reason/dependency` of the unanswered decision, for the node's log. */
  readonly readAuthority: string;

  constructor(
    contextGraphId: string,
    decision: Pick<UnavailableContextGraphReadAuthorityDecision, 'source' | 'reason' | 'dependency'>,
  ) {
    super(contextGraphId);
    this.readAuthority = `${decision.source}/${decision.reason}/${decision.dependency}`;
  }
}

export interface VmReconcileReadAuthority {
  readonly allowed: boolean;
  /** The decision behind the answer. Absent when the host reports none. */
  readonly decision?: ContextGraphReadAuthorityDecision;
}

/** One read of the pass's authority, by default against the chain's current state. */
export type VmReconcileReadAuthorityRead = (options: {
  readonly authorityReadMode?: ContextGraphAuthorityReadMode;
  readonly onReadAuthorityDecision: (decision: ContextGraphReadAuthorityDecision) => void;
}) => Promise<boolean>;

/**
 * Whether a pass may read its graph.
 *
 * The node's own index of the chain may allow it, as for the other read-only
 * sync gates. A pass hands nothing to anyone, the peers it fetches from check
 * the member themselves, and a member removed a moment ago is refused once the
 * index has seen the removal. While a graph lacks assets its passes follow each
 * other within seconds, and each asked the chain for the same answer.
 *
 * A no from that read is not final: the read against the chain's current state
 * decides, as it did alone before. A refusal leaves the graph to the periodic
 * sweep and holds its live nudges until then, and a member added a moment ago
 * may not be in the index yet. A read that the chain did not answer is no
 * refusal, and is not asked again here. Nor is a second question asked for a
 * pass that has ended (`signal`); `read` ends its own reads with the pass.
 */
export async function resolveVmReconcileReadAuthority(
  chain: Pick<ChainAdapter, 'contextGraphAuthorityIndexRevisionReader'>,
  read: VmReconcileReadAuthorityRead,
  signal?: AbortSignal,
): Promise<VmReconcileReadAuthority> {
  const ask = async (authorityReadMode?: ContextGraphAuthorityReadMode): Promise<VmReconcileReadAuthority> => {
    let decision: ContextGraphReadAuthorityDecision | undefined;
    const allowed = await read({
      ...(authorityReadMode === undefined ? {} : { authorityReadMode }),
      onReadAuthorityDecision: (reported) => { decision = reported; },
    });
    return { allowed, ...(decision === undefined ? {} : { decision }) };
  };
  // Without an index to ask, that mode is the live read below.
  if (chain.contextGraphAuthorityIndexRevisionReader?.readContextGraphAuthorityIndexSnapshots !== undefined) {
    const indexed = await ask('finalized-index-or-live');
    if (
      indexed.allowed
      || signal?.aborted
      || isUnansweredVmReconcileReadAuthority(indexed.decision)
    ) return indexed;
  }
  return ask();
}
