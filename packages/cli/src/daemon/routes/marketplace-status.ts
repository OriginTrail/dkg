// SPDX-License-Identifier: Apache-2.0
//
// GET /api/marketplace/status (OT-RFC-27): the marketplace's status, which
// every page's epoch clock reads. It answers while buying and selling are off,
// so the marketplace routes ask it before their on/off check, and any valid
// token reads it. It reads the running epoch and the node's identity through
// the agent's chain, and the rest from the node's config and the parts that
// run; `packages/marketplace` builds the answer.

import { isHubBindingNotFoundError, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import {
  NO_FX,
  chainNameOf,
  pendingSettingsOf,
  resolveFx,
  resolveMarketplaceConfig,
  statusView,
  type MarketplaceConfig,
  type MarketplaceStatus,
} from '@origintrail-official/dkg-marketplace';
import { resolveChainConfig, type DkgConfig, type NetworkConfig } from '../../config.js';
import { jsonResponse, respondIfChainRpcTransportError, sanitizeRpcMessage } from '../http-utils.js';
import { networkMarketplaceContextGraphId } from '../marketplace-network-default.js';
import { marketplaceRestartNeeded, runningMarketplaceBlock } from '../marketplace-saved-config.js';
import type { RequestContext } from './context.js';

/** What the status is read from: the chain, the node's config and network, and what runs of the marketplace. */
export interface MarketplaceStatusSources {
  /** The agent's chain with the marketplace; null without one. */
  chain: MarketplaceChainAdapter | null;
  config: Pick<DkgConfig, 'marketplace' | 'nodeRole' | 'chain'>;
  network: Pick<NetworkConfig, 'chain'> | null | undefined;
  /** The running buyer's wallet; undefined while buying is off. */
  buyerWallet: string | undefined;
  selling: boolean;
  /** The node's operational wallets, the primary one first. */
  wallets: readonly string[];
  /** Whether the node subscribes to a graph: it subscribes to the Marketplace graph once the graph admits it. */
  subscribed: (contextGraphId: string) => boolean;
}

/** The Marketplace graph the node's settings name, or the network's when they name none; undefined for none. */
function graphIdOf(marketplace: unknown, network: unknown): string | undefined {
  const own = typeof marketplace === 'object' && marketplace !== null && 'contextGraphId' in marketplace
    ? (marketplace as { contextGraphId?: unknown }).contextGraphId
    : networkMarketplaceContextGraphId(network as object | null | undefined);
  return typeof own === 'string' && own !== '' ? own : undefined;
}

/** The wallet the settings would have the buyer pay from, while buying is off; null when they name none it can use. */
function configuredBuyerWallet(marketplace: unknown, wallets: readonly string[]): string | null {
  try {
    return resolveMarketplaceConfig(marketplace as MarketplaceConfig | undefined, wallets).buyerWallet;
  } catch {
    return null;
  }
}

/** The status, from the chain and what the daemon knows; refused as `MarketplaceOff` without a chain. */
export async function marketplaceStatus(sources: MarketplaceStatusSources): Promise<MarketplaceStatus> {
  const { chain, config } = sources;
  if (!chain) throw Object.assign(new Error('The node has no chain with the marketplace'), { code: 'MarketplaceOff' });
  const graphId = graphIdOf(config.marketplace, sources.network);
  let fx = NO_FX;
  try {
    fx = resolveFx(config.marketplace as MarketplaceConfig | undefined);
  } catch {
    // A rate the settings cannot give is no rate, as the catalog shows it.
  }
  return statusView(chain, {
    buying: sources.buyerWallet !== undefined,
    selling: sources.selling,
    role: config.nodeRole === 'core' ? 'core' : 'edge',
    chain: chainNameOf(resolveChainConfig(config, sources.network)?.chainId),
    buyerWallet: sources.buyerWallet ?? configuredBuyerWallet(config.marketplace, sources.wallets),
    graph: graphId === undefined ? null : { id: graphId, admitted: sources.subscribed(graphId) },
    fx: { ...fx },
  });
}

/**
 * The status of the running node, which reads the config's `marketplace` block as it started; with the settings
 * saved since, that it applies once it restarts, and `restartNeeded`, when the saved block differs.
 */
export async function marketplaceStatusAnswer(ctx: RequestContext): Promise<MarketplaceStatus> {
  const { agent } = ctx;
  const running = runningMarketplaceBlock(ctx.config);
  const status = await marketplaceStatus({
    chain: agent.marketplaceChain(),
    config: { ...ctx.config, marketplace: running as DkgConfig['marketplace'] },
    network: ctx.network,
    buyerWallet: ctx.marketplace?.buyerWallet,
    selling: ctx.marketplaceSeller !== undefined,
    wallets: ctx.opWallets.wallets.map((w) => w.address),
    subscribed: (id) => agent.getSubscribedContextGraphs().get(id)?.subscribed === true,
  });
  return withSavedSettings(ctx.config, status);
}

/**
 * `status`, the running node's, with the settings saved that it applies once it restarts, and `restartNeeded`, as the
 * config holds them now: a status read before a save is answered with the save beside it once it is done.
 */
export function withSavedSettings(config: Pick<DkgConfig, 'marketplace'>, status: MarketplaceStatus): MarketplaceStatus {
  const answer: MarketplaceStatus = { ...status };
  delete answer.restartNeeded;
  delete answer.pendingSettings;
  const pending = pendingSettingsOf(runningMarketplaceBlock(config), config.marketplace);
  return { ...answer, ...(marketplaceRestartNeeded(config) ? { restartNeeded: true } : {}), ...(pending ? { pendingSettings: pending } : {}) };
}

export async function handleMarketplaceStatus(ctx: RequestContext): Promise<void> {
  const { res } = ctx;
  try {
    return jsonResponse(res, 200, await marketplaceStatusAnswer(ctx));
  } catch (err) {
    if ((err as { code?: unknown }).code === 'MarketplaceOff' || isHubBindingNotFoundError(err)) {
      const error = isHubBindingNotFoundError(err) ? 'The chain has no marketplace contracts' : (err as Error).message;
      return jsonResponse(res, 503, { error, code: 'MarketplaceOff', retryable: true });
    }
    if (respondIfChainRpcTransportError(res, err, { retryable: true })) return;
    return jsonResponse(res, 500, { error: sanitizeRpcMessage(err instanceof Error ? err.message : String(err)), code: 'Error', retryable: false });
  }
}
