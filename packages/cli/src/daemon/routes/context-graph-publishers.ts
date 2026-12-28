// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 publisher lists over HTTP. On ContextGraphs 10.1.0 a curated graph
 * binds a Knowledge Asset only when its author is on the graph's list.
 *
 *   GET  /api/context-graph/{id}/publishers         the list; whoever may read the graph may read it
 *   POST /api/context-graph/{id}/add-publishers     { publishers: [...] }; the graph's curator only
 *   POST /api/context-graph/{id}/remove-publishers  { publishers: [...] }; the graph's curator only
 *
 * The node sends a change with its wallet that owns the graph; a graph owned
 * by a wallet the node does not hold is refused before anything is sent.
 */
import { validateContextGraphId } from '@origintrail-official/dkg-core';
import {
  classifyChainRpcTransportStatus,
  jsonResponse,
  readBody,
  resolveRequiredWriteContextGraphId,
  safeDecodeURIComponent,
  safeParseJson,
  SMALL_BODY_BYTES,
} from '../http-utils.js';
import { requireContextGraphReadAuthority } from './context-graph-read-authority.js';
import { actorFromRequestContext, type RequestContext } from './context.js';

const LIST_PATH = /^\/api\/context-graph\/([^/]+)\/publishers$/;
const CHANGE_PATH = /^\/api\/context-graph\/([^/]+)\/(add|remove)-publishers$/;
const STATUS_BY_CODE = new Map<string, number>([
  ['INVALID_CONTEXT_GRAPH_PUBLISHERS', 400],
  ['CONTEXT_GRAPH_OWNER_NOT_HELD', 403],
  ['CG_NOT_REGISTERED', 409],
  ['CONTEXT_GRAPH_PUBLISHER_LISTS_UNSUPPORTED', 501],
]);

/** The answer for a refusal the agent or the chain names; `undefined` for anything else. */
export function publisherListErrorResponse(err: unknown): { status: number; body: Record<string, unknown> } | undefined {
  const transport = classifyChainRpcTransportStatus(err);
  if (transport) return transport;
  const code = (err as { code?: unknown } | null)?.code;
  const error = err instanceof Error ? err.message : String(err);
  const status = typeof code === 'string' ? STATUS_BY_CODE.get(code) : undefined;
  if (status !== undefined) return { status, body: { error, code } };
  if (error.includes('Only the context graph curator')) return { status: 403, body: { error } };
  // The graph's curator is not synced to this node yet, as the roster routes answer it.
  if (error.includes('has no registered owner')) {
    return { status: 503, body: { error, hint: 'Creator not yet synced. Retry after sync completes.' } };
  }
  if (error.includes('does not exist on chain')) return { status: 404, body: { error } };
  return undefined;
}

export async function handleContextGraphPublishers(ctx: RequestContext): Promise<boolean> {
  const { req, res, path, agent } = ctx;
  const listMatch = req.method === 'GET' ? path.match(LIST_PATH) : null;
  const changeMatch = req.method === 'POST' ? path.match(CHANGE_PATH) : null;
  const rawId = (listMatch ?? changeMatch)?.[1];
  if (rawId === undefined) return false;
  const contextGraphId = safeDecodeURIComponent(rawId, res);
  if (contextGraphId === null) return true;
  if (!validateContextGraphId(contextGraphId).valid) {
    jsonResponse(res, 400, { error: 'Invalid context graph id' });
    return true;
  }
  try {
    if (listMatch) {
      if (!(await requireContextGraphReadAuthority(ctx, contextGraphId))) return true;
      jsonResponse(res, 200, await agent.getContextGraphPublishers(contextGraphId));
      return true;
    }
    const actor = actorFromRequestContext(ctx);
    const resolvedId = await resolveRequiredWriteContextGraphId(agent, contextGraphId, res, {
      callerAgentAddress: actor.authenticatedAgentAddress,
      allowLocalExactFallback: !actor.authenticatedAgentAddress,
    });
    if (!resolvedId) return true;
    const body = safeParseJson(await readBody(req, SMALL_BODY_BYTES), res);
    if (!body) return true;
    const change = changeMatch![2] as 'add' | 'remove';
    jsonResponse(
      res,
      200,
      await agent.changeContextGraphPublishers(resolvedId, change, body.publishers, actor.effectiveAgentAddress),
    );
    return true;
  } catch (err) {
    const answer = publisherListErrorResponse(err);
    if (!answer) throw err;
    jsonResponse(res, answer.status, answer.body);
    return true;
  }
}
