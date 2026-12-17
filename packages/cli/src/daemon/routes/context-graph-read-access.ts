// SPDX-License-Identifier: Apache-2.0
import { isAddress } from 'ethers';
import { startRequestAbortLifecycle } from '@origintrail-official/dkg-core';
import {
  observeCallerReadAccess, readObservationUnavailable,
} from '@origintrail-official/dkg-agent/dist/context-graph-read-observation.js';
import { jsonResponse, respondContextGraphReadAuthorityUnavailable, validateRequiredContextGraphId } from '../http-utils.js';
import { createStoreQueryRequestLifecycle } from '../store-query-lifecycle.js';
import { actorFromRequestContext, type RequestContext } from './context.js';

const READ_ACCESS_BUDGET_MS = 5_000;

/** Strict application precondition. Never substitute another local identity or the operator bypass. */
export async function answerReadAccess(ctx: RequestContext, encoded: string) {
  const { agent, req, res } = ctx;
  res.setHeader('Cache-Control', 'no-store');
  const caller = actorFromRequestContext(ctx).authenticatedAgentAddress;
  const refuse = () => jsonResponse(res, 403, { error: 'Not authorized to read this context graph.' });
  if (!caller || !isAddress(caller)) return refuse();
  let id: string;
  try { id = decodeURIComponent(encoded); }
  catch { return jsonResponse(res, 400, { code: 'INVALID_CONTEXT_GRAPH_ID' }); }
  if (!validateRequiredContextGraphId(id, res)) return;
  const lifecycle = createStoreQueryRequestLifecycle(req, res, 'api.context_graph.read_access');
  const started = performance.now();
  const abort = startRequestAbortLifecycle(READ_ACCESS_BUDGET_MS, [lifecycle.signal]);
  const observe = () => observeCallerReadAccess(agent, id, caller, abort.signal);
  async function check() {
    const first = await observe();
    if (first.outcome !== 'ok') return first;
    const last = await observe();
    if (last.outcome === 'ok' && (first.accessPolicy !== last.accessPolicy ||
        first.authority !== last.authority || first.onChainId !== last.onChainId)) {
      return readObservationUnavailable();
    }
    return last;
  }
  try {
    const result = await check();
    if (lifecycle.signal.aborted) return;
    if (result.outcome === 'unavailable') return respondContextGraphReadAuthorityUnavailable(res, result);
    const elapsed = performance.now() - started;
    if (abort.signal.aborted || elapsed >= READ_ACCESS_BUDGET_MS) {
      return respondContextGraphReadAuthorityUnavailable(res, readObservationUnavailable());
    }
    if (result.outcome === 'refused') return refuse();
    return jsonResponse(res, 200, {
      contextGraphId: id, callerAgentAddress: caller, canRead: true,
      accessPolicy: result.accessPolicy, authority: result.authority,
      onChainId: result.onChainId?.toString() ?? null, elapsedMs: Math.ceil(elapsed),
    });
  } finally {
    abort.release();
    lifecycle.dispose();
  }
}
