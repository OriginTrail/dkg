// SPDX-License-Identifier: Apache-2.0

/**
 * The `marketplace` block of the node's config. The marketplace is off unless
 * `enabled` is true.
 */
import { validateBackendOptions } from './backend-options.js';
import { ethers } from 'ethers';
import { CALL_LIMITS, catalogQueryServiceIdOf } from './calls.js';
import { MAX_TOKENS_FIELDS, type ConnectorSettings } from './connector.js';
import { DEFAULT_LANDING, type LandingSettings } from './landing.js';
import { serviceIdOf } from './offers.js';
import { DEFAULT_PARALLEL_CALLS, MAX_PARALLEL_CALLS } from './places.js';
import { DEFAULT_STOP_SERVING_SECONDS } from './seller.js';
import { DEFAULT_CALL_CAPACITY, MAX_CALL_TIMEOUT_MS } from './seller-call.js';

export interface MarketplaceConfig {
  /** Off by default: the node funds nothing. */
  enabled?: boolean;
  /**
   * The operational wallet that pays for subscriptions: the sender of every
   * funding and top-up. One of the node's operational wallets, the primary
   * one by default.
   */
  buyerWallet?: string;
  /** How long before an epoch ends the node funds the next epoch's subscription. Default 120. */
  prefundLeadMinutes?: number;
  /** How often the buyer's job runs. Default 300. */
  tickSeconds?: number;
  /** How many of the node's calls run at once on one service's budget, from 1 to 16; more wait their turn. Default 4. */
  parallelCalls?: number;
  /**
   * The Marketplace Context Graph, where sellers share their offers and buyers read them. A graph that admits every
   * node: registered on chain as public, or in its owner's wallet namespace (`0x<owner>/<name>`), whose owner's
   * signed policy a node fetches from its peers. A node shares into it and reads it once it is admitted. Unset, the
   * daemon uses the graph its network config names (`network/<name>.json#marketplace.contextGraphId`; testnet's and
   * Base mainnet's).
   */
  contextGraphId?: string;
  /** Selling: off unless `seller.enabled`, and only while the node is a Core Node. */
  seller?: SellerConfig;
  /** A reference rate the catalog shows USD by; none by default. */
  fx?: { tracUsd?: number; source?: string; asOf?: number };
  /** What the node's agents may do with the marketplace (agent-purchases.ts); nothing by default. */
  agents?: AgentsConfig;
}

/** What the node's agents may do: buy services for the node within a cap, and call them through the node. */
export interface AgentsConfig {
  /** Whether agents may buy services for the node. Off by default. */
  buying?: boolean;
  /**
   * The most agents may spend on any one epoch's subscription, in TRAC wei, as paid (an account's discount applied).
   * Required while `buying` is on.
   */
  maxSpendPerEpoch?: string;
  /** Where agents' purchases pay from: the buyer wallet by default, or an account that granted it. */
  source?: { kind: 'wallet' } | { kind: 'account'; accountId: string };
  /** The id of the access key that agents' calls through the node are charged to; unset, agents cannot call. */
  callKey?: string;
}

/** The catalog's reference rate (`Fx`): USD per TRAC, where it comes from and when it was read; a null rate hides USD. */
export interface Fx {
  tracUsd: number | null;
  source: string;
  asOf: number | null;
}

export const NO_FX: Readonly<Fx> = Object.freeze({ tracUsd: null, source: 'none', asOf: null });

/** The reference rate from the settings. */
export function resolveFx(config: MarketplaceConfig | undefined): Fx {
  const fx = config?.fx;
  if (fx === undefined) return { ...NO_FX };
  const tracUsd = fx.tracUsd ?? null;
  if (tracUsd !== null && (typeof tracUsd !== 'number' || !Number.isFinite(tracUsd) || tracUsd <= 0)) {
    throw new Error('marketplace.fx.tracUsd must be a positive number of USD per TRAC');
  }
  const asOf = fx.asOf ?? null;
  if (asOf !== null && (!Number.isSafeInteger(asOf) || asOf <= 0)) throw new Error('marketplace.fx.asOf must be a time in seconds');
  const source = fx.source ?? (tracUsd === null ? NO_FX.source : 'config');
  if (typeof source !== 'string' || source === '') throw new Error('marketplace.fx.source must say where the rate comes from');
  return { tracUsd, source, asOf };
}

export interface SellerConfig {
  enabled?: boolean;
  services?: SellerServiceConfig[];
  /** Call services: saved queries of query catalogs, and approved Graph Computer operations, each sold per call (calls.ts). */
  calls?: SellerCallConfig[];
  /** New calls stop this long before an epoch ends. Default 180. */
  stopServingSeconds?: number;
  /** How often the seller checks its gate, shares its offers and lands, from the epoch's start. Default 300. */
  tickSeconds?: number;
  /**
   * How many calls of one subscription run at once for a service, from 1 to 16, said in its quotes. Default 4. One
   * subscription never gets all of a `capacity` of more than one. A service on llama.cpp runs one of its calls at a
   * time unless this is set and the service states a `capacity`.
   */
  parallelCalls?: number;
  /** The landing loop; each setting has its default. */
  landing?: LandingConfig;
}

export interface LandingConfig {
  /** Default 120. */
  landingIntervalMinutes?: number;
  /** Land at every tick this near the end. Default 20. */
  lastStretchMinutes?: number;
  /** One more tick this long before the end; 0 turns it off. Default 60. */
  finalLandingSeconds?: number;
  /** Land once a budget's unlanded value reaches this share of what it has left; 0 turns it off. Default 0.5. */
  nearLimitShare?: number;
  /** Send nothing this near the end. Default 30. */
  endMarginSeconds?: number;
  /** Land only receipts completed this long before the chain's time. Default 30. */
  completedMarginSeconds?: number;
  /** Default 3. */
  maxBatchesPerTick?: number;
  /** Default 8. */
  maxFaultDrops?: number;
  /** Send nothing while the base fee is above this, in gwei. Default 0.25. */
  baseFeeCeilingGwei?: number;
  /** The ceiling in the last stretch, in gwei. Default 1. */
  lastStretchBaseFeeCeilingGwei?: number;
}

export interface SellerServiceConfig {
  /** The model's URN; its keccak256 is the service id. */
  model: string;
  /** Wei per token, input and output alike, for epochs whose price is not frozen yet. */
  pricePerUnit: string;
  /** Calls taken at once, as the offer states it. */
  capacity?: number;
  /** By default weights-pinned for a llama.cpp backend, upstream-claimed for another. */
  provenance?: 'weights-pinned' | 'upstream-claimed';
  tokenizerBundle?: string;
  /**
   * Whether the service takes OpenAI tool calls, said in its quotes. On by default for an `openai` backend, off for
   * llama.cpp, whose server takes tools only when it runs with a tool-calling chat template.
   */
  tools?: boolean;
  /** For a service added from an epoch on: its offer is first published in that epoch, never before. */
  listFromEpoch?: number;
  backend: ConnectorSettings;
}

/** A call service in the settings: a saved query, or an approved Graph Computer operation. */
export type SellerCallConfig = SellerCatalogQueryConfig | SellerGraphOperationConfig;

/**
 * A saved query of a context graph's query catalog, sold per call. It runs on the graph's Verifiable Memory, with the
 * values a buyer gives its parameters.
 */
export interface SellerCatalogQueryConfig {
  kind: 'catalog-query';
  /** The context graph whose catalog holds the query, and whose Verifiable Memory it reads. */
  contextGraphId: string;
  /** The saved query's IRI, as its catalog names it. */
  query: string;
  /** Wei per call, for epochs whose price is not frozen yet. */
  pricePerUnit: string;
  /** Calls run at once; more wait their turn. Default 2. */
  capacity?: number;
  /** How long a call may run, in ms. Default 30000. */
  timeoutMs?: number;
  /** A call's output: at most this many rows and bytes. The defaults, 1000 rows and 1 MiB, are the most. */
  maxRows?: number;
  maxResultBytes?: number;
}

/**
 * An approved Graph Computer operation, sold per call: the node runs it as `invokeAs`, with the inputs a buyer gives
 * it. Its service id is its approval's, read at each tick (calls.ts).
 */
export interface SellerGraphOperationConfig {
  kind: 'graph-operation';
  /** The context graph the operation is approved in. */
  contextGraphId: string;
  /** The operation's IRI, as its approval names it. */
  operationIri: string;
  /** The node's own identity it runs as: one the approval lets call it. */
  invokeAs: string;
  /** Wei per call, for epochs whose price is not frozen yet. */
  pricePerUnit: string;
  /** Calls run at once; more wait their turn. Default 2. */
  capacity?: number;
  /**
   * How long a call may run, in ms. Default 40000: the program's own time limit must leave 10 s of it, for the Graph
   * Computer's steps around the run, and a program approved with its default limit takes 30 s.
   */
  timeoutMs?: number;
  /** A call's output: at most this many bytes. The default, 1 MiB, is the most. */
  maxResultBytes?: number;
}

/** What every call service's settings resolve to. */
interface ResolvedCallLimits {
  pricePerUnit: bigint;
  capacity: number;
  timeoutMs: number;
  maxRows: number;
  maxResultBytes: number;
}

export interface ResolvedCatalogQueryCall extends ResolvedCallLimits {
  kind: 'catalog-query';
  contextGraphId: string;
  query: string;
  serviceId: string;
}

export interface ResolvedGraphOperationCall extends ResolvedCallLimits {
  kind: 'graph-operation';
  contextGraphId: string;
  operationIri: string;
  /** Checksummed. */
  invokeAs: string;
}

export type ResolvedSellerCall = ResolvedCatalogQueryCall | ResolvedGraphOperationCall;

export interface ResolvedSellerService extends Omit<SellerServiceConfig, 'pricePerUnit' | 'capacity' | 'provenance' | 'tools'> {
  serviceId: string;
  pricePerUnit: bigint;
  capacity: number | null;
  provenance: 'weights-pinned' | 'upstream-claimed';
  tools: boolean;
}

export interface ResolvedSellerConfig {
  contextGraphId: string | undefined;
  services: ResolvedSellerService[];
  calls: ResolvedSellerCall[];
  stopServingSeconds: number;
  tickSeconds: number;
  /** As set; absent when it is not. */
  parallelCalls?: number;
  landing: LandingSettings;
}

export interface ResolvedMarketplaceConfig {
  enabled: boolean;
  buyerWallet: string;
  prefundLeadSeconds: number;
  tickSeconds: number;
  /** `DEFAULT_PARALLEL_CALLS` when absent, as in a configuration made before there was the setting. */
  parallelCalls?: number;
}

export const DEFAULT_PREFUND_LEAD_MINUTES = 120;
export const DEFAULT_TICK_SECONDS = 300;

/**
 * The marketplace settings with their defaults. `operationalWallets` are the
 * node's, the primary one first; the buyer wallet must be one of them, since
 * the node signs its transactions.
 */
export function resolveMarketplaceConfig(
  config: MarketplaceConfig | undefined,
  operationalWallets: readonly string[],
): Required<ResolvedMarketplaceConfig> {
  const primary = operationalWallets[0];
  const buyer = config?.buyerWallet ?? primary;
  if (buyer === undefined || !ethers.isAddress(buyer)) {
    throw new Error('marketplace.buyerWallet must be an address; the node has no operational wallet to default to');
  }
  if (!operationalWallets.some((wallet) => wallet.toLowerCase() === buyer.toLowerCase())) {
    throw new Error(`marketplace.buyerWallet ${buyer} is not one of this node's operational wallets`);
  }
  const lead = config?.prefundLeadMinutes ?? DEFAULT_PREFUND_LEAD_MINUTES;
  if (!Number.isFinite(lead) || lead <= 0) throw new Error('marketplace.prefundLeadMinutes must be a positive number');
  const tick = config?.tickSeconds ?? DEFAULT_TICK_SECONDS;
  if (!Number.isInteger(tick) || tick < 1) throw new Error('marketplace.tickSeconds must be a positive integer');
  return {
    enabled: config?.enabled === true,
    buyerWallet: ethers.getAddress(buyer),
    prefundLeadSeconds: Math.round(lead * 60),
    tickSeconds: tick,
    parallelCalls: parallelCallsFrom(config?.parallelCalls, 'marketplace.parallelCalls'),
  };
}

/** A `parallelCalls` setting with its default. */
function parallelCallsFrom(value: number | undefined, at: string): number {
  const calls = value ?? DEFAULT_PARALLEL_CALLS;
  if (!Number.isSafeInteger(calls) || calls < 1 || calls > MAX_PARALLEL_CALLS) throw new Error(`${at} must be a whole number from 1 to ${MAX_PARALLEL_CALLS}`);
  return calls;
}

const UINT96_MAX = (1n << 96n) - 1n;

/**
 * The seller's settings with their defaults, or `null` while selling is off.
 * Every service needs a model URN, a price in wei per token, and a backend:
 * an OpenAI-compatible upstream, or llama.cpp on loopback. Every call service
 * needs its saved query's graph and IRI, or its operation's and the node's own
 * identity it runs as, and a price in wei per call. It sells at least one of
 * either.
 */
export function resolveSellerConfig(config: MarketplaceConfig | undefined): ResolvedSellerConfig | null {
  const seller = config?.seller;
  if (seller?.enabled !== true) return null;
  const listed = (list: unknown) => Array.isArray(list) && list.length > 0;
  if (seller.services !== undefined && !Array.isArray(seller.services)) throw new Error('marketplace.seller.services must be a list');
  if (seller.calls !== undefined && !Array.isArray(seller.calls)) throw new Error('marketplace.seller.calls must be a list');
  if (!listed(seller.services) && !listed(seller.calls)) {
    throw new Error('marketplace.seller.services or marketplace.seller.calls must list at least one service');
  }
  const seen = new Set<string>();
  const services = (seller.services ?? []).map((s, i): ResolvedSellerService => {
    const at = `marketplace.seller.services[${i}]`;
    if (typeof s?.model !== 'string' || s.model.trim() === '') throw new Error(`${at}.model must be the model's URN`);
    const serviceId = serviceIdOf(s.model);
    if (seen.has(serviceId)) throw new Error(`${at}: ${s.model} is listed twice`);
    seen.add(serviceId);
    if (typeof s.pricePerUnit !== 'string' || !/^[1-9]\d*$/.test(s.pricePerUnit) || BigInt(s.pricePerUnit) > UINT96_MAX) {
      throw new Error(`${at}.pricePerUnit must be a decimal string of wei per token, above 0`);
    }
    const capacity = s.capacity ?? null;
    if (capacity !== null && (!Number.isSafeInteger(capacity) || capacity < 1)) throw new Error(`${at}.capacity must be a positive integer`);
    const b = s.backend;
    if (b?.kind !== 'openai' && b?.kind !== 'llamacpp') throw new Error(`${at}.backend.kind must be openai or llamacpp`);
    if (typeof b.baseUrl !== 'string' || !URL.canParse(b.baseUrl)) throw new Error(`${at}.backend.baseUrl must be a URL`);
    if (typeof b.model !== 'string' || b.model === '') throw new Error(`${at}.backend.model must name the backend's model`);
    if (b.apiKeyEnv !== undefined && !/^[A-Z_][A-Z0-9_]*$/.test(b.apiKeyEnv)) {
      throw new Error(`${at}.backend.apiKeyEnv must name an environment variable`);
    }
    if (b.apiKeyFile !== undefined && (typeof b.apiKeyFile !== 'string' || b.apiKeyFile === '' || b.apiKeyEnv !== undefined)) {
      throw new Error(`${at}.backend.apiKeyFile must name a file, and the backend's key comes from it or from apiKeyEnv, not both`);
    }
    if (s.tools !== undefined && typeof s.tools !== 'boolean') throw new Error(`${at}.tools must be true or false`);
    // An offer carries one of these two alone: buyers discard any other, and the seller could not load it back.
    if (s.provenance !== undefined && s.provenance !== 'weights-pinned' && s.provenance !== 'upstream-claimed') {
      throw new Error(`${at}.provenance must be weights-pinned or upstream-claimed`);
    }
    if (s.listFromEpoch !== undefined && (!Number.isSafeInteger(s.listFromEpoch) || s.listFromEpoch < 1)) throw new Error(`${at}.listFromEpoch must be an epoch`);
    validateBackendOptions(b, `${at}.backend`, Error);
    if (b.maxTokensField !== undefined && !MAX_TOKENS_FIELDS.includes(b.maxTokensField)) {
      throw new Error(`${at}.backend.maxTokensField must be max_tokens or max_completion_tokens`);
    }
    if (b.temperature !== undefined && b.temperature !== null && (typeof b.temperature !== 'number' || !Number.isFinite(b.temperature) || b.temperature < 0 || b.temperature > 2)) {
      throw new Error(`${at}.backend.temperature must be a number from 0 to 2, or null to send none`);
    }
    return {
      model: s.model,
      serviceId,
      pricePerUnit: BigInt(s.pricePerUnit),
      capacity,
      provenance: s.provenance ?? (b.kind === 'llamacpp' ? 'weights-pinned' : 'upstream-claimed'),
      tools: s.tools ?? b.kind === 'openai',
      ...(s.tokenizerBundle ? { tokenizerBundle: s.tokenizerBundle } : {}),
      ...(s.listFromEpoch !== undefined ? { listFromEpoch: s.listFromEpoch } : {}),
      backend: b,
    };
  });
  const calls = (seller.calls ?? []).map((c, i) => resolveSellerCall(c, `marketplace.seller.calls[${i}]`, seen));
  const stop = seller.stopServingSeconds ?? DEFAULT_STOP_SERVING_SECONDS;
  if (!Number.isInteger(stop) || stop < 0) throw new Error('marketplace.seller.stopServingSeconds must be a whole number of seconds');
  const tick = seller.tickSeconds ?? DEFAULT_TICK_SECONDS;
  if (!Number.isInteger(tick) || tick < 1) throw new Error('marketplace.seller.tickSeconds must be a positive integer');
  return {
    contextGraphId: config?.contextGraphId, services, calls, stopServingSeconds: stop, tickSeconds: tick, landing: resolveLanding(seller.landing),
    ...(seller.parallelCalls == null ? {} : { parallelCalls: parallelCallsFrom(seller.parallelCalls, 'marketplace.seller.parallelCalls') }),
  };
}

/**
 * A call service's settings with their defaults. What it sells is new to `seen`, and is added to it: a saved query's
 * service id, or an operation's graph and IRI, whose service id is read with its approval.
 */
function resolveSellerCall(c: SellerCallConfig, at: string, seen: Set<string>): ResolvedSellerCall {
  if (c?.kind !== 'catalog-query' && c?.kind !== 'graph-operation') throw new Error(`${at}.kind must be catalog-query or graph-operation`);
  if (typeof c.contextGraphId !== 'string' || c.contextGraphId === '') throw new Error(`${at}.contextGraphId must name the context graph it is of`);
  const once = (key: string, what: string) => {
    if (seen.has(key)) throw new Error(`${at}: ${what} is listed twice`);
    seen.add(key);
  };
  const limits = (): ResolvedCallLimits => {
    if (typeof c.pricePerUnit !== 'string' || !/^[1-9]\d*$/.test(c.pricePerUnit) || BigInt(c.pricePerUnit) > UINT96_MAX) {
      throw new Error(`${at}.pricePerUnit must be a decimal string of wei per call, above 0`);
    }
    const whole = (name: 'capacity' | 'timeoutMs' | 'maxRows' | 'maxResultBytes', fallback: number, most: number): number => {
      const value = (c as Partial<Record<typeof name, number>>)[name] ?? fallback;
      if (!Number.isSafeInteger(value) || value < 1 || value > most) throw new Error(`${at}.${name} must be a whole number from 1 to ${most}`);
      return value;
    };
    return {
      pricePerUnit: BigInt(c.pricePerUnit),
      capacity: whole('capacity', DEFAULT_CALL_CAPACITY, 1_024),
      timeoutMs: whole('timeoutMs', c.kind === 'graph-operation' ? CALL_LIMITS.operationTimeoutMs : CALL_LIMITS.timeoutMs, MAX_CALL_TIMEOUT_MS),
      maxRows: whole('maxRows', CALL_LIMITS.maxRows, CALL_LIMITS.maxRows),
      maxResultBytes: whole('maxResultBytes', CALL_LIMITS.maxResultBytes, CALL_LIMITS.maxResultBytes),
    };
  };
  if (c.kind === 'graph-operation') {
    if (typeof c.operationIri !== 'string' || !/^[a-z][a-z0-9+.-]*:\S+$/i.test(c.operationIri)) throw new Error(`${at}.operationIri must be the operation's IRI`);
    if (typeof c.invokeAs !== 'string' || !ethers.isAddress(c.invokeAs)) throw new Error(`${at}.invokeAs must be the address of this node's identity it runs as`);
    if ((c as { maxRows?: unknown }).maxRows !== undefined) throw new Error(`${at}.maxRows is a saved query's: an operation's output is its outputs`);
    once(`graph-operation\0${c.contextGraphId}\0${c.operationIri}`, c.operationIri);
    return { kind: 'graph-operation', contextGraphId: c.contextGraphId, operationIri: c.operationIri, invokeAs: ethers.getAddress(c.invokeAs), ...limits() };
  }
  const prefix = `urn:dkg:profile:${encodeURIComponent(c.contextGraphId)}:query:`;
  if (typeof c.query !== 'string' || !c.query.startsWith(prefix) || c.query.length === prefix.length) {
    throw new Error(`${at}.query must be the IRI of a saved query of ${c.contextGraphId}'s catalog`);
  }
  const serviceId = catalogQueryServiceIdOf(c.query);
  once(serviceId, c.query);
  return { kind: 'catalog-query', contextGraphId: c.contextGraphId, query: c.query, serviceId, ...limits() };
}

type WholeLandingSetting = Exclude<keyof LandingConfig & keyof LandingSettings, 'nearLimitShare'>;

/** The landing settings with their defaults; whole numbers but the share and the ceilings. */
function resolveLanding(config: LandingConfig | undefined): LandingSettings {
  const at = (name: string) => `marketplace.seller.landing.${name}`;
  const whole = (name: WholeLandingSetting, least: number): number => {
    const value = config?.[name] ?? DEFAULT_LANDING[name];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < least) throw new Error(`${at(name)} must be a whole number of at least ${least}`);
    return value;
  };
  const gwei = (name: 'baseFeeCeilingGwei' | 'lastStretchBaseFeeCeilingGwei', fallback: bigint): bigint => {
    const value = config?.[name];
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(`${at(name)} must be a positive number of gwei`);
    return BigInt(Math.round(value * 1e9));
  };
  const share = config?.nearLimitShare ?? DEFAULT_LANDING.nearLimitShare;
  if (typeof share !== 'number' || !(share >= 0 && share <= 1)) throw new Error(`${at('nearLimitShare')} must be a share from 0 to 1`);
  return {
    landingIntervalMinutes: whole('landingIntervalMinutes', 1),
    lastStretchMinutes: whole('lastStretchMinutes', 0),
    finalLandingSeconds: whole('finalLandingSeconds', 0),
    nearLimitShare: share,
    endMarginSeconds: whole('endMarginSeconds', 0),
    completedMarginSeconds: whole('completedMarginSeconds', 0),
    maxBatchesPerTick: whole('maxBatchesPerTick', 1),
    maxFaultDrops: whole('maxFaultDrops', 0),
    baseFeeCeiling: gwei('baseFeeCeilingGwei', DEFAULT_LANDING.baseFeeCeiling),
    lastStretchBaseFeeCeiling: gwei('lastStretchBaseFeeCeilingGwei', DEFAULT_LANDING.lastStretchBaseFeeCeiling),
  };
}
