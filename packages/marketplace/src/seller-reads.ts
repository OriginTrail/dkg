// SPDX-License-Identifier: Apache-2.0

/**
 * What the node API's seller reads return (OT-RFC-27), each typed with the answer the Operate pages read, which they
 * import from here:
 *   - what selling needs (`Readiness`), as the node stands now: it answers while selling is off;
 *   - each service the node sells (`SellerServicesAnswer`), models and call services alike: its listing, its backend,
 *     this and the next epoch's price, the other sellers' prices while buying is on, and this epoch's calls and buyers;
 *   - landing (`LandingPage`): this epoch's receipts by the state each is in now and what they are worth, what landing
 *     needs, the batches whose fate is known, reverted ones too, and the landing settings the seller runs with;
 *   - every wallet of the node with its roles and funds (`WalletsAnswer`).
 * The node has no fixed wallet for gas or for offers: each landing, offer and extension is sent from an operational
 * wallet that has what it needs, so a wallet carries roles. A backend's state, like a listing's last failure, is kept
 * in memory since the node started. Amounts are decimal strings of wei with `…Trac` siblings (`…Ether` for ETH); times
 * are chain seconds, but a backend's, which are this host's clock in seconds.
 */
import { ethers } from 'ethers';
import { SERVICE_CLASS_INFERENCE, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { callTargetOf, type CatalogQueryDefinition } from './calls.js';
import type { Gateway } from './gateway.js';
import { DEFAULT_LANDING } from './landing.js';
import type { BatchRecord, ReceiptState, SellerLedger } from './ledger.js';
import type { OfferQuad } from './offer-codec.js';
import { TERM_EPOCHS, type Listing } from './offer-job.js';
import { CALL_OFFERS, callServiceOfferQuads, type CallServiceOffer, type OfferedCall } from './offers-call.js';
import { serviceIdOf, serviceOfferQuads, type ServiceOffer } from './offers.js';
import { batchView, gateView, landingView } from './operate.js';
import type { SellerCallService } from './seller-call.js';
import { DEFAULT_BACKEND_TIMEOUT_MS, type Seller, type SellerService } from './seller.js';
import type { ServiceEdit } from './settings.js';
import { amount } from './views.js';

export interface SellerActivityAnswer {
  epoch: number;
  pruned: boolean;
  calls: {
    callId: string;
    at: number;
    serviceId: string;
    subscriptionId: string;
    budgetIndex: number;
    buyer: string | null;
    units: number;
    value: string;
    valueTrac: string;
    state: ReceiptState;
    tx: string | null;
    counted: string | null;
    countedTrac: string | null;
    fault?: string;
  }[];
}

/** Project only receipt activity fields. Request contents and signatures stay in the ledger. */
export function sellerActivityView(ledger: SellerLedger, epoch: number): SellerActivityAnswer {
  const { pruned, receipts } = ledger.activitySnapshot(epoch);
  return {
    epoch,
    pruned,
    calls: receipts.map(row => ({
      callId: row.requestDigest,
      at: row.completedAt,
      serviceId: row.serviceId,
      subscriptionId: row.subscriptionId,
      budgetIndex: row.budgetIndex,
      buyer: row.buyer ?? null,
      units: Number(row.units),
      ...amount('value', BigInt(row.valueWei)),
      state: row.state,
      tx: row.state === 'landed' ? row.tx ?? null : null,
      ...(row.counted === undefined ? { counted: null, countedTrac: null } : amount('counted', row.counted)),
      ...(row.state === 'refused' && row.fault !== undefined ? { fault: row.fault } : {}),
    })),
  };
}

/** How many batches the landing page lists, newest first. */
const RECENT_BATCHES = 50;
/** How many of the newest landed batches a batch's gas is averaged over. */
const GAS_SAMPLE = 20;
/** The gas a landing batch is taken to need before a batch of the node's own has landed: an estimate. */
export const DEFAULT_BATCH_GAS = 1_000_000n;
const RECEIPT_STATES: readonly ReceiptState[] = ['served', 'sent', 'landed', 'refused', 'missed'];

/** An operational wallet and its funds. */
export interface OperationalWallet {
  address: string;
  eth: string;
  ethEther: string;
  trac: string;
  tracTrac: string;
}

/** `GET /seller/readiness`: what selling needs, each as the node stands now. It answers while selling is off. */
export interface Readiness {
  epoch: number;
  role: 'core' | 'edge';
  /** The node's identity on chain, which it sells as; `null` without one. */
  identityId: number | null;
  selling: boolean;
  stake: string;
  stakeTrac: string;
  minimumStake: string;
  minimumStakeTrac: string;
  shardingTable: boolean;
  /** The Marketplace Context Graph, where offers are published, and whether it admitted this node; `null` without one. */
  graph: { id: string; admitted: boolean } | null;
  /** The operational wallets, and about how many landing batches their ETH covers at the base fee now. */
  operational: { wallets: OperationalWallet[]; batches: number };
  /**
   * About what publishing or extending one offer costs for `TERM_EPOCHS` epochs at the stake-weighted ask, paid by an
   * operational wallet that holds it, gas aside: no Conviction discount covers an extension. Read from the bytes of an
   * offer the node published, or else of the longest it would publish now: a model's, or a call service's whose
   * definition can be sold. While selling is off, a model's sizes it: a call service's definition is read once selling runs.
   */
  offerCost: string;
  offerCostTrac: string;
  /** The services the seller sells, models and call services, or those the settings list while selling is off. */
  services: number;
  /** Whether the node has a proof score this epoch: landing needs one, listing does not. */
  proved: boolean;
  /** Where stake is added; the node knows of none. */
  stakingUrl: string | null;
}

/** What the node sells as a service: a model, a saved query of a graph's catalog, or an approved Graph Computer operation. */
export type SellerServiceKind = 'model' | 'catalog-query' | 'graph-operation';

/** A saved query's parameter, as its catalog defines it. */
export type CallParameter = CatalogQueryDefinition['parameters'][number];

/**
 * A service's backend, by this host's clock in seconds. A model's: answering or not, as its last call went, its host,
 * and when. A call service's: up while its definition, as last read, can be sold, and down while it cannot; it has no host.
 */
export interface BackendStatus {
  state: 'up' | 'down';
  /** The backend's host and port, never its path, query or key; empty when the backend has no address. */
  host: string;
  /**
   * When its state was last read, or the node's start before it was: a model's last buyer's call or check; a call
   * service's last read of its definition.
   */
  checkedAt: number;
  /** When it last answered a buyer's call, or a model's a check, since the node started; `null` before it has. */
  lastAnsweredAt: number | null;
  /**
   * A model's, to the node-admin token alone (`SellerServicesViewOptions`): why its last call or check failed, in the
   * backend's or the node's words, which may quote what a buyer's call carried; absent while the last answered.
   */
  problem?: string;
}

/** Another seller's price for the same service this epoch. */
export interface OtherSellerPrice {
  seller: number;
  price: string;
  priceTrac: string;
}

/** `GET /seller/offerings`: one service the node sells. */
export interface OfferingDetail {
  serviceId: string;
  kind: SellerServiceKind;
  /**
   * The model's name, its URN after the last colon; or the saved query's or program's name, as its definition was last
   * read or published, and else its service id.
   */
  name: string;
  /**
   * The model's URN, or the IRI a call service sells: its saved query's or operation's; empty for a saved query whose
   * definition was never read or published.
   */
  target: string;
  unit: 'token' | 'call';
  /** A call service's definition's description, when it has one. */
  description?: string;
  /** Its offer in the catalog; `null` while the node runs without the job that publishes offers. */
  listing: Listing | null;
  /** Paused or withdrawn by the operator: it serves no new calls (seller-actions.ts). The actions act on models only. */
  paused: boolean;
  backend: BackendStatus;
  /** A model's: whether it takes tool calls now: its settings say so, and its backend has not refused them since the node started. */
  tools?: boolean;
  /** A model's. */
  provenance?: 'weights-pinned' | 'upstream-claimed';
  /** A call service's: the context graph its definition names. */
  contextGraphId?: string;
  /** A saved query's: the parameters a buyer gives values for. */
  parameters?: CallParameter[];
  /** Calls taken at once, as its offer states it; `null` when the settings state none. */
  capacity: number | null;
  /** Its backend's time limit, in milliseconds. */
  timeoutMs: number;
  /** A call service's: a call's output, at most this many rows and bytes. */
  maxRows?: number;
  maxResultBytes?: number;
  /** This epoch's price, frozen, and the next epoch's, in wei per unit. */
  price: string;
  priceTrac: string;
  nextPrice: string;
  nextPriceTrac: string;
  /** Whether the next price is the settings' own, which every later epoch keeps; a price set for the next epoch holds for it alone. */
  standing: boolean;
  /**
   * Other sellers of the service this epoch, in the sharding table, cheapest first; `null` while buying is off, since
   * only the buyer reads them, or while the offers cannot be read.
   */
  others: OtherSellerPrice[] | null;
  /** This epoch's calls, and the buyers they came from: one subscription per buyer and epoch. */
  demand: { calls: number; buyers: number };
  /** The offer as last published; `null` before one is. */
  offer: { kaId: string | null; validUntilEpoch: number | null; signedAt: number | null } | null;
  /** Its settings as saved to the node config, where they differ from those it runs with: applied once the node restarts. */
  pendingSettings?: ServiceEdit;
  /** On the answer to a write: whether the node config holds changes the running node applies only once it restarts. */
  restartNeeded?: boolean;
}

export interface SellerServicesAnswer {
  epoch: number;
  services: OfferingDetail[];
}

/** This epoch's receipts by the state each is in now, as the ledger counts them: one state at a time, not running totals. */
export interface ReceiptStates {
  served: number;
  sent: number;
  landed: number;
  refused: number;
  missed: number;
}

/** A batch whose fate is known: landed, or reverted, whose receipts went back to be landed again. Its gas is not kept once it reverts. */
export interface LandingBatch {
  tx: string;
  at: number;
  items: number;
  value: string;
  valueTrac: string;
  counted: string;
  countedTrac: string;
  gasUsed: number;
  reverted: boolean;
}

/** The landing settings the seller runs with, in the node config's own names (`marketplace.seller`). */
export interface LandingSettingsView {
  /** A batch lands this often from the epoch's start (`landing.landingIntervalMinutes`). */
  landingIntervalMinutes: number;
  /** And sooner, once a budget's unlanded value reaches this share of what it has left; 0 turns it off (`landing.nearLimitShare`). */
  nearLimitShare: number;
  /** New calls stop this long before the epoch ends (`stopServingSeconds`). */
  stopServingSeconds: number;
}

/** What the last landing tick did: why it stopped, or the batches it landed. */
export type LandingTickView = ReturnType<typeof landingView>;

/** `GET /seller/landing`: this epoch's receipts by state, what landing needs, the batches, and the landing settings. */
export interface LandingPage {
  epoch: number;
  endsAt: number;
  /** The receipts not landed yet, served or sent, and what they are worth: what the node holds. */
  waiting: { receipts: number; value: string; valueTrac: string };
  nextLandingAt: number;
  /** Whether the node has a proof score this epoch, without which a batch reverts. */
  proved: boolean;
  /** The operational wallets' ETH together, and about how many batches it covers at the base fee now. */
  gas: { wallets: number; eth: string; ethEther: string; batches: number };
  thisEpoch: {
    receipts: ReceiptStates;
    landed: { value: string; valueTrac: string; batches: number };
    counted: { value: string; valueTrac: string };
    /** What the receipts the chain refused, and those the epoch ended on before they landed, were worth. */
    refused: { value: string; valueTrac: string };
    missed: { value: string; valueTrac: string };
  };
  batches: LandingBatch[];
  /** The chain's explorer, for a batch's transaction; `null` when the node knows none. */
  explorer: string | null;
  settings: LandingSettingsView;
  /** The landing settings as saved to the node config, where they differ from those the seller runs with: applied once the node restarts. */
  pendingSettings?: LandingSettingsView;
  /** On the answer to a write: whether the node config holds changes the running node applies only once it restarts. */
  restartNeeded?: boolean;
  lastLanding: LandingTickView | null;
}

/**
 * What a wallet of the node is for: operational (landings, offers and extensions, each sent from one that has the
 * funds), the wallet buying pays from, the admin wallet of the node's identity, or a publisher key, which the
 * marketplace does not use.
 */
export type WalletRole = 'operational' | 'buyer' | 'admin' | 'publisher';

export interface NodeWallet {
  address: string;
  roles: WalletRole[];
  trac: string;
  tracTrac: string;
  eth: string;
  ethEther: string;
}

/** `GET /wallets`: every wallet of the node, once each, with its roles and funds. */
export interface WalletsAnswer {
  wallets: NodeWallet[];
}

/** About how many landing batches `eth` pays for at `gasPrice`: each at the average gas of the batches given, or `DEFAULT_BATCH_GAS`. */
export function batchesCovered(eth: bigint, gasPrice: bigint, landed: readonly BatchRecord[]): number {
  const used = landed.flatMap((b) => (b.gasUsed === undefined ? [] : [BigInt(b.gasUsed)])).slice(0, GAS_SAMPLE);
  const gas = used.length > 0 ? used.reduce((a, b) => a + b, 0n) / BigInt(used.length) : DEFAULT_BATCH_GAS;
  const each = gas * gasPrice;
  return each > 0n ? Number(eth / each) : 0;
}

/** The bytes of quads written as N-Quads: about what an offer's asset stores. */
function quadsBytes(quads: readonly OfferQuad[]): bigint {
  const text = quads
    .map((q) => `<${q.subject}> <${q.predicate}> ${q.object.startsWith('"') ? q.object : `<${q.object}>`} .\n`)
    .join('');
  return BigInt(new TextEncoder().encode(text).length);
}

/** The bytes of an offer's quads, written as N-Quads: about what its asset stores. */
export function offerBytes(offer: ServiceOffer): bigint {
  return quadsBytes(serviceOfferQuads(offer));
}

/** The bytes of a call service's offer's quads, as `offerBytes` counts a model's. */
export function callOfferBytes(offer: CallServiceOffer): bigint {
  return quadsBytes(callServiceOfferQuads(offer));
}

/** The gas price landing pays about: the base fee now, or the landing's ceiling on a chain that says none. */
async function gasPriceOf(chain: MarketplaceChainAdapter, ceiling: bigint): Promise<bigint> {
  const fee = await chain.getBaseFee();
  return fee !== null && fee > 0n ? fee : ceiling;
}

async function fundsOf(chain: MarketplaceChainAdapter, wallets: readonly string[]): Promise<Array<{ address: string; eth: bigint; trac: bigint }>> {
  return Promise.all(wallets.map(async (address) => ({ address, ...(await chain.getWalletBalances(address)) })));
}

/** What every offer the node would sign now carries, its prices and signature as long as they come: what sizes its quads. */
function signedLike(seller: bigint, serviceId: string, peerId: string, times: { epoch: number; now: number }) {
  const most = (1n << 96n) - 1n;
  return {
    seller, serviceId, peerId, pricePerUnit: most, priceEpoch: times.epoch, nextPricePerUnit: most, validUntilEpoch: times.epoch + TERM_EPOCHS,
    withdrawn: false, signedAt: times.now, signature: `0x${'f'.repeat(130)}`,
  };
}

/** An offer of `model` as the node would sign it now. */
function offerLike(model: string, seller: bigint, peerId: string, times: { epoch: number; now: number }): ServiceOffer {
  return {
    ...signedLike(seller, serviceIdOf(model), peerId, times), serviceClass: SERVICE_CLASS_INFERENCE, unit: 'token', model, provenance: 'upstream-claimed',
    capacity: null,
  };
}

/** A call service's offer as the node would sign it now. */
function callOfferLike(offered: OfferedCall, seller: bigint, peerId: string, times: { epoch: number; now: number }): CallServiceOffer {
  return { ...signedLike(seller, offered.serviceId, peerId, times), ...CALL_OFFERS.terms(offered) };
}

export interface ReadinessInput {
  chain: MarketplaceChainAdapter;
  role: 'core' | 'edge';
  /** The node's operational wallets. */
  wallets: readonly string[];
  /** The seller, while selling is on. */
  seller?: Seller;
  /** The models the settings list, read while selling is off. */
  models: readonly string[];
  /** How many call services the settings list, read while selling is off; none unless given. */
  calls?: number;
  graph: { id: string; admitted: boolean } | null;
  /** The node's libp2p peer id, which an offer names. */
  peerId: string;
}

export async function readinessView(input: ReadinessInput): Promise<Readiness> {
  const { chain, seller } = input;
  const [times, identityId] = await Promise.all([chain.getEpochTimes(), chain.getIdentityId()]);
  const models = seller ? [...seller.services.values()].map((s) => s.model) : [...input.models];
  const callIds = seller?.calls.listed() ?? [];
  const calls = seller ? callIds.length : (input.calls ?? 0);
  // The bytes of an offer it published, of either kind, or else of the longest it would publish.
  const published = seller && ([...seller.services.keys()].map((id) => seller.offers?.publishedOf(id)).find((p) => p !== undefined)
    ?? callIds.map((id) => seller.callOffers?.publishedOf(id)).find((p) => p !== undefined));
  const longest = models.reduce((a, b) => (b.length > a.length ? b : a), '');
  const sized = () => [
    offerBytes(offerLike(longest, identityId, input.peerId, times)),
    ...(seller?.calls.offered() ?? []).map((o) => callOfferBytes(callOfferLike(o, identityId, input.peerId, times))),
  ].reduce((a, b) => (b > a ? b : a));
  const [gate, score, funds, gasPrice, bytes] = await Promise.all([
    gateView(chain, identityId),
    identityId > 0n ? chain.getNodeEpochScore(times.epoch, identityId) : 0n,
    fundsOf(chain, input.wallets),
    gasPriceOf(chain, (seller?.landing ?? DEFAULT_LANDING).baseFeeCeiling),
    published ? chain.getKnowledgeAssetUpdateContext(BigInt(published.kaId)).then((c) => c.byteSize) : sized(),
  ]);
  const offerCost = await chain.getRequiredPublishTokenAmount(bytes, TERM_EPOCHS);
  return {
    epoch: times.epoch,
    role: input.role,
    identityId: identityId > 0n ? Number(identityId) : null,
    selling: seller !== undefined,
    stake: gate.stake,
    stakeTrac: gate.stakeTrac,
    minimumStake: gate.minimumStake,
    minimumStakeTrac: gate.minimumStakeTrac,
    shardingTable: gate.shardingTable,
    graph: input.graph,
    operational: {
      wallets: funds.map((w) => ({ address: w.address, ...amount('eth', w.eth, 'Ether'), ...amount('trac', w.trac) })),
      batches: batchesCovered(funds.reduce((sum, w) => sum + w.eth, 0n), gasPrice, seller?.ledger.landedBatches(GAS_SAMPLE) ?? []),
    },
    ...amount('offerCost', offerCost),
    services: models.length + calls,
    proved: score > 0n,
    stakingUrl: null,
  };
}

/** Per service, this epoch's calls and the subscriptions they came from, from the ledger. */
function demandOf(seller: Seller, epoch: number): Map<string, { calls: number; buyers: Set<string> }> {
  const demand = new Map<string, { calls: number; buyers: Set<string> }>();
  for (const state of RECEIPT_STATES) {
    for (const call of seller.ledger.inState(state, epoch)) {
      const id = call.request.serviceId.toLowerCase();
      const d = demand.get(id) ?? { calls: 0, buyers: new Set<string>() };
      d.calls++;
      d.buyers.add(call.subscriptionId.toLowerCase());
      demand.set(id, d);
    }
  }
  return demand;
}

/**
 * Per service, models' and call services' alike, the other sellers' prices in `epoch`, cheapest first, of sellers in
 * the sharding table, as the gateway's router reads offers.
 */
async function othersOf(gateway: Gateway, self: bigint, epoch: number): Promise<Map<string, OtherSellerPrice[]>> {
  const members = new Map<bigint, boolean>();
  const offers = new Map<string, Array<{ seller: bigint; price: bigint }>>();
  const [models, calls] = await Promise.all([gateway.router.offersOf([epoch]), gateway.router.callOffersOf([epoch])]);
  for (const o of [...models, ...calls]) {
    if (o.seller === self) continue;
    if (!members.has(o.seller)) members.set(o.seller, await gateway.chain.isShardingTableMember(o.seller));
    if (!members.get(o.seller)) continue;
    const id = o.serviceId.toLowerCase();
    offers.set(id, [...(offers.get(id) ?? []), { seller: o.seller, price: o.pricePerUnit }]);
  }
  const others = new Map<string, OtherSellerPrice[]>();
  for (const [id, list] of offers) {
    others.set(id, list.sort((a, b) => (a.price < b.price ? -1 : a.price > b.price ? 1 : 0)).map((o) => ({ seller: Number(o.seller), ...amount('price', o.price) })));
  }
  return others;
}

const secondsOf = (ms: number) => Math.floor(ms / 1_000);

async function offeringDetail(
  seller: Seller,
  service: SellerService,
  epoch: number,
  demand: Map<string, { calls: number; buyers: Set<string> }>,
  others: Map<string, OtherSellerPrice[]> | undefined,
  nodeAdmin: boolean,
): Promise<OfferingDetail> {
  const id = service.serviceId.toLowerCase();
  const { price, nextPrice } = await seller.pricesOf(id);
  const backend = seller.backends.get(id)!;
  const published = seller.offers?.publishedOf(id);
  const d = demand.get(id);
  return {
    serviceId: id,
    kind: 'model',
    name: service.model.slice(service.model.lastIndexOf(':') + 1) || service.model,
    target: service.model,
    unit: 'token',
    listing: seller.offers ? seller.offers.listingOf(id, epoch) : null,
    paused: seller.offers?.states.serves(id) === false,
    backend: {
      state: backend.state,
      host: service.connector.host ?? '',
      checkedAt: secondsOf(backend.checkedAt),
      lastAnsweredAt: backend.lastAnsweredAt === null ? null : secondsOf(backend.lastAnsweredAt),
      ...(nodeAdmin && backend.problem ? { problem: backend.problem } : {}),
    },
    tools: backend.takesTools,
    provenance: service.provenance,
    capacity: service.capacity,
    timeoutMs: service.backendTimeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS,
    ...amount('price', price),
    ...amount('nextPrice', nextPrice),
    standing: nextPrice === service.pricePerUnit,
    others: others ? (others.get(id) ?? []) : null,
    demand: { calls: d?.calls ?? 0, buyers: d?.buyers.size ?? 0 },
    offer: published ? { kaId: published.kaId, validUntilEpoch: published.offer.validUntilEpoch, signedAt: published.offer.signedAt } : null,
  };
}

/**
 * A call service's detail: its definition as read now, or else as its offer was last published, which names what it
 * sold while it cannot be sold now.
 */
async function callOfferingDetail(
  seller: Seller,
  service: SellerCallService,
  epoch: number,
  demand: Map<string, { calls: number; buyers: Set<string> }>,
  others: Map<string, OtherSellerPrice[]> | undefined,
): Promise<OfferingDetail> {
  const id = service.serviceId;
  const { price, nextPrice } = await seller.pricesOf(id);
  const sold = seller.calls.definitionOf(id);
  const published = seller.callOffers?.publishedOf(id);
  const definition = sold ?? published?.offer.definition;
  const graph = definition?.contextGraphId ?? service.operation?.contextGraphId;
  const times = seller.calls.timesOf(id);
  const answeredAt = times?.answeredAt ?? null;
  const d = demand.get(id);
  return {
    serviceId: id,
    kind: definition?.kind ?? (service.operation ? 'graph-operation' : 'catalog-query'),
    name: definition?.name ?? id,
    target: definition ? callTargetOf(definition) : (service.operation?.operationIri ?? ''),
    unit: 'call',
    ...(definition?.description ? { description: definition.description } : {}),
    listing: seller.listingOf(id, epoch),
    paused: false,
    backend: {
      state: sold ? 'up' : 'down',
      host: '',
      checkedAt: secondsOf(times?.checkedAt ?? Date.now()),
      lastAnsweredAt: answeredAt === null ? null : secondsOf(answeredAt),
    },
    ...(graph ? { contextGraphId: graph } : {}),
    ...(definition?.kind === 'catalog-query' ? { parameters: definition.parameters } : {}),
    capacity: service.capacity,
    timeoutMs: service.timeoutMs,
    maxRows: service.maxRows,
    maxResultBytes: service.maxResultBytes,
    ...amount('price', price),
    ...amount('nextPrice', nextPrice),
    standing: nextPrice === service.pricePerUnit,
    others: others ? (others.get(id) ?? []) : null,
    demand: { calls: d?.calls ?? 0, buyers: d?.buyers.size ?? 0 },
    offer: published ? { kaId: published.kaId, validUntilEpoch: published.offer.validUntilEpoch, signedAt: published.offer.signedAt } : null,
  };
}

/** Who reads `sellerServicesView`. */
export interface SellerServicesViewOptions {
  /**
   * The caller holds the node-admin token. Only then does a model's backend carry its `problem`: a backend's words may
   * quote what a buyer's call carried, which no other buyer or agent may read. Any other caller sees its state alone.
   */
  nodeAdmin?: boolean;
}

/** Every service the seller sells, models then call services; the other sellers' prices from the gateway, while buying is on. */
export async function sellerServicesView(seller: Seller, gateway?: Gateway, options: SellerServicesViewOptions = {}): Promise<SellerServicesAnswer> {
  const [{ epoch }, identityId] = await Promise.all([seller.chain.getEpochTimes(), seller.chain.getIdentityId()]);
  // A read of the offers that fails leaves the other sellers' prices unknown, and the services shown.
  const others = gateway ? await othersOf(gateway, identityId, epoch).catch(() => undefined) : undefined;
  const demand = demandOf(seller, epoch);
  const nodeAdmin = options.nodeAdmin === true;
  const services = await Promise.all([
    ...[...seller.services.values()].map((s) => offeringDetail(seller, s, epoch, demand, others, nodeAdmin)),
    ...seller.calls.listed().map((id) => callOfferingDetail(seller, seller.calls.services.get(id)!, epoch, demand, others)),
  ]);
  return { epoch, services };
}

/** What the landing page shows beside the seller: the chain's explorer, and when new calls stop, from the settings the seller runs with. */
export interface LandingPageInput {
  explorer: string | null;
  stopServingSeconds: number;
}

/** Landing, as the seller runs it. */
export async function landingPageView(seller: Seller, input: LandingPageInput): Promise<LandingPage> {
  const chain = seller.chain;
  const [times, identityId] = await Promise.all([chain.getEpochTimes(), chain.getIdentityId()]);
  const { landing } = seller;
  const { explorer, stopServingSeconds } = input;
  const [score, funds, gasPrice] = await Promise.all([
    identityId > 0n ? chain.getNodeEpochScore(times.epoch, identityId) : 0n,
    fundsOf(chain, seller.wallets),
    gasPriceOf(chain, landing.baseFeeCeiling),
  ]);
  const { summary, batches } = seller.ledger.epochReport(times.epoch);
  const eth = funds.reduce((sum, w) => sum + w.eth, 0n);
  const valueIn = (state: ReceiptState) => seller.ledger.inState(state, times.epoch).reduce((v, c) => v + BigInt(c.receipt.valueWei), 0n);
  return {
    epoch: times.epoch,
    endsAt: times.endsAt,
    waiting: { receipts: summary.counts.served + summary.counts.sent, ...amount('value', BigInt(summary.heldValue)) },
    nextLandingAt: seller.nextLandingAt(times),
    proved: score > 0n,
    gas: { wallets: funds.length, ...amount('eth', eth, 'Ether'), batches: batchesCovered(eth, gasPrice, seller.ledger.landedBatches(GAS_SAMPLE)) },
    thisEpoch: {
      receipts: { ...summary.counts },
      landed: { ...amount('value', BigInt(summary.landedValue)), batches: batches.filter((b) => b.state === 'landed').length },
      counted: amount('value', BigInt(summary.counted)),
      refused: amount('value', valueIn('refused')),
      missed: amount('value', valueIn('missed')),
    },
    batches: seller.ledger.resolvedBatches(RECENT_BATCHES).map((b) => ({ ...batchView(b), reverted: b.state === 'reverted' })),
    explorer,
    settings: { landingIntervalMinutes: landing.landingIntervalMinutes, nearLimitShare: landing.nearLimitShare, stopServingSeconds },
    lastLanding: seller.lastLanding ? landingView(seller.lastLanding) : null,
  };
}

export interface WalletsInput {
  chain: MarketplaceChainAdapter;
  operational: readonly string[];
  /** The wallet buying pays from, while buying is on. */
  buyer?: string;
  /** The admin wallet of the node's identity, when the node holds it. */
  admin?: string;
  publishers: readonly string[];
}

/** Every wallet of the node, once each, with its roles in this order and its funds. */
export async function walletsView(input: WalletsInput): Promise<WalletsAnswer> {
  const byAddress = new Map<string, { address: string; roles: WalletRole[] }>();
  const add = (address: string, role: WalletRole) => {
    const checksummed = ethers.getAddress(address);
    const wallet = byAddress.get(checksummed) ?? { address: checksummed, roles: [] };
    if (!wallet.roles.includes(role)) wallet.roles.push(role);
    byAddress.set(checksummed, wallet);
  };
  for (const address of input.operational) add(address, 'operational');
  if (input.buyer) add(input.buyer, 'buyer');
  if (input.admin) add(input.admin, 'admin');
  for (const address of input.publishers) add(address, 'publisher');
  const wallets = await Promise.all([...byAddress.values()].map(async (w) => {
    const { eth, trac } = await input.chain.getWalletBalances(w.address);
    return { address: w.address, roles: w.roles, ...amount('trac', trac), ...amount('eth', eth, 'Ether') };
  }));
  return { wallets };
}
