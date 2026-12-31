// SPDX-License-Identifier: Apache-2.0

/**
 * The standing plan: what the node funds each epoch, from which source, and
 * until which epoch. The user confirms it once; the node then funds every
 * epoch from `fromEpoch` through `renewUntilEpoch` from it (OT-RFC-27). A plan
 * saved from an epoch on (`POST /api/marketplace/plan/changes`) keeps that
 * epoch in `plan.json`; one without it, as `PUT /api/marketplace/plan` saves
 * it and every plan saved before, is in force at once. Such a plan also
 * keeps the sellers pinned when it was saved (`pinnedBefore`): calls before
 * its first epoch are routed by them, so it changes no routing before then
 * (`pinnedAt`). It keeps, too, the first epoch of the plan saved for later that
 * put those pins in force, if one did (`pinnedSince`, `pinnedSinceAt`). The
 * router reads only the sellers: a change of them moves the calls, whichever
 * plan made it.
 *
 * A plan pays each service's amount up front for an epoch, and its
 * `topUpLimit` bounds the automatic top-ups of a budget that runs low before
 * the epoch ends (`auto-top-up.ts`): unlike its services, the limit is in
 * force at once, for the running epoch too.
 *
 * In its wire form, as `GET` and `PUT /api/marketplace/plan` carry it, amounts
 * are decimal strings of TRAC wei and the class is `inference` or `query`.
 */
import { ethers } from 'ethers';
import { SERVICE_CLASS_INFERENCE, SERVICE_CLASS_QUERY, type ServiceBudget } from '@origintrail-official/dkg-chain';
import { DEFAULT_TOP_UP_LIMIT, MAX_TOP_UP_LIMIT } from './auto-top-up.js';

export type FundingSource = { kind: 'wallet' } | { kind: 'account'; accountId: bigint };

/** One service of a plan or a funding: its budget for one epoch. */
export interface PlannedService {
  serviceId: string;
  serviceClass: number;
  /** TRAC wei, before an account's discount. */
  value: bigint;
  maxPricePerUnit: bigint;
  /** A seller the router tries first. */
  pinnedSeller?: bigint;
}

export interface StandingPlan {
  services: PlannedService[];
  source: FundingSource;
  /** When true, the node funds each epoch on its own, through `renewUntilEpoch`. */
  renew: boolean;
  /** The last epoch the node funds; required when `renew` is true. */
  renewUntilEpoch?: number;
  /**
   * The most the node's automatic top-ups add to a budget in an epoch, as a multiple of what it holds of its own, with
   * at most four decimals; 0 turns them off. Absent, `DEFAULT_TOP_UP_LIMIT`. In force at once.
   */
  topUpLimit?: number;
  /** The first epoch the node funds or adds to from this plan; absent, the plan is in force at once. */
  fromEpoch?: number;
  /** With `fromEpoch`: the sellers pinned when the plan was saved, which calls before `fromEpoch` are routed by. */
  pinnedBefore?: PinnedSeller[];
  /** With `fromEpoch`: the first epoch of the plan saved for later that put `pinnedBefore` in force; absent when a plan in force at once did. */
  pinnedSince?: number;
}

/** The sellers pinned for a service's calls in an epoch and, when a plan saved for later put them in force, its first epoch. */
export interface Pins {
  sellers: readonly bigint[];
  since?: number;
}

/** A seller pinned for a service: the router tries it first for the service's calls. */
export interface PinnedSeller {
  serviceId: string;
  seller: bigint;
}

export interface PlannedServiceWire {
  serviceId: string;
  serviceClass: 'inference' | 'query';
  value: string;
  maxPricePerUnit: string;
  pinnedSeller?: number;
}

export type FundingSourceWire = { kind: 'wallet' } | { kind: 'account'; accountId: string };

export interface StandingPlanWire {
  services: PlannedServiceWire[];
  source: FundingSourceWire;
  renew: boolean;
  renewUntilEpoch?: number;
  topUpLimit?: number;
  /** In `plan.json` only: a request's is not read (`parsePlan`). */
  fromEpoch?: number;
  /** In `plan.json` only, with `fromEpoch`. */
  pinnedBefore?: { serviceId: string; seller: number }[];
  /** In `plan.json` only, with `fromEpoch`. */
  pinnedSince?: number;
}

/** A plan, a source or services the node cannot accept, with the reason. */
export class PlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanError';
  }
}

const UINT96_MAX = (1n << 96n) - 1n;

/** A wei amount from the wire: a decimal string, above 0 and within 96 bits. */
export function parseWei(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new PlanError(`${field} must be a decimal string of wei`);
  const wei = BigInt(value);
  if (wei === 0n || wei > UINT96_MAX) throw new PlanError(`${field} must be above 0 and fit 96 bits`);
  return wei;
}

export function parseSource(raw: unknown): FundingSource {
  const source = raw as { kind?: unknown; accountId?: unknown } | undefined;
  if (source?.kind === 'wallet') return { kind: 'wallet' };
  if (source?.kind === 'account' && typeof source.accountId === 'string' && /^[1-9]\d*$/.test(source.accountId)) {
    return { kind: 'account', accountId: BigInt(source.accountId) };
  }
  throw new PlanError("source must be { kind: 'wallet' } or { kind: 'account', accountId }");
}

/** Services from the wire, sorted by `serviceId` as the contracts require, each id once. */
export function parseServices(raw: unknown): PlannedService[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new PlanError('services must be a non-empty array');
  const services = raw.map((entry: Partial<PlannedServiceWire> | undefined, i): PlannedService => {
    if (typeof entry?.serviceId !== 'string' || !ethers.isHexString(entry.serviceId, 32)) {
      throw new PlanError(`services[${i}].serviceId must be a 32-byte hex string`);
    }
    if (entry.serviceClass !== 'inference' && entry.serviceClass !== 'query') {
      throw new PlanError(`services[${i}].serviceClass must be inference or query`);
    }
    const pinned = entry.pinnedSeller;
    if (pinned !== undefined && (!Number.isSafeInteger(pinned) || pinned <= 0)) {
      throw new PlanError(`services[${i}].pinnedSeller must be a positive identity id`);
    }
    return {
      serviceId: entry.serviceId.toLowerCase(),
      serviceClass: entry.serviceClass === 'inference' ? SERVICE_CLASS_INFERENCE : SERVICE_CLASS_QUERY,
      value: parseWei(entry.value, `services[${i}].value`),
      maxPricePerUnit: parseWei(entry.maxPricePerUnit, `services[${i}].maxPricePerUnit`),
      ...(pinned !== undefined ? { pinnedSeller: BigInt(pinned) } : {}),
    };
  });
  services.sort((a, b) => (BigInt(a.serviceId) < BigInt(b.serviceId) ? -1 : 1));
  for (let i = 1; i < services.length; i++) {
    if (services[i]!.serviceId === services[i - 1]!.serviceId) throw new PlanError(`service ${services[i]!.serviceId} is listed twice`);
  }
  return services;
}

/** A plan from a request, in force at once: a `fromEpoch` in it is not read, so `PUT /plan` saves as it always has. */
export function parsePlan(raw: unknown): StandingPlan {
  const plan = raw as Partial<StandingPlanWire> | undefined;
  if (typeof plan?.renew !== 'boolean') throw new PlanError('renew must be true or false');
  const until = plan.renewUntilEpoch;
  if (until !== undefined && (!Number.isSafeInteger(until) || until <= 0)) {
    throw new PlanError('renewUntilEpoch must be a positive epoch');
  }
  if (plan.renew && until === undefined) throw new PlanError('a plan that renews needs renewUntilEpoch, the last epoch to fund');
  const limit = plan.topUpLimit;
  // At most four decimals: the node counts the limit in basis points, and a finer one would be rounded.
  if (limit !== undefined && (typeof limit !== 'number' || limit < 0 || limit > MAX_TOP_UP_LIMIT || !/^\d+(\.\d{1,4})?$/.test(String(limit)))) {
    throw new PlanError(`topUpLimit must be a number from 0 to ${MAX_TOP_UP_LIMIT}, with at most four decimals`);
  }
  return {
    services: parseServices(plan.services),
    source: parseSource(plan.source),
    renew: plan.renew,
    ...(until !== undefined ? { renewUntilEpoch: until } : {}),
    ...(limit !== undefined ? { topUpLimit: limit } : {}),
  };
}

/**
 * The plan `plan.json` holds: a plan and, when it was saved from an epoch on, that epoch, the sellers pinned before it
 * and since when.
 */
export function parseStoredPlan(raw: unknown): StandingPlan {
  const plan = parsePlan(raw);
  const { fromEpoch: from, pinnedBefore, pinnedSince: since } = raw as { fromEpoch?: unknown; pinnedBefore?: unknown; pinnedSince?: unknown };
  if (from === undefined) return plan;
  if (!isEpoch(from)) throw new PlanError('fromEpoch must be a positive epoch');
  if (since !== undefined && (!isEpoch(since) || since >= from)) throw new PlanError('pinnedSince must be a positive epoch before fromEpoch');
  return {
    ...plan,
    fromEpoch: from,
    ...(pinnedBefore !== undefined ? { pinnedBefore: parsePinned(pinnedBefore) } : {}),
    ...(since !== undefined ? { pinnedSince: since } : {}),
  };
}

function isEpoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** `pinnedBefore` as `plan.json` holds it: each service's 32-byte id, and its seller's identity id. */
function parsePinned(raw: unknown): PinnedSeller[] {
  if (!Array.isArray(raw)) throw new PlanError('pinnedBefore must be an array');
  return raw.map((entry: { serviceId?: unknown; seller?: unknown } | null | undefined, i): PinnedSeller => {
    const serviceId = entry?.serviceId;
    const seller = entry?.seller;
    if (typeof serviceId !== 'string' || !ethers.isHexString(serviceId, 32) || typeof seller !== 'number' || !Number.isSafeInteger(seller) || seller <= 0) {
      throw new PlanError(`pinnedBefore[${i}] must be { serviceId, seller }`);
    }
    return { serviceId: serviceId.toLowerCase(), seller: BigInt(seller) };
  });
}

/**
 * The sellers pinned for calls in `epoch`: the plan's own from its first epoch on, and before it those pinned when it
 * was saved, so a plan saved for a later epoch changes no routing before then.
 */
export function pinnedAt(plan: StandingPlan | null, epoch: number): PinnedSeller[] {
  if (!plan) return [];
  if (plan.fromEpoch !== undefined && epoch < plan.fromEpoch) return plan.pinnedBefore ?? [];
  return plan.services.flatMap((s) => (s.pinnedSeller === undefined ? [] : [{ serviceId: s.serviceId, seller: s.pinnedSeller }]));
}

/**
 * The plan `store` holds, or none when `plan.json` cannot be read as a plan: a plan change replaces it, and what is
 * paid before then is approved on its own. A failed read is thrown, so nothing is sent on it.
 */
export async function readablePlan(store: { readPlan(): Promise<StandingPlan | null> }): Promise<StandingPlan | null> {
  try {
    return await store.readPlan();
  } catch (err) {
    if (err instanceof PlanError || err instanceof SyntaxError) return null;
    throw err;
  }
}

/**
 * The first epoch of the plan saved for later that put the pins of `epoch` in force: the plan's own from its first
 * epoch on, and before it the one `pinnedSince` names; none when a plan in force at once pinned them.
 */
export function pinnedSinceAt(plan: StandingPlan | null, epoch: number): number | undefined {
  if (plan?.fromEpoch === undefined) return undefined;
  return epoch < plan.fromEpoch ? plan.pinnedSince : plan.fromEpoch;
}

/**
 * The router's `pinned`: the sellers pinned for a service's calls in an epoch (`pinnedAt`), and since when, if a plan
 * saved for later pinned them (`pinnedSinceAt`), from the plan `store` holds.
 */
export function pinnedFromPlan(store: { readPlan(): Promise<StandingPlan | null> }) {
  return async (serviceId: string, epoch: number): Promise<Pins> => {
    const plan = await store.readPlan();
    const since = pinnedSinceAt(plan, epoch);
    const sellers = pinnedAt(plan, epoch).filter((p) => p.serviceId === serviceId).map((p) => p.seller);
    return since === undefined ? { sellers } : { sellers, since };
  };
}

/** Whether the plan funds `epoch`: it renews, and `epoch` is from its first epoch through its last. */
export function planFunds(plan: StandingPlan, epoch: number): boolean {
  return plan.renew && plan.renewUntilEpoch !== undefined && epoch <= plan.renewUntilEpoch && epoch >= (plan.fromEpoch ?? epoch);
}

/**
 * The limit of the automatic top-ups in `epoch` (`topUpLimit`): the plan's, or the default, while the plan renews
 * through `epoch`; 0 otherwise. A plan saved for a later epoch sets it for the running one too.
 */
export function topUpLimitAt(plan: StandingPlan, epoch: number): number {
  if (!plan.renew || plan.renewUntilEpoch === undefined || epoch > plan.renewUntilEpoch) return 0;
  return plan.topUpLimit ?? DEFAULT_TOP_UP_LIMIT;
}

/** `current`, `next` or an epoch's number, against the chain's current epoch. */
export function parseEpoch(raw: unknown, current: number): number {
  if (raw === 'current') return current;
  if (raw === 'next') return current + 1;
  const epoch = typeof raw === 'string' && /^[1-9]\d*$/.test(raw) ? Number(raw) : raw;
  if (typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch > 0) return epoch;
  throw new PlanError('epoch must be current, next or an epoch number');
}

export function sourceToWire(source: FundingSource): FundingSourceWire {
  return source.kind === 'wallet' ? { kind: 'wallet' } : { kind: 'account', accountId: source.accountId.toString() };
}

export function serviceToWire(service: PlannedService): PlannedServiceWire {
  return {
    serviceId: service.serviceId,
    serviceClass: service.serviceClass === SERVICE_CLASS_INFERENCE ? 'inference' : 'query',
    value: service.value.toString(),
    maxPricePerUnit: service.maxPricePerUnit.toString(),
    ...(service.pinnedSeller !== undefined ? { pinnedSeller: Number(service.pinnedSeller) } : {}),
  };
}

export function planToWire(plan: StandingPlan): StandingPlanWire {
  return {
    services: plan.services.map(serviceToWire),
    source: sourceToWire(plan.source),
    renew: plan.renew,
    ...(plan.renewUntilEpoch !== undefined ? { renewUntilEpoch: plan.renewUntilEpoch } : {}),
    ...(plan.topUpLimit !== undefined ? { topUpLimit: plan.topUpLimit } : {}),
    ...(plan.fromEpoch !== undefined ? { fromEpoch: plan.fromEpoch } : {}),
    ...(plan.pinnedBefore !== undefined ? { pinnedBefore: plan.pinnedBefore.map((p) => ({ serviceId: p.serviceId, seller: Number(p.seller) })) } : {}),
    ...(plan.pinnedSince !== undefined ? { pinnedSince: plan.pinnedSince } : {}),
  };
}

/** The budgets the contracts take, in strictly increasing `serviceId`. */
export function budgetsOf(services: readonly PlannedService[]): ServiceBudget[] {
  return [...services]
    .sort((a, b) => (BigInt(a.serviceId) < BigInt(b.serviceId) ? -1 : 1))
    .map(({ serviceId, serviceClass, value, maxPricePerUnit }) => ({ serviceId, serviceClass, value, maxPricePerUnit }));
}

export function valueOf(services: readonly { value: bigint }[]): bigint {
  return services.reduce((total, s) => total + s.value, 0n);
}

/** The commitment a subscription's `planDigest` makes: the buyer's budgets in the epoch, as keccak256 of their terms. */
export function planDigestOf(epoch: number, buyer: string, budgets: readonly ServiceBudget[]): string {
  return ethers.id(JSON.stringify({
    epoch,
    buyer: ethers.getAddress(buyer),
    budgets: budgets.map((b) => [b.serviceId.toLowerCase(), String(b.serviceClass), b.value.toString(), b.maxPricePerUnit.toString()]),
  }));
}
