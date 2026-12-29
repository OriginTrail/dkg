// SPDX-License-Identifier: Apache-2.0
//
// The marketplace's routes for the node's agents (OT-RFC-27), under /api/marketplace/agent: what agents may do
// here, the services on offer, a quote and a purchase of a service for the node, and a call through the node.
//
//   GET  /agent                    what agents may do and spent, the calls' key, the subscriptions' budgets
//   GET  /agent/services[?match=]  the services on offer, with what the plan and the subscriptions hold of each
//   POST /agent/purchases/preview  a quote: what a purchase would send and cost, and the refusal it would meet
//   POST /agent/purchases          the purchase of a quote, once per idempotency key
//   POST /agent/chat               a chat completion through the gateway, charged to marketplace.agents.callKey
//
// An agent's token or the node operator's opens them: unlike the buyer's other writes they need no node-admin
// token, since the node holds every request to what the operator set in marketplace.agents, as the node read it at
// its start. A purchase funds or adds to the one epoch it names and never writes the plan; a call is charged to the
// access key the operator named, whose secret no agent sees. `packages/marketplace` builds each answer
// (agent-purchases.ts, agent-views.ts); this module reads the request and maps refusals.
//
// A refusal is { error, code, args?, retryable }, with `error` a sentence that says what to change, and a purchase
// whose quote changed carries the new `quote`. A chat answer is the gateway's, as its own route gives it.

import type { IncomingMessage } from 'node:http';
import {
  PEER_LIMITS,
  PlanError,
  agentPurchasesOf,
  agentRefusalOf,
  agentServicesView,
  agentStatusView,
  parseAgentOrder,
  parseAgentPurchase,
  resolveAgentSettings,
  subscriptionView,
  type AgentSettings,
  type Buyer,
  type Gateway,
  type MarketplaceConfig,
} from '@origintrail-official/dkg-marketplace';
import { isHubBindingNotFoundError } from '@origintrail-official/dkg-chain';
import { canAdministerNode } from '../../auth.js';
import { isPayloadTooLargeError, jsonResponse, readBody, respondIfChainRpcTransportError, sanitizeRpcMessage, SMALL_BODY_BYTES } from '../http-utils.js';
import { runningMarketplaceBlock } from '../marketplace-saved-config.js';
import type { RequestContext } from './context.js';
import { clientSignal, sendChatAnswer } from './marketplace-gateway.js';

const PREFIX = '/api/marketplace/agent';

/** The agents' routes: exact method and path pairs. */
export const MARKETPLACE_AGENT_ROUTES = Object.freeze({
  status: { method: 'GET', path: PREFIX },
  services: { method: 'GET', path: `${PREFIX}/services` },
  preview: { method: 'POST', path: `${PREFIX}/purchases/preview` },
  purchase: { method: 'POST', path: `${PREFIX}/purchases` },
  chat: { method: 'POST', path: `${PREFIX}/chat` },
});

export function isMarketplaceAgentRoute(method: string | undefined, path: string): boolean {
  return Object.values(MARKETPLACE_AGENT_ROUTES).some((r) => r.method === method && r.path === path);
}

const RESTART = "in the node's config, then restart the node";

// The status of a refusal by its code; any other refusal, the contracts' among them, is a conflict with the
// chain's state as it is now: 409.
const STATUS: Readonly<Record<string, number>> = {
  InvalidRequest: 400,
  RunningEpochNotAsked: 400,
  AgentOrOperatorRequired: 403,
  AgentBuyingOff: 403,
  AgentSpendCapReached: 403,
  AgentSourceMismatch: 403,
  AgentCallsOff: 403,
  CallKeyUnusable: 403,
  ServiceNotOffered: 404,
  request_too_large: 413,
  AgentSettingsInvalid: 503,
  MarketplaceOff: 503,
  PurchaseOutcomeUnknown: 503,
  TopUpOutcomeUnknown: 503,
  QueryInferencePaused: 503,
  QueryInferenceNotActive: 503,
};

function refuse(ctx: RequestContext, code: string, error: string, more: { args?: readonly string[]; quote?: unknown } = {}): void {
  const status = STATUS[code] ?? 409;
  jsonResponse(ctx.res, status, {
    error, code, ...(more.args?.length ? { args: more.args } : {}), retryable: status === 503, ...(more.quote ? { quote: more.quote } : {}),
  });
}

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  try {
    return JSON.parse((await readBody(req, SMALL_BODY_BYTES)) || '{}');
  } catch {
    throw new PlanError('the body must be JSON');
  }
}

const KEY_STATE: Readonly<Record<string, string>> = {
  unknown_key: 'not a key of this node',
  revoked_key: 'revoked',
  expired_key: 'expired',
};

/** A chat completion through the gateway, charged to the operator's key: the gateway's answer as its own route gives it. */
async function chat(ctx: RequestContext, gateway: Gateway, settings: AgentSettings): Promise<void> {
  const { req, res } = ctx;
  if (settings.callKey === null) {
    return refuse(ctx, 'AgentCallsOff',
      `calls through the node are off; the node operator makes an access key (dkg marketplace keys make) and names its id in marketplace.agents.callKey ${RESTART}`);
  }
  const check = await gateway.keys.checkById(settings.callKey, Math.floor(Date.now() / 1000));
  if (!check.ok && check.code === 'key_rate') {
    return jsonResponse(res, 429, { error: 'calls come faster than the access key allows; try again in a second', code: 'key_rate', retryable: true }, undefined, { 'Retry-After': '1' });
  }
  if (!check.ok) {
    return refuse(ctx, 'CallKeyUnusable',
      `the access key named in marketplace.agents.callKey (${settings.callKey}) is ${KEY_STATE[check.code] ?? check.code}; the node operator names a live key of this node there ${RESTART}`,
      { args: [settings.callKey, check.code] });
  }
  // As the gateway's own route: no more than a seller takes in one message.
  let body: unknown;
  try {
    body = JSON.parse((await readBody(req, PEER_LIMITS.serveRequestBytes)) || '{}');
  } catch (err) {
    if (!isPayloadTooLargeError(err)) throw new PlanError('the body must be JSON');
    return refuse(ctx, 'request_too_large',
      `the body is larger than ${PEER_LIMITS.serveRequestBytes / 1024} KiB: send a shorter conversation`);
  }
  const client = clientSignal(req, res);
  try {
    const answer = await gateway.chatCompletion({ key: check.key }, body, { signal: client.signal });
    // Nobody is left to read it.
    if (client.signal.aborted || res.destroyed) return;
    return sendChatAnswer(res, answer);
  } finally {
    client.dispose();
  }
}

/** Answer the agents' routes for the buyer `buyer`; the caller has matched `isMarketplaceAgentRoute`. */
export async function handleMarketplaceAgentRoutes(ctx: RequestContext, buyer: Buyer): Promise<void> {
  const { req, res, path, url } = ctx;
  const authentication = ctx.actor.authentication;
  if (!canAdministerNode(authentication) && authentication.principal.kind !== 'agent') {
    return refuse(ctx, 'AgentOrOperatorRequired', "the marketplace's agent routes need an agent's token or the node operator's");
  }
  try {
    // The block the node started with: one saved since, by the settings routes or by hand, waits for the restart.
    const settings = resolveAgentSettings((ctx.config ? runningMarketplaceBlock(ctx.config) : undefined) as MarketplaceConfig | undefined);
    const gateway = ctx.marketplaceGateway;
    if (req.method === 'GET' && path === MARKETPLACE_AGENT_ROUTES.status.path) {
      return jsonResponse(res, 200, await agentStatusView(buyer, gateway, settings));
    }
    if (!gateway) return refuse(ctx, 'MarketplaceOff', "the marketplace's gateway is not running on this node");
    if (req.method === 'GET' && path === MARKETPLACE_AGENT_ROUTES.services.path) {
      return jsonResponse(res, 200, await agentServicesView(buyer, gateway, settings, url.searchParams.get('match') ?? undefined));
    }
    if (path === MARKETPLACE_AGENT_ROUTES.preview.path) {
      return jsonResponse(res, 200, await agentPurchasesOf(buyer).quote(gateway, settings, parseAgentPurchase(await bodyOf(req))));
    }
    if (path === MARKETPLACE_AGENT_ROUTES.purchase.path) {
      const bought = await agentPurchasesOf(buyer).buy(gateway, settings, parseAgentOrder(await bodyOf(req)));
      // The purchase went through: a read of its subscription that fails or lags leaves the answer without it.
      const subscription = await buyer.chain.getSubscription(bought.subscriptionId)
        .then((s) => (s ? subscriptionView(buyer.chain, s, (id, index) => gateway.budgetExposure(id, index)) : null))
        .catch(() => null);
      return jsonResponse(res, 200, { ...bought, subscription });
    }
    return await chat(ctx, gateway, settings);
  } catch (err) {
    if (err instanceof PlanError) return refuse(ctx, 'InvalidRequest', err.message);
    const refusal = agentRefusalOf(err);
    if (refusal) return refuse(ctx, refusal.code, refusal.detail, { args: refusal.args, ...(refusal.quote ? { quote: refusal.quote } : {}) });
    if (isHubBindingNotFoundError(err)) return refuse(ctx, 'MarketplaceOff', 'the chain has no marketplace contracts');
    if (respondIfChainRpcTransportError(res, err, { retryable: true })) return;
    return jsonResponse(res, 500, { error: sanitizeRpcMessage(err instanceof Error ? err.message : String(err)), code: 'Error', retryable: false });
  }
}
