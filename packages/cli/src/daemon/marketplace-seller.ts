// SPDX-License-Identifier: Apache-2.0

/**
 * The daemon's marketplace seller (OT-RFC-27): built at boot when
 * `marketplace.seller.enabled` is set and the chain has the marketplace. It
 * answers `quote` and `serve` over the messenger, and its job checks the Core
 * Node gate, keeps its offers, signed and naming the node's peer id, in the
 * Marketplace Context Graph's Verifiable Memory, one Knowledge Asset per
 * service, and lands its receipts. It sells models, and saved queries of the
 * node's query catalogs (marketplace-calls.ts) and approved Graph Computer
 * operations (marketplace-operations.ts) per call. Offers are published once the graph admits
 * the node, and at once when it does. A setting it cannot use, or seller
 * files it cannot read, leave selling off, logged, and the boot goes on. Each
 * `serve` names the peer that sent it, as its connection authenticated it: a
 * stored answer goes again only to that peer.
 */
import { join } from 'node:path';
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import {
  DEFAULT_BACKEND_TIMEOUT_MS,
  MAX_BACKEND_TIMEOUT_MS,
  PEER_LIMITS,
  Seller,
  connectorOf,
  decodeMessage,
  encodeMessage,
  refusal,
  resolveSellerConfig,
  type MarketplaceConfig,
} from '@origintrail-official/dkg-marketplace';
import { catalogQueryBackend } from './marketplace-calls.js';
import { graphOperationBackend, type GraphComputerAccess } from './marketplace-operations.js';
import { offerAssetsIn, subscribeWhenAdmitted } from './marketplace-context-graph.js';

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface MarketplaceSellerOptions {
  config: { marketplace?: unknown };
  agent: DKGAgent;
  /** The operational wallet that signs receipts and offers: the primary one. */
  signer: string | undefined;
  /** The node's operational wallets, which Operate lists. */
  wallets?: readonly string[];
  /** The node's data directory; the seller keeps its ledger and prices under `marketplace/`. */
  dataDir: string;
  log: (message: string) => void;
  /** The node's Graph Computer, which runs the operations it sells; without it, it sells none. */
  graphComputer?: GraphComputerAccess;
}

export interface MarketplaceSellerRuntime {
  seller: Seller;
  /** Stop answering and stop the job. */
  stop(): Promise<void>;
}

export async function startMarketplaceSeller(options: MarketplaceSellerOptions): Promise<MarketplaceSellerRuntime | undefined> {
  const { config, agent, signer, dataDir, log } = options;
  let resolved;
  try {
    // The block is the node config's, as read from its file: the resolver checks every setting.
    resolved = resolveSellerConfig(config.marketplace as MarketplaceConfig | undefined);
  } catch (err) {
    log(`[marketplace] ${messageOf(err)}: selling stays off`);
    return undefined;
  }
  if (!resolved) return undefined;
  const chain = agent.marketplaceChain();
  if (!chain || !signer) {
    log('[marketplace] marketplace.seller.enabled is set, but the node has no chain with the marketplace or no operational wallet: selling stays off');
    return undefined;
  }
  let services;
  try {
    services = resolved.services.map((s, i) => {
      // The seller refuses a request that expires before its backend's time limit, so it sets that limit itself; one
      // past the buyers' wait for an answer would serve answers nobody waits for.
      const timeoutMs = s.backend.timeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_BACKEND_TIMEOUT_MS) {
        throw new Error(`marketplace.seller.services[${i}].backend.timeoutMs must be a whole number of milliseconds, from 1 to ${MAX_BACKEND_TIMEOUT_MS}`);
      }
      return { ...s, connector: connectorOf({ ...s.backend, timeoutMs }), backendTimeoutMs: timeoutMs };
    });
  } catch (err) {
    log(`[marketplace] ${messageOf(err)}: selling stays off`);
    return undefined;
  }
  // Each call service runs its saved query through the node, or its operation through the node's Graph Computer; its
  // offers are kept even when none is named, to withdraw them.
  const graphComputer = options.graphComputer ?? { runtime: () => null, config: () => undefined };
  const calls = resolved.calls.map((c) => {
    const limits = { pricePerUnit: c.pricePerUnit, capacity: c.capacity, timeoutMs: c.timeoutMs, maxRows: c.maxRows, maxResultBytes: c.maxResultBytes };
    if (c.kind === 'catalog-query') return { ...limits, serviceId: c.serviceId, backend: catalogQueryBackend(agent, { contextGraphId: c.contextGraphId, query: c.query }) };
    const terms = { contextGraphId: c.contextGraphId, operationIri: c.operationIri, invokeAs: c.invokeAs, timeoutMs: c.timeoutMs };
    return { ...limits, operation: { contextGraphId: c.contextGraphId, operationIri: c.operationIri }, backend: graphOperationBackend(agent, terms, graphComputer, log) };
  });
  const contextGraphId = resolved.contextGraphId;
  let admitted = false;
  const seller = new Seller({
    chain,
    dir: join(dataDir, 'marketplace'),
    services,
    calls,
    signer,
    peerId: agent.peerId,
    stopServingSeconds: resolved.stopServingSeconds,
    tickSeconds: resolved.tickSeconds,
    landing: resolved.landing,
    ...(options.wallets ? { wallets: options.wallets } : {}),
    ...(contextGraphId ? { offers: offerAssetsIn(agent, contextGraphId, () => admitted) } : {}),
    log,
  });
  try {
    await seller.load();
  } catch (err) {
    log(`[marketplace] the seller's files under ${join(dataDir, 'marketplace')} could not be read (${messageOf(err)}): selling stays off`);
    return undefined;
  }
  const serveOn = (large: boolean) => async (payload: Uint8Array, peerId: string) => {
    let raw: unknown;
    try {
      raw = decodeMessage(payload);
    } catch {
      return encodeMessage(refusal('BadRequest', 'not JSON'));
    }
    return encodeMessage(await seller.serve(raw, peerId, large));
  };
  // Large calls have a protocol of their own, which a seller that takes none does not speak.
  const dispose = agent.registerMarketplaceHandlers({
    quote: async (payload, peerId) => encodeMessage(await seller.quote(decodeMessage(payload), peerId)),
    serve: serveOn(false),
  }, { quote: PEER_LIMITS.quoteRequestBytes, serve: PEER_LIMITS.serveRequestBytes },
  seller.large.enabled ? { handler: serveOn(true), grants: seller.large.grants } : undefined);
  seller.start();
  const stopAdmission = contextGraphId ? subscribeWhenAdmitted(agent, contextGraphId, {
    log,
    onAdmitted: () => {
      admitted = true;
      seller.pokeOffers();
    },
  }) : undefined;
  log(`[marketplace] selling ${services.length} service(s) and ${calls.length} call service(s); receipts signed by ${signer}`);
  return {
    seller,
    async stop() {
      stopAdmission?.();
      dispose();
      await seller.stop();
    },
  };
}
