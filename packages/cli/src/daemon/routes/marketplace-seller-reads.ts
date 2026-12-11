// SPDX-License-Identifier: Apache-2.0
//
// The seller's reads (OT-RFC-27), under /api/marketplace: what selling needs
// (GET /seller/readiness), the services the node sells (GET /seller/offerings),
// landing (GET /seller/landing), seller activity (GET /seller/activity), and wallets
// (GET /wallets). `handleMarketplaceRoutes` asks this module before its on/off
// check, so each read checks what it needs itself: what selling needs, the
// services and the wallets answer while buying and selling are off, from the
// node's chain, with no services while selling is off; landing needs selling
// on. Activity, landing and the wallets show the
// node's money, so they take the node-admin token, as the access keys and
// their calls do; the others take any valid token, though a model backend's
// words of its last failure, which may quote what a buyer's call carried, go to
// the node-admin token alone. `packages/marketplace`
// builds each answer (seller-reads.ts). A refusal is
// { error, code, args?, retryable }, as on the other marketplace routes; the
// seller's other routes answer and refuse through `answerSellerRoute` too.

import type { ServerResponse } from 'node:http';
import { isHubBindingNotFoundError, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import {
  DEFAULT_STOP_SERVING_SECONDS,
  PlanError,
  landingPageView,
  parseEpoch,
  readinessView,
  refusalOf,
  sellerServicesView,
  waitingServicesOf,
  walletsView,
  type LandingPageInput,
  type MarketplaceConfig,
  type Seller,
} from '@origintrail-official/dkg-marketplace';
import { canAdministerNode } from '../../auth.js';
import { dkgDir, resolveChainConfig } from '../../config.js';
import { loadPublisherWallets } from '../../publisher-wallets.js';
import { readLocalAgentSubscriptionAdmission } from '../context-graph-subscription-admission.js';
import { deriveBlockExplorerUrl, jsonResponse, respondIfChainRpcTransportError, sanitizeRpcMessage } from '../http-utils.js';
import { withNetworkMarketplaceContextGraph } from '../marketplace-network-default.js';
import { runningMarketplaceBlock, withPendingLanding, withPendingService } from '../marketplace-saved-config.js';
import type { RequestContext } from './context.js';

const PREFIX = '/api/marketplace';

type SellerRead = (ctx: RequestContext) => Promise<unknown>;

/** A seller's route refused, with its HTTP status: 503 while what it needs is off, to try again later. */
export class SellerRouteRefusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

/** The status of a refusal the marketplace package throws, by its kind; any other is a conflict with the state now. */
const REFUSAL_STATUS: Readonly<Record<string, number>> = { InvalidRequest: 400, NodeAdminRequired: 403, ServiceNotFound: 404, MarketplaceOff: 503 };

/** Refuse as the other marketplace routes do: `{ error, code, args?, retryable }`, with the words a chain's error may carry stripped of its RPC URLs. */
function refuse(res: ServerResponse, err: unknown): void {
  if (err instanceof SellerRouteRefusal) return jsonResponse(res, err.status, { error: err.message, code: err.code, retryable: err.status === 503 });
  if (err instanceof PlanError) return jsonResponse(res, 400, { error: err.message, code: 'InvalidRequest', retryable: false });
  const refusal = refusalOf(err);
  if (refusal) {
    const status = REFUSAL_STATUS[refusal.code] ?? 409;
    return jsonResponse(res, status, {
      error: `${refusal.code}(${refusal.args.join(', ')})`, code: refusal.code, ...(refusal.args.length ? { args: refusal.args } : {}), retryable: status === 503,
    });
  }
  if (isHubBindingNotFoundError(err)) return jsonResponse(res, 503, { error: 'The chain has no marketplace contracts', code: 'MarketplaceOff', retryable: true });
  if (respondIfChainRpcTransportError(res, err, { retryable: true })) return;
  jsonResponse(res, 500, { error: sanitizeRpcMessage(err instanceof Error ? err.message : String(err)), code: 'Error', retryable: false });
}

/** Answer what `produce` comes to with 200, or its refusal. */
export async function answerSellerRoute(res: ServerResponse, produce: () => Promise<unknown>): Promise<void> {
  try {
    jsonResponse(res, 200, await produce());
  } catch (err) {
    refuse(res, err);
  }
}

/** The node's chain with the marketplace, which reads with buying and selling off. */
function chainOf(ctx: RequestContext): MarketplaceChainAdapter {
  const chain = ctx.agent.marketplaceChain();
  if (!chain) throw new SellerRouteRefusal(503, 'MarketplaceOff', 'The node has no chain with the marketplace');
  return chain;
}

/** The running seller; refused while selling is off. */
export function sellerOf(ctx: RequestContext): Seller {
  if (!ctx.marketplaceSeller) {
    throw new SellerRouteRefusal(503, 'MarketplaceOff', 'Selling is off on this node: it needs marketplace.seller.enabled and a chain with the marketplace contracts');
  }
  return ctx.marketplaceSeller;
}

/** Refused to a caller without the node-admin token, for `what` it would do. */
export function adminOnly(ctx: RequestContext, what = "read landing and the node's wallets"): void {
  if (!canAdministerNode(ctx.actor.authentication)) throw new SellerRouteRefusal(403, 'NodeAdminRequired', `A node-admin token is required to ${what}`);
}

/** How long what selling needs waits for the graph's admission: one not read by then is not admitted yet. */
const ADMISSION_WAIT_MS = 5_000;

/** Whether an admission read says the graph admits the node: refused, failed, or not read within `ms`, it does not. */
export async function admitsWithin(read: ReturnType<typeof readLocalAgentSubscriptionAdmission>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'unavailable'>((resolve) => {
    timer = setTimeout(() => resolve('unavailable'), ms);
  });
  try {
    const admission = await Promise.race([read.catch(() => 'unavailable' as const), late]);
    return admission !== 'denied' && admission !== 'unavailable';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The Marketplace Context Graph, the node config's or else its network's, named as the seller and the buyer's gateway
 * name it, and whether it admits this node, read as their start reads it before they subscribe
 * (`subscribeWhenAdmitted`). A subscription is no admission: the node subscribes to the graphs its config names
 * whatever they admit.
 */
async function graphOf(ctx: RequestContext): Promise<{ id: string; admitted: boolean } | null> {
  const running = runningMarketplaceBlock(ctx.config) ?? {};
  const id = (withNetworkMarketplaceContextGraph({ marketplace: running }, ctx.network).marketplace as MarketplaceConfig).contextGraphId;
  if (typeof id !== 'string' || id.trim() === '') return null;
  return { id, admitted: await admitsWithin(readLocalAgentSubscriptionAdmission(ctx.agent, id), ADMISSION_WAIT_MS) };
}

/** The models the node config lists to sell, read as the settings hold them: what selling would sell once on. */
function configuredModels(ctx: RequestContext): string[] {
  const services = (ctx.config.marketplace as MarketplaceConfig | undefined)?.seller?.services;
  return Array.isArray(services) ? services.flatMap((s) => (typeof s?.model === 'string' ? [s.model] : [])) : [];
}

/** How many call services the node config lists to sell, saved queries and operations, read as the settings hold them. */
function configuredCalls(ctx: RequestContext): number {
  const calls = (ctx.config.marketplace as MarketplaceConfig | undefined)?.seller?.calls;
  return Array.isArray(calls) ? calls.filter((c) => c?.kind === 'catalog-query' || c?.kind === 'graph-operation').length : 0;
}

/**
 * The addresses of the node's publisher keys; none when their file cannot be read. Its error is never passed on,
 * since a line of the file it quotes may hold a key.
 */
async function publisherAddresses(): Promise<string[]> {
  try {
    return (await loadPublisherWallets(dkgDir())).wallets.map((w) => w.address);
  } catch {
    return [];
  }
}

const readiness: SellerRead = async (ctx) => readinessView({
  chain: chainOf(ctx),
  role: ctx.config.nodeRole === 'core' ? 'core' : 'edge',
  wallets: ctx.opWallets.wallets.map((w) => w.address),
  ...(ctx.marketplaceSeller ? { seller: ctx.marketplaceSeller } : {}),
  models: ctx.marketplaceSeller ? [] : configuredModels(ctx),
  calls: ctx.marketplaceSeller ? 0 : configuredCalls(ctx),
  graph: await graphOf(ctx),
  peerId: ctx.agent.peerId,
});

/** The chain's explorer, for a batch's transaction: the node config's, or the one its chain id has; `null` for none. */
export function explorerOf(ctx: RequestContext): string | null {
  return ctx.config.blockExplorerUrl ?? deriveBlockExplorerUrl(resolveChainConfig(ctx.config, ctx.network)?.chainId) ?? null;
}

/** How long before an epoch ends the seller stops taking new calls, as the settings it started with say. */
function stopServingSecondsOf(marketplace: unknown): number {
  const seconds = (marketplace as MarketplaceConfig | undefined)?.seller?.stopServingSeconds;
  return typeof seconds === 'number' ? seconds : DEFAULT_STOP_SERVING_SECONDS;
}

/** What the landing page shows beside the seller: the chain's explorer, and when new calls stop, as the seller runs. */
export function landingInputOf(ctx: RequestContext): LandingPageInput {
  return { explorer: explorerOf(ctx), stopServingSeconds: stopServingSecondsOf(runningMarketplaceBlock(ctx.config)) };
}

// The services and landing carry the settings saved for them since the node started, which it applies once it restarts;
// a service's saved backend address in full, and its backend's words of its last failure, for the node-admin token
// alone. The services saved since the node started, which it serves once it restarts, are listed after those it serves.
const offerings: SellerRead = async (ctx) => {
  const waiting = () => waitingServicesOf(runningMarketplaceBlock(ctx.config), ctx.config.marketplace, Math.floor(Date.now() / 1_000));
  if (!ctx.marketplaceSeller) return { epoch: (await chainOf(ctx).getEpochTimes()).epoch, services: waiting() };
  const admin = canAdministerNode(ctx.actor.authentication);
  const answer = await sellerServicesView(ctx.marketplaceSeller, ctx.marketplaceGateway, { nodeAdmin: admin });
  return { ...answer, services: [...answer.services.map((s) => withPendingService(ctx.config, s, admin)), ...waiting()] };
};

const landing: SellerRead = async (ctx) => {
  adminOnly(ctx);
  return withPendingLanding(ctx.config, await landingPageView(sellerOf(ctx), landingInputOf(ctx)));
};

const wallets: SellerRead = async (ctx) => {
  adminOnly(ctx);
  return walletsView({
    chain: chainOf(ctx),
    operational: ctx.opWallets.wallets.map((w) => w.address),
    ...(ctx.marketplace ? { buyer: ctx.marketplace.buyerWallet } : {}),
    ...(ctx.opWallets.adminWallet ? { admin: ctx.opWallets.adminWallet.address } : {}),
    publishers: await publisherAddresses(),
  });
};

const activity: SellerRead = async (ctx) => {
  if (!canAdministerNode(ctx.actor.authentication)) {
    throw new SellerRouteRefusal(403, 'NodeAdminRequired', 'A node-admin token is required to read seller activity');
  }
  const seller = ctx.marketplaceSeller;
  if (!seller) throw new SellerRouteRefusal(503, 'MarketplaceOff', 'Selling is off on this node');
  const { epoch } = await seller.chain.getEpochTimes();
  const asked = ctx.url.searchParams.get('epoch');
  return seller.ledger.activity(asked === null ? epoch : parseEpoch(asked, epoch));
};

const SELLER_READS: Readonly<Record<string, SellerRead>> = {
  '/seller/readiness': readiness,
  '/seller/offerings': offerings,
  '/seller/landing': landing,
  '/seller/activity': activity,
  '/wallets': wallets,
};

/** The seller's read a request under /api/marketplace is for, by its route after the prefix; `undefined` for any other. */
function sellerReadOf(method: string, route: string): SellerRead | undefined {
  return method === 'GET' && Object.hasOwn(SELLER_READS, route) ? SELLER_READS[route] : undefined;
}

/** Answer the request when it is one of the seller's reads: `true` once answered, `false` for any other request. */
export async function handleMarketplaceSellerReads(ctx: RequestContext): Promise<boolean> {
  const read = sellerReadOf(ctx.req.method ?? 'GET', ctx.path.slice(PREFIX.length));
  if (!read) return false;
  await answerSellerRoute(ctx.res, () => read(ctx));
  return true;
}
