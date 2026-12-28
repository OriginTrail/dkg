// SPDX-License-Identifier: Apache-2.0
//
// The marketplace's settings (OT-RFC-27), under /api/marketplace: buying and
// selling, the buyer wallet and the reference rate (PUT /settings), a
// service's settings (PUT /seller/offerings/:serviceId), and the landing
// settings (PUT /seller/landing/settings). Each writes the node config's
// `marketplace` block, checked as the node checks it when it starts, and
// answers what runs with what was saved beside it: the node reads the block
// when it starts, so it applies a change once it restarts, and answers
// `restartNeeded` until it does. What runs is read, from the chain, before
// the save, so a write that answers a failure has saved nothing. Only the
// node-admin token writes them.
// PUT /settings answers while buying and selling are off, since it turns them
// on; a service's settings and the landing settings need selling on.
// `packages/marketplace` checks and applies each change (settings.ts).

import type { IncomingMessage } from 'node:http';
import {
  MarketplaceRefusal,
  PlanError,
  checkMarketplaceSettings,
  landingPageView,
  parseLandingSettings,
  parseServiceEdit,
  parseSettingsRequest,
  sellerServicesView,
  withLandingSettings,
  withServiceEdit,
  withSettings,
} from '@origintrail-official/dkg-marketplace';
import { readBody, SMALL_BODY_BYTES } from '../http-utils.js';
import { marketplaceRestartNeeded, saveMarketplaceBlock, withPendingLanding, withPendingService } from '../marketplace-saved-config.js';
import type { RequestContext } from './context.js';
import { SellerRouteRefusal, adminOnly, answerSellerRoute, landingInputOf, sellerOf } from './marketplace-seller-reads.js';
import { marketplaceStatusAnswer, withSavedSettings } from './marketplace-status.js';

const PREFIX = '/api/marketplace';
const SERVICE_SETTINGS = /^\/seller\/offerings\/(0x[0-9a-fA-F]{64})$/;

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  try {
    return JSON.parse((await readBody(req, SMALL_BODY_BYTES)) || '{}');
  } catch {
    throw new PlanError('the body must be a JSON object');
  }
}

const walletsOf = (ctx: RequestContext) => ctx.opWallets.wallets.map((w) => w.address);

/** PUT /settings: buying and selling on or off, the buyer wallet and the reference rate. It answers the status. */
async function settings(ctx: RequestContext) {
  // Without a chain with the marketplace nothing could run, nor the status be answered: nothing is saved.
  if (!ctx.agent.marketplaceChain()) throw new SellerRouteRefusal(503, 'MarketplaceOff', 'The node has no chain with the marketplace');
  const request = parseSettingsRequest(await bodyOf(ctx.req));
  const now = Math.floor(Date.now() / 1_000);
  const status = await marketplaceStatusAnswer(ctx);
  await saveMarketplaceBlock(ctx.config, (saved) => {
    const next = withSettings(saved, request, now);
    checkMarketplaceSettings(next, walletsOf(ctx));
    return next;
  });
  return { ...withSavedSettings(ctx.config, status), restartNeeded: marketplaceRestartNeeded(ctx.config) };
}

/**
 * PUT /seller/offerings/:serviceId: a running service's backend address, tools, calls at once and time limit. It answers
 * the service as the node-admin token, which it needs, reads it: with its backend's words of its last failure.
 */
async function serviceSettings(ctx: RequestContext, serviceId: string) {
  const seller = sellerOf(ctx);
  const id = serviceId.toLowerCase();
  if (!seller.services.has(id)) throw new MarketplaceRefusal('ServiceNotFound', [id]);
  const edit = parseServiceEdit(await bodyOf(ctx.req));
  const service = (await sellerServicesView(seller, ctx.marketplaceGateway, { nodeAdmin: true })).services.find((s) => s.serviceId === id)!;
  await saveMarketplaceBlock(ctx.config, (saved) => {
    const next = withServiceEdit(saved, id, edit);
    checkMarketplaceSettings(next, walletsOf(ctx));
    return next;
  });
  return { ...withPendingService(ctx.config, service, true), restartNeeded: marketplaceRestartNeeded(ctx.config) };
}

/** PUT /seller/landing/settings: how often a batch lands, the share of a budget that lands it sooner, and when new calls stop. It answers landing. */
async function landingSettings(ctx: RequestContext) {
  const seller = sellerOf(ctx);
  const landing = parseLandingSettings(await bodyOf(ctx.req));
  const page = await landingPageView(seller, landingInputOf(ctx));
  await saveMarketplaceBlock(ctx.config, (saved) => {
    const next = withLandingSettings(saved, landing);
    checkMarketplaceSettings(next, walletsOf(ctx));
    return next;
  });
  return { ...withPendingLanding(ctx.config, page), restartNeeded: marketplaceRestartNeeded(ctx.config) };
}

/** Answer the request when it is a settings write: `true` once answered, `false` for any other request. */
export async function handleMarketplaceSettings(ctx: RequestContext): Promise<boolean> {
  if (ctx.req.method !== 'PUT') return false;
  const route = ctx.path.slice(PREFIX.length);
  const service = SERVICE_SETTINGS.exec(route);
  const write = route === '/settings' ? settings
    : route === '/seller/landing/settings' ? landingSettings
      : service ? (c: RequestContext) => serviceSettings(c, service[1]!) : undefined;
  if (!write) return false;
  await answerSellerRoute(ctx.res, async () => {
    adminOnly(ctx, 'change the marketplace settings');
    return write(ctx);
  });
  return true;
}
