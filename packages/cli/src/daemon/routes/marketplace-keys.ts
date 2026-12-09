// SPDX-License-Identifier: Apache-2.0
//
// The gateway's access keys, under /api/marketplace (OT-RFC-27), the node
// admin's alone: GET /keys, POST /keys and PUT /keys/:keyId. A key may be made
// for one of the node's local agent integrations (`agentId`), and its budget
// may renew with the plan (`renewsWithPlan`): it then holds for each epoch,
// and a key shows what its calls of the running epoch cost, or what all its
// calls cost when the chain cannot be read, as a revocation does: the keys are
// the node's own, and stay listed and changed without the chain. PUT /keys/:keyId
// changes whether it renews. The secret is answered once, when the key is
// made, to paste into the agent's settings: the node writes it nowhere.
// `packages/marketplace` keeps the keys; the marketplace routes map refusals.

import { ethers } from 'ethers';
import { MarketplaceRefusal, PlanError, parseWei, type AccessKeyScopes, type Gateway, type KeyAgent } from '@origintrail-official/dkg-marketplace';
import { canAdministerNode } from '../../auth.js';
import type { DkgConfig } from '../../config.js';
import { getLocalAgentIntegration } from '../local-agents.js';
import type { RequestContext } from './context.js';

/** An access key's scopes from a request: a label, a budget in wei, and its services, rate and expiry if it limits them. */
function scopesOf(body: Record<string, unknown>): AccessKeyScopes {
  if (typeof body.label !== 'string' || body.label === '' || body.label.length > 100) throw new PlanError('label must be a short text');
  const services = body.services ?? null;
  if (services !== null && (!Array.isArray(services) || !services.every((s) => typeof s === 'string' && ethers.isHexString(s, 32)))) {
    throw new PlanError('services must be a list of service ids');
  }
  const rps = body.rps ?? 5;
  if (typeof rps !== 'number' || !Number.isSafeInteger(rps) || rps < 1 || rps > 1_000) throw new PlanError('rps must be a whole number from 1 to 1000');
  const expiresAt = body.expiresAt ?? null;
  if (expiresAt !== null && (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0)) {
    throw new PlanError('expiresAt must be a time in seconds');
  }
  return {
    label: body.label,
    budget: parseWei(body.budget, 'budget'),
    services: services === null ? null : (services as string[]).map((s) => s.toLowerCase()),
    rps,
    expiresAt,
  };
}

/** The local agent integration a key is for, by its id, with its name now; undefined for none. */
function agentOf(raw: unknown, config: DkgConfig): KeyAgent | undefined {
  if (raw === undefined || raw === null) return undefined;
  const integration = typeof raw === 'string' ? getLocalAgentIntegration(config, raw) : null;
  if (!integration) throw new PlanError("agentId must name one of the node's local agent integrations");
  return { id: integration.id, name: integration.name };
}

function renewsOf(raw: unknown): boolean | undefined {
  if (raw !== undefined && typeof raw !== 'boolean') throw new PlanError('renewsWithPlan must be true or false');
  return raw;
}

/** The running epoch, for what a renewing key's calls of it cost; undefined when the chain cannot be read. */
const runningEpoch = (gateway: Gateway): Promise<number | undefined> => gateway.chain.getEpochTimes().then((t) => t.epoch, () => undefined);

/** The answer to a keys route, or `undefined` when none matches; `body` reads the request's JSON body. */
export async function keysRouteAnswer(
  method: string,
  route: string,
  ctx: RequestContext,
  body: () => Promise<Record<string, unknown>>,
): Promise<unknown> {
  const renew = /^\/keys\/([^/]+)$/.exec(route);
  if (!((route === '/keys' && (method === 'GET' || method === 'POST')) || (renew && method === 'PUT'))) return undefined;
  if (!canAdministerNode(ctx.actor.authentication)) throw new MarketplaceRefusal('NodeAdminRequired');
  const gateway: Gateway | undefined = ctx.marketplaceGateway;
  if (!gateway) throw new MarketplaceRefusal('MarketplaceOff');
  if (method === 'GET') return { keys: await gateway.keys.list(await runningEpoch(gateway)) };
  const request = await body();
  if (method === 'POST') {
    const agent = agentOf(request.agentId, ctx.config);
    const renewsWithPlan = renewsOf(request.renewsWithPlan);
    const { secret, key } = await gateway.keys.make({
      ...scopesOf(request), ...(agent ? { agent } : {}), ...(renewsWithPlan !== undefined ? { renewsWithPlan } : {}),
    }, Math.floor(Date.now() / 1000));
    return { ...key, secret };
  }
  const renewsWithPlan = renewsOf(request.renewsWithPlan);
  if (renewsWithPlan === undefined) throw new PlanError('renewsWithPlan must be true or false');
  const key = await gateway.keys.setRenewal(renew![1]!, renewsWithPlan, await runningEpoch(gateway));
  if (!key) throw new MarketplaceRefusal('KeyNotFound', [renew![1]!]);
  return key;
}
