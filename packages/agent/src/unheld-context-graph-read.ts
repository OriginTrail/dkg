// SPDX-License-Identifier: Apache-2.0
import { validateContextGraphId } from '@origintrail-official/dkg-core';
import { holdsContextGraphGraphs } from './context-graph-held-graphs.js';
import { resolveGoverningContextGraph } from './context-graph-names.js';
import type { ContextGraphReadAuthorityDecision } from './context-graph-read-authority.js';
import type { DKGAgent } from './dkg-agent.js';

/** How a caller wants a refusal: the answer for no data, or an access error. */
export interface UnheldContextGraphReadOptions {
  accessDenied?: 'empty' | 'error';
  signal?: AbortSignal;
}

/**
 * The read authority to act on for a context graph this node may hold nothing
 * of: no subscription, local create, declaration or graph. Such an id is
 * refused as a caller who may not read it is refused, whatever the request.
 *
 * - The legacy fallback reads a context graph without a local policy as
 *   public. It is refused only when the store also holds neither the id's root
 *   graph nor a graph in its reserved partitions, so an undeclared id with data
 *   stays readable. A child context graph's graphs do not count.
 * - A name the chain proves unregistered, with no policy accepted for it.
 * - An authority read the chain cannot answer now, unless the caller asks for
 *   access errors: that caller keeps the retryable answer every other context
 *   graph gets meanwhile.
 *
 * Any other decision is returned as it is. A malformed id is never refused
 * here, so its answer cannot depend on the reads made for it.
 */
export async function denyUnheldContextGraphRead(
  agent: DKGAgent,
  contextGraphId: string,
  decision: ContextGraphReadAuthorityDecision,
  options: UnheldContextGraphReadOptions = {},
): Promise<ContextGraphReadAuthorityDecision> {
  const fallback = decision.outcome === 'allowed'
    && decision.source === 'legacy-local' && decision.reason === 'local-public';
  const unanswered = decision.outcome === 'unavailable' && (
    decision.reason === 'finalized-name-absence-unaccepted'
    || (decision.reason === 'authority-circuit-open' && options.accessDenied !== 'error'));
  if (
    (!fallback && !unanswered)
    || !validateContextGraphId(contextGraphId).valid
    || agent.keepsContextGraphLocally(contextGraphId)
    || await agent.contextGraphExists(contextGraphId, { signal: options.signal })
    || (fallback && await holdsContextGraphGraphs(agent.store, contextGraphId, options.signal))
  ) return decision;
  return notHeld(decision.source);
}

function notHeld(source: ContextGraphReadAuthorityDecision['source']): ContextGraphReadAuthorityDecision {
  return { outcome: 'denied', grantScope: 'none', source, reason: 'context-graph-not-held', metadataBootstrap: 'forbidden' };
}

/** The denial of an id whose stored names belong to another context graph. */
export const CONTEXT_GRAPH_NOT_HELD: ContextGraphReadAuthorityDecision = Object.freeze(notHeld('legacy-local'));

/**
 * Read authority for an id, taken from the context graph that owns its stored name. `<id>/<name>`
 * under a kept `<id>` is that graph's sub-graph, so its policy answers. An id that names a partition
 * or a draft of a kept graph is no context graph: it is refused as one this node does not hold.
 */
export async function resolveOwnerReadAuthority(
  agent: object,
  contextGraphId: string,
  resolve: (contextGraphId: string) => Promise<ContextGraphReadAuthorityDecision>,
): Promise<ContextGraphReadAuthorityDecision> {
  const governing = await resolveGoverningContextGraph(agent, contextGraphId);
  if (governing === undefined) return resolve(contextGraphId);
  return governing.namesSubGraph ? resolve(governing.contextGraphId) : CONTEXT_GRAPH_NOT_HELD;
}
