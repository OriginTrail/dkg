// SPDX-License-Identifier: Apache-2.0

/** What a seller (seller.ts) is made with: its services and what it reaches the chain, its backends and its offers by. */
import type { MarketplaceChainAdapter, ServiceBudget, Subscription } from '@origintrail-official/dkg-chain';
import type { Connector } from './connector.js';
import type { LandingSettings } from './landing.js';
import type { LargeRoom } from './large-calls.js';
import type { OfferAssets } from './offer-job.js';
import type { SellerCallSetting } from './seller-call.js';

export interface SellerService {
  /** The model's URN; `serviceId` is its keccak256. */
  model: string;
  serviceId: string;
  /** Wei per unit, for epochs whose price is not frozen yet. */
  pricePerUnit: bigint;
  capacity: number | null;
  provenance: 'weights-pinned' | 'upstream-claimed';
  tokenizerBundle?: string;
  connector: Connector;
  /** The connector's time limit: a request that expires sooner, and the receipt after it, is refused. `DEFAULT_BACKEND_TIMEOUT_MS` by default. */
  backendTimeoutMs?: number;
  /**
   * Whether it takes tool calls: said in its quotes. Off unless set; off too, until the node restarts, once its
   * backend refuses the seller's own minimal calls with tools as made (`ServiceBackend`).
   */
  tools?: boolean;
  /** The model's context in tokens, for a service that takes large calls (large-calls.ts); it takes none without it. */
  contextTokens?: number;
}

export interface SellerDeps {
  chain: MarketplaceChainAdapter;
  /** Where the seller's ledger and frozen prices go. */
  dir: string;
  services: SellerService[];
  /** The call services it sells (seller-call.ts). Given, even empty, its call offers are kept: withdrawn once none is named. */
  calls?: SellerCallSetting[];
  /** The operational wallet that signs receipts and offers. */
  signer: string;
  /** The node's own libp2p peer id: its offers name it, and buyers dial it. */
  peerId: string;
  /** The node's operational wallets, which send its batches; the signer's alone by default. */
  wallets?: readonly string[];
  stopServingSeconds: number;
  tickSeconds: number;
  /** The landing loop's settings; the defaults otherwise. */
  landing?: LandingSettings;
  /** Where the offers are published: the Marketplace Context Graph's Verifiable Memory. Without it, none are. */
  offers?: OfferAssets;
  /** The node's room for large calls; the one its gateway shares, by default. */
  largeRoom?: LargeRoom;
  log?: (message: string) => void;
}

/**
 * One generation of a subscription. A landing fault detaches the whole entry,
 * including pending work, even if the chain reuses a Subscription object.
 */
export interface SubscriptionEntry {
  readonly id: string;
  readonly read: Promise<Subscription | null>;
  /** Absent while the read is in flight. */
  expiry?: { epoch: number } | { missingUntil: number };
  budgets?: ServiceBudget[];
}
