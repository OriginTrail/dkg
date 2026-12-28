// SPDX-License-Identifier: Apache-2.0
/** What POST /api/shared-memory/catchup answers on the node of a removed member. No devnet needed. */
import type { Answer } from './away-devnet';

/**
 * What is wrong with the answer, or '' for a catch-up that ran to its end and brought nothing. That is always a
 * 200: the route has no refusal of its own. It asks the members, and then the hosts because the members gave nothing.
 */
export function catchUpProblem({ status, json }: Pick<Answer, 'status' | 'json'>, graph: string): string {
  if (status !== 200 || json.ok !== true) return 'it did not run to its end';
  if (json.contextGraphIds?.length !== 1 || json.contextGraphIds[0] !== graph) return 'it was about another graph';
  if (json.hostCatchup?.ranFallback !== true || json.hostCatchup.perContextGraph?.some((leg: any) => leg.error)) return 'it did not ask the hosts';
  if (json.totalInsertedTriples !== 0) return 'it brought something';
  return '';
}

/**
 * Whether the node itself knew that its user may not read the graph: then it asks no member at all. The route says
 * in `hint` when it had another reason to ask nobody, such as no connection.
 */
export const nodeKnowsItIsOut = ({ json }: Pick<Answer, 'json'>): boolean =>
  Array.isArray(json.results) && json.results.length === 0 && json.hint === undefined;
