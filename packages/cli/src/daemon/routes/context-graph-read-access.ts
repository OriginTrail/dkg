// SPDX-License-Identifier: Apache-2.0
import { isAddress } from 'ethers';
import { admitContextGraphReadCaller } from '@origintrail-official/dkg-agent/dist/context-graph-read-authority.js';
import { denyUnheldContextGraphRead } from '@origintrail-official/dkg-agent/dist/unheld-context-graph-read.js';
import { jsonResponse, respondContextGraphReadAuthorityUnavailable, validateRequiredContextGraphId } from '../http-utils.js';
import { createStoreQueryRequestLifecycle } from '../store-query-lifecycle.js';
import { actorFromRequestContext, type RequestContext } from './context.js';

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
  const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(5_000)]);
  let checkingPolicy = false;
  const unavailable = () => respondContextGraphReadAuthorityUnavailable(res, checkingPolicy
    ? { source: 'legacy-local', reason: 'local-access-policy-unavailable', dependency: 'local-state' }
    : { source: 'registered-chain', reason: 'authority-unavailable', dependency: 'unknown' });
  async function observe() {
    signal.throwIfAborted();
    const authority = await agent.resolveContextGraphReadAuthority(id, {
      callerAgentAddress: caller, allowSubscriptionFallback: false, authorityReadMode: 'live-current', signal,
    });
    signal.throwIfAborted();
    const decision = await denyUnheldContextGraphRead(agent, id, authority, { accessDenied: 'error', signal });
    const admission = admitContextGraphReadCaller(decision, caller);
    if (admission.outcome !== 'admitted') return admission;
    if (decision.outcome !== 'allowed') throw new Error('Inconsistent read grant');
    // Registered authority emits public only for the public chain result.
    // A local fallback can infer public from absence, so demand an explicit
    // matching policy there. Membership alone is never a privacy predicate.
    const policy = decision.grantScope === 'public' ? 'public' : 'private';
    if (decision.source === 'registered-chain' && (!decision.onChainId
      || decision.reason !== (policy === 'public' ? 'chain-public' : 'chain-participant'))) {
      throw new Error('Incomplete chain evidence');
    }
    checkingPolicy = decision.source === 'legacy-local';
    signal.throwIfAborted();
    if (decision.source === 'legacy-local' && await agent.getExplicitAccessPolicy(id, { signal }) !== policy) {
      throw new Error('Unproven local policy');
    }
    checkingPolicy = false;
    return { outcome: 'ok', accessPolicy: policy, authority: decision.source,
      onChainId: decision.onChainId?.toString() ?? null } as const;
  }
  async function check() {
    const first = await observe();
    if (first.outcome !== 'ok') return first;
    const last = await observe();
    if (last.outcome === 'ok' && (first.accessPolicy !== last.accessPolicy ||
        first.authority !== last.authority || first.onChainId !== last.onChainId)) {
      throw new Error('Authority changed');
    }
    return last;
  }
  try {
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const result = await Promise.race([check(), aborted]);
    signal.throwIfAborted();
    if (performance.now() - started >= 5_000) return unavailable();
    if (result.outcome === 'refused') return refuse();
    if (result.outcome === 'unavailable') return respondContextGraphReadAuthorityUnavailable(res, result.decision);
    const { accessPolicy, authority, onChainId } = result;
    return jsonResponse(res, 200, { contextGraphId: id, callerAgentAddress: caller, canRead: true,
      accessPolicy, authority, onChainId, elapsedMs: Math.ceil(performance.now() - started) });
  } catch {
    if (!lifecycle.signal.aborted) unavailable();
  } finally {
    lifecycle.dispose();
  }
}
