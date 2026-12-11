// The answers of the routes the node does not have yet (pending-routes.ts),
// in the node's own conventions: amounts are decimal strings of wei, each
// with a `…Trac` sibling in whole tokens (`…Ether` for ETH); times are chain
// seconds. The fixture node answers them; a node will once they are built.
import type { Fx, LandingReport, Listing, Plan, PlanRequest, Provenance, ServiceRequest, Source } from './types.js';

export type NodeRole = 'core' | 'edge';

/** `GET /status`: what every page's epoch clock reads, and what Overview says of the node. Answers while the marketplace is off. */
export interface MarketplaceStatus {
  /** Buying: the marketplace is on. */
  buying: boolean;
  selling: boolean;
  role: NodeRole;
  epoch: number;
  startsAt: number;
  endsAt: number;
  epochSeconds: number;
  chain: { chainId: number; name: string };
  buyerWallet: string | null;
  /** The node's identity on chain: what it sells as. */
  identityId: number | null;
  /** The Marketplace graph, where offers are published, and whether it admitted this node. */
  graph: { id: string; admitted: boolean } | null;
  fx: Fx;
  /**
   * Whether the node config holds marketplace changes the running node has not applied: the node reads its
   * marketplace config when it starts, so they apply when it restarts. `pendingSettings` are those of the settings
   * `PUT /settings` writes, as saved. A write that changes the config answers `restartNeeded` too.
   */
  restartNeeded?: boolean;
  pendingSettings?: SettingsRequest;
}

/** `PUT /settings`: the marketplace settings in the node config. Only what is named changes. It answers the status. */
export interface SettingsRequest { buying?: boolean; selling?: boolean; tracUsd?: number | null }

/** `PUT /seller/offerings/:serviceId`: a service's settings in the node config. Only what is named changes. */
export type ServiceEdit = Partial<Pick<SellerService, 'tools' | 'capacity' | 'timeoutMs' | 'maxRows' | 'maxResultBytes'>> & { baseUrl?: string };

export type AlertKind = 'budget-ceiling' | 'offer-unlisted' | 'backend-down' | 'renewal-refused' | 'receipts-at-risk' | 'wallet-low';

/** One thing that needs the operator: raised once per epoch, with its cause. The words are the page's, by kind. */
export interface Alert {
  id: string;
  kind: AlertKind;
  tone: 'warning' | 'danger';
  epoch: number;
  raisedAt: number;
  /** The service it is about, if any. */
  serviceId?: string;
  /** The values its words name: an amount, a time, a count. */
  facts: Record<string, string | number>;
}

export interface AlertsAnswer { epoch: number; alerts: Alert[] }

/** What a backend check found: answering or not, when it was checked, and when the backend last answered. */
export interface BackendCheck { serviceId: string; state: 'up' | 'down'; checkedAt: number; lastAnsweredAt: number | null }

/** One step of what the renewal job will pay: an epoch, or a run of them. */
export interface PayStep {
  fromEpoch: number;
  /** The last epoch of the run; null for "after", which is open. */
  toEpoch: number | null;
  /** Paid already; scheduled to be paid when the epoch starts; refused as things stand; or nothing funded. */
  state: 'paid' | 'scheduled' | 'refused' | 'none';
  /** When the first of these epochs starts. */
  at: number;
  /** What each epoch costs, and what the run costs in all. */
  each?: string;
  eachTrac?: string;
  total?: string;
  totalTrac?: string;
  budgets?: number;
  source?: Source;
  /** The refusal the node would meet, as a code. */
  refusal?: string;
}

/** `GET /plan/schedule`: every payment the renewal job will make, and the epoch after which it stops. */
export interface PaySchedule {
  epoch: number;
  renew: boolean;
  renewUntilEpoch: number | null;
  steps: PayStep[];
  /** What the plan's source holds now, to set against the steps. */
  sourceHolds: { trac: string; tracTrac: string } | null;
}

/**
 * `POST /plan/changes`: a plan from an epoch on, never the running one, and,
 * only when asked, what to add to the running epoch now. The node pays
 * nothing for the running epoch unless `addNow` names it. An addition goes
 * with a key (`idempotencyKey`): the node sends it at most once for its key,
 * so a retry with the same key cannot pay it twice, and refuses one without
 * as `IdempotencyKeyRequired`, before anything is sent.
 */
export type PlanChangeRequest = { plan: PlanRequest; fromEpoch: number } & (
  | { addNow?: undefined; idempotencyKey?: undefined }
  | { addNow: { epoch: number; services: ServiceRequest[] }; idempotencyKey: string }
);

export interface PlanChangeAnswer {
  plan: Plan;
  fromEpoch: number;
  schedule: PaySchedule;
  /** What was added to the running epoch, when asked. */
  addedNow?: { epoch: number; txHash: string; cost: string; costTrac: string };
}

/** `GET /seller/earnings`: how this node is paid, this epoch (an estimate until it ends) and the epochs before. */
export interface Earnings {
  epoch: number;
  endsAt: number;
  served: { calls: number; value: string; valueTrac: string };
  landed: { receipts: number; value: string; valueTrac: string };
  counted: { value: string; valueTrac: string };
  /** What buyers funded the epoch's pool with so far. */
  pool: { value: string; valueTrac: string };
  /**
   * This node's share of the pool, as the chain computes it (QueryInferenceSettlement.queryInferenceGross): its counted
   * value R against every node's ΣR, and its value at its stake factor (QueryInferenceScore) against every node's,
   * blended by the epoch's λ: (1 − λ) · R/ΣR + λ · QIS/ΣQIS. With no value at a stake factor on the network, the
   * second part takes the first's share.
   */
  share: {
    /** λ in basis points: the epoch takes it when its first value counts, and keeps it. */
    lambdaBps: number;
    counted: string;
    countedTrac: string;
    networkCounted: string;
    networkCountedTrac: string;
    weighted: string;
    weightedTrac: string;
    networkWeighted: string;
    networkWeightedTrac: string;
    byValueBps: number;
    byWeightedBps: number;
    blendedBps: number;
  };
  /** The estimated reward, gross, and its split. */
  reward: { value: string; valueTrac: string };
  /** Whether this node has a proof score in the epoch: without one, the chain pays it no reward for the epoch. */
  proved: boolean;
  operatorFeeBps: number;
  operator: { value: string; valueTrac: string };
  delegators: { value: string; valueTrac: string };
  /** Receipts served this epoch that have not landed. */
  waiting: { receipts: number; value: string; valueTrac: string };
  ended: Array<{
    epoch: number;
    pool: string; poolTrac: string;
    landed: string; landedTrac: string;
    shareBps: number;
    reward: string; rewardTrac: string;
    operatorFee: string; operatorFeeTrac: string;
    gas: string; gasEther: string;
  }>;
  costs: {
    landing: { batches: number; gas: string; gasEther: string };
    offers: { extended: number; trac: string; tracTrac: string };
  };
}

// ── selling ─────────────────────────────────────────────────────────────────

/**
 * An operational wallet. The node has no fixed wallet for gas or for offers: it sends each landing, offer and extension
 * from an operational wallet that has what that send needs.
 */
export interface OperationalWallet { address: string; eth: string; ethEther: string; trac: string; tracTrac: string }

/** `GET /seller/readiness`: what selling needs, each as the node stands now. Answers while selling is off. */
export interface Readiness {
  epoch: number;
  role: NodeRole;
  identityId: number | null;
  selling: boolean;
  stake: string;
  stakeTrac: string;
  minimumStake: string;
  minimumStakeTrac: string;
  shardingTable: boolean;
  /** The Marketplace graph and whether it admitted this node. */
  graph: { id: string; admitted: boolean } | null;
  /** The operational wallets, and about how many landing batches their ETH covers at this epoch's gas. */
  operational: { wallets: OperationalWallet[]; batches: number };
  /** What publishing or extending an offer costs: paid from an operational wallet that holds it, with gas. */
  offerCost: string;
  offerCostTrac: string;
  services: number;
  /** Whether the node has a proof in this epoch: needed to land receipts, not to list. */
  proved: boolean;
  /** Where stake is added, when the node knows. */
  stakingUrl: string | null;
}

export type SellerServiceKind = 'model' | 'catalog-query' | 'graph-operation';

/** A saved query's parameter, as its catalog defines it. */
export interface CallParameter { name: string; type: string; label?: string; description?: string; required?: boolean; defaultValue?: string | number | boolean }

/** `GET /seller/offerings`: one service this node sells, with its listing, backend, price schedule, position and demand. */
export interface SellerService {
  serviceId: string;
  kind: SellerServiceKind;
  /** The model's name, or the saved query's or program's. */
  name: string;
  /** The model's URN, or the IRI the call service sells. */
  target: string;
  unit: 'token' | 'call';
  description?: string;
  listing: Listing | null;
  /** Paused: serves nothing, publishes nothing; its offer stays listed until it expires. */
  paused: boolean;
  backend: { state: 'up' | 'down'; host: string; checkedAt: number; lastAnsweredAt: number | null };
  tools?: boolean;
  provenance?: Provenance;
  contextGraphId?: string;
  invokeAs?: string;
  parameters?: CallParameter[];
  /** Calls at once; null when the settings state no limit, as a model's may. */
  capacity: number | null;
  timeoutMs?: number;
  maxRows?: number;
  maxResultBytes?: number;
  /** This epoch's price, fixed, and the next epoch's. */
  price: string;
  priceTrac: string;
  nextPrice: string;
  nextPriceTrac: string;
  /** Whether the next price stays until changed, or holds for the next epoch only. */
  standing: boolean;
  /** Other sellers of the same service this epoch, cheapest first; null while buying is off, since only the buyer side reads them. */
  others: Array<{ seller: number; price: string; priceTrac: string }> | null;
  demand: { calls: number; buyers: number };
  /** The offer as published, for View offer. */
  offer: { kaId: string | null; validUntilEpoch: number | null; signedAt: number | null } | null;
  /** Saved to the node config by `POST /seller/offerings`, and served and listed only once the node restarts. */
  waitsForRestart?: boolean;
  /** Its settings as saved to the node config, which the running node applies when it restarts. */
  pendingSettings?: ServiceEdit;
  /** On the answer to a write: whether what it saved applies only once the node restarts. */
  restartNeeded?: boolean;
}

export interface SellerServicesAnswer { epoch: number; services: SellerService[] }

/** A saved query a graph's catalog holds, and whether this node may sell it. */
export interface SellableQuery { iri: string; name: string; description?: string; parameters: CallParameter[]; select: boolean; view: string }

/** An approved Graph Computer operation, and the identities of this node its approval lets run it. */
export interface SellableOperation { iri: string; name: string; description?: string; programIri: string; sourceHash: string; invokeAs: string[]; timeoutMs: number; tools: string[] }

/** `GET /seller/sellable`: the graphs whose saved queries and approved programs this node could sell. */
export interface SellableAnswer {
  graphs: Array<{
    id: string;
    name: string;
    access: 'public' | 'private';
    /** A private graph is sold only while this node's identity owns it. */
    ownedByThisNode: boolean;
    queries: SellableQuery[];
    operations: SellableOperation[];
  }>;
}

/** A model service as the node's settings hold it (`marketplace.seller.services[]`). The key is never part of it. */
export interface ModelServiceConfig {
  model: string;
  pricePerUnit: string;
  capacity?: number;
  provenance?: 'weights-pinned' | 'upstream-claimed';
  tools?: boolean;
  backend: { kind: 'openai' | 'llamacpp'; baseUrl: string; model: string };
}

/** A saved query sold per call (`marketplace.seller.calls[]`), as the node's settings take it. */
export interface CatalogQueryCallConfig {
  kind: 'catalog-query';
  contextGraphId: string;
  query: string;
  pricePerUnit: string;
  capacity?: number;
  timeoutMs?: number;
  maxRows?: number;
  maxResultBytes?: number;
}

/** An approved Graph Computer operation sold per call (`marketplace.seller.calls[]`), as the node's settings take it. */
export interface GraphOperationCallConfig {
  kind: 'graph-operation';
  contextGraphId: string;
  operationIri: string;
  invokeAs: string;
  pricePerUnit: string;
  capacity?: number;
  timeoutMs?: number;
  maxResultBytes?: number;
}

/** What a new service is: a model and its backend, or a call service. */
export type ServiceSetup =
  | { kind: 'model'; config: ModelServiceConfig; /** Pasted once; the node keeps it in a protected file. */ backendKey?: string }
  | { kind: 'catalog-query'; config: CatalogQueryCallConfig }
  | { kind: 'graph-operation'; config: GraphOperationCallConfig };

/** `POST /seller/offerings/test`: one call to the backend, as a buyer's would go, with what came back. Nothing is charged or listed. */
export interface TestCallRequest { setup: ServiceSetup; inputs?: unknown }
export interface TestCallResult {
  ok: boolean;
  latencyMs: number;
  /** What came back: the model's answer, or a call's rows or output, cut short. */
  sample: string;
  /** Tokens, rows or bytes, as the kind counts them. */
  size: { tokens?: number; rows?: number; bytes?: number };
  /** Why it failed, in the backend's or the node's words. */
  problem?: string;
}

/** `POST /seller/offerings`: save the service to the node's settings and list it from an epoch on. */
export interface AddServiceRequest { setup: ServiceSetup; fromEpoch: number }

/** This epoch's receipts by the state each is in now, as the seller's ledger counts them: one state at a time. */
export interface ReceiptStates { served: number; sent: number; landed: number; refused: number; missed: number }

/** The receipts that have not landed yet: served and not sent, or sent in a batch that has not landed. */
export const waitingOf = (r: Pick<ReceiptStates, 'served' | 'sent'>): number => r.served + r.sent;

/** Every receipt of the epoch, in whatever state: one per call served. */
export const receiptsOf = (r: ReceiptStates): number => r.served + r.sent + r.landed + r.refused + r.missed;

/** `GET /seller/landing`: receipts by state, what landing needs, the batches, and the landing settings. */
export interface LandingPage {
  epoch: number;
  endsAt: number;
  /** The receipts not landed yet, and what they are worth: what the node holds. */
  waiting: { receipts: number; value: string; valueTrac: string };
  nextLandingAt: number;
  proved: boolean;
  /** The gas for landing: the ETH of the operational wallets together, and about how many batches it covers. */
  gas: { wallets: number; eth: string; ethEther: string; batches: number };
  thisEpoch: {
    receipts: ReceiptStates;
    landed: { value: string; valueTrac: string; batches: number };
    counted: { value: string; valueTrac: string };
  };
  batches: Array<{ tx: string; at: number; items: number; value: string; valueTrac: string; counted: string; countedTrac: string; gasUsed: number; reverted: boolean }>;
  /** The chain's explorer, for a batch's transaction; null when the node knows none. */
  explorer: string | null;
  settings: LandingSettings;
  /** The landing settings as saved to the node config, which the running node applies when it restarts. */
  pendingSettings?: LandingSettings;
  /** On the answer to a write: whether what it saved applies only once the node restarts. */
  restartNeeded?: boolean;
  /** What the last landing came to: the batches it sent, or why it stopped. */
  lastLanding: LandingReport | null;
}

/** The landing settings the page changes, in the node config's own names (`marketplace.seller`). */
export interface LandingSettings {
  /** A batch lands this often, from the epoch's start (`landing.landingIntervalMinutes`, 120 by default). */
  landingIntervalMinutes: number;
  /** And sooner, once a budget's unlanded value reaches this share of what it has left; 0 turns it off (`landing.nearLimitShare`, 0.5). */
  nearLimitShare: number;
  /** New calls stop this long before the epoch ends, to land what is left (`stopServingSeconds`, 180). */
  stopServingSeconds: number;
}

/**
 * What a wallet of the node is for: operational (landings, offers and extensions, each sent from one that has the
 * funds), the buyer wallet (plans), the admin wallet (the node's identity), or a publisher key (this node's knowledge
 * publishing, which the marketplace does not use).
 */
export type WalletRole = 'operational' | 'buyer' | 'admin' | 'publisher';

/** `GET /wallets`: every wallet of the node with its roles and balances. */
export interface NodeWallet { address: string; roles: WalletRole[]; trac: string; tracTrac: string; eth: string; ethEther: string }
export interface WalletsAnswer { wallets: NodeWallet[] }

// ── buying ──────────────────────────────────────────────────────────────────

/**
 * `GET /accounts/of/:owner`: the accounts a browser wallet owns, as this node reads them on chain, with what adding
 * this node's buyer wallet takes: service spending on, a consent at the account's grant nonce now, and, once the
 * owner's wallet sent it, the grant to this node's buyer wallet.
 */
export interface WalletAccountsAnswer {
  owner: string;
  accounts: Array<{
    accountId: string;
    discountBps: number;
    serviceCapable: boolean;
    /** Off: the owner's wallet turns it on first, in a transaction of its own. */
    serviceSpending: boolean;
    baseRemaining: string;
    baseRemainingTrac: string;
    /** The account's grant nonce: a consent signed at another one can no longer be added. */
    grantNonce: string;
    /** The grant to this node's buyer wallet; null until the owner adds it. */
    grant: { maxCostPerEpoch: string; maxCostPerEpochTrac: string; expiresAt: number; live: boolean } | null;
  }>;
}

/** `POST /accounts/:accountId/wallet-grant`: prepare what the owner's browser wallet sends to add this node's buyer wallet, with this limit and expiry. */
export interface WalletGrantRequest { owner: string; maxCostPerEpoch: string; expiresAt: number }

/** One transaction for the owner's wallet to send: turning the account's service spending on, or adding this node's buyer wallet. */
export interface WalletTx { purpose: 'service-spending' | 'add-buyer'; to: string; data: string; value: string }

/**
 * What the owner's wallet sends, in order, and the consent the grant carries, signed by this node's buyer wallet at
 * the account's grant nonce when prepared. The node sends nothing and never holds the owner's key; once the grant
 * lands, `GET /accounts/of/:owner` shows it. A consent whose nonce the account has moved past is stale: prepare again.
 */
export interface WalletGrantPrepared {
  accountId: string;
  owner: string;
  chainId: number;
  consent: import('./types.js').Consent;
  transactions: WalletTx[];
  /** The first epoch a plan can pay from the account once the grant lands. */
  fromEpoch: number;
}

/** A transaction the fixture node's sample browser wallet sends: never a real wallet's. */
export interface SampleWalletSend { accountId: string; purpose: WalletTx['purpose'] }

/** One epoch's statement: what the plan paid into the pool, what landed and counted, and what stayed unused. */
export interface Statement {
  epoch: number;
  /** Final once the epoch has ended; the running epoch's is so far. */
  final: boolean;
  source: Source | null;
  paid: string;
  paidTrac: string;
  value: string;
  valueTrac: string;
  counted: string;
  countedTrac: string;
  held: string;
  heldTrac: string;
  /** Value that stayed in the pool unused: final epochs only. */
  unused: string;
  unusedTrac: string;
  calls: number;
  lines: Array<{ serviceId: string; seller: number; calls: number; counted: string; countedTrac: string; txs: string[] }>;
}

/** `GET /statements`: a statement per epoch this node funded, newest first. */
export interface StatementsAnswer { statements: Statement[] }

// ── browsing and calling ────────────────────────────────────────────────────

/** What a call service sells, as the catalog's knowledge services carry it (from its offers' definition). */
export interface CallFacts {
  kind: 'catalog-query' | 'graph-operation';
  name: string;
  description?: string;
  contextGraphId: string;
  /** The IRI it sells: a saved query's, or an operation's. */
  target: string;
  /** A saved query's parameters; a program takes a JSON list of inputs. */
  parameters?: CallParameter[];
  programIri?: string;
  limits: { maxRows?: number; maxResultBytes: number; timeoutMs: number };
}

/** `GET /sellers`: the sellers in the catalog this epoch, with what now matters about them. */
export interface SellerSummary {
  identityId: number;
  /** The seller's own name, from its profile; names are the sellers' own. */
  name: string | null;
  thisNode: boolean;
  available: boolean | null;
  services: number;
  stake: string;
  stakeTrac: string;
  operatorFeeBps: number;
  /** What it landed in the last ended epoch. */
  landedLastEpoch: string;
  landedLastEpochTrac: string;
}
export interface SellersAnswer { epoch: number; sellers: SellerSummary[] }

/**
 * Why the buyer's node picked a seller for a call, or passed over another, in its router's own order
 * (packages/marketplace/src/router.ts): it leaves out sellers over the price cap, failed this epoch, held out after
 * not answering, or outside the sharding table; ranks the rest, demoted ones last, then the seller already in use,
 * the plan's preferred seller, price and latency; and takes the first whose quote says it serves (and takes tool
 * calls, when the call has them). A call that names a seller (`marketplace.seller`) goes to that seller alone.
 * A picked seller's reason is what ranked it first.
 */
export type RouteReason =
  | 'named' | 'in-use' | 'preferred' | 'cheapest' | 'faster' | 'only'
  | 'over-cap' | 'failed-this-epoch' | 'not-answering' | 'not-in-sharding-table'
  | 'not-serving' | 'no-tools' | 'demoted' | 'ranked-lower' | 'not-read' | 'not-named';

/** One seller of a call's service, as the router saw it: beside a chat answer's or a call's cost, in `marketplace.route`. */
export interface RouteStep { seller: number; picked: boolean; reason: RouteReason; price: string }

/** `POST /v1/calls/run`: one paid call to a call service, by its id, with its inputs; `marketplace.seller` names the seller to call, as on chat. */
export interface CallRunRequest { service: string; inputs: unknown; marketplace?: { seller?: number } }
export interface CallRunAnswer {
  id: string;
  object: 'call';
  service: string;
  kind: 'catalog-query' | 'graph-operation';
  output: unknown;
  marketplace: import('./types.js').Served & { route?: RouteStep[] };
}
