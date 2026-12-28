// SPDX-License-Identifier: Apache-2.0

/**
 * The buyer's top-up keys (OT-RFC-27): the records of `top-ups.jsonl`, and
 * what they leave the node knowing of each key. This module alone writes and
 * reads their format, a top-up's request included: the buyer sends and
 * records, and the automatic top-ups read what the node's own added, typed
 * (`autoTopUpsOf`).
 * - A key's top-up is `sent`, with the request it names, the budgets before
 *   it, the cost its checks found and whether it outlives its epoch; then
 *   `done`, with its answer. One refused before it went is `refused`: its key
 *   is free again, as is that of one that surely added nothing
 *   (`addedNothing`). A record written before keys kept a cost has none.
 * - An automatic top-up refused, by its checks or by the contract, is
 *   `closed`, with its refusal: its key takes no other, so none goes for that
 *   value again until it moves (a top-up by hand) or the epoch ends.
 * - An automatic top-up's key is the subscription's value before it
 *   (`autoTopUpKey`), after `auto/`: a key a caller sends cannot hold a `/`.
 * - A top-up its caller gave no key gets one of its own (`ownTopUpKey`), after
 *   `call/`: no repeat names it, and a plan's additions see it.
 * - The key of a plan's addition to a funded epoch names the subscription and
 *   the first service added (`planTopUpKey`), after `plan/`. A service that a
 *   kept key names goes into no other addition (`planAdditionOf`).
 */
import { randomUUID } from 'node:crypto';
import { enrichEvmError, isSurelyNotSent, type SubscriptionTopUp } from '@origintrail-official/dkg-chain';
import type { AutoTopUps } from './auto-top-up.js';
import { serviceToWire, type PlannedService, type PlannedServiceWire } from './plan.js';

/** The record of a top-up's key: sent, answered (with what its transaction paid), refused before it went, or closed. */
export type TopUpRecord =
  | { type: 'sent'; key: string; request: string; subscriptionId: string; epoch: number; before: Record<string, string>; cost?: string; keepAfterEpoch?: true }
  | { type: 'done'; key: string; txHash: string | null; blockNumber: number | null; cost?: string }
  | { type: 'refused'; key: string }
  | { type: 'closed'; key: string; request: string; subscriptionId: string; epoch: number; before: Record<string, string>; code: string; args: string[] };

/** A key's answer as its record keeps it. */
export type TopUpDone = Omit<Extract<TopUpRecord, { type: 'done' }>, 'type' | 'key'>;

/**
 * What the node knows of a key: the request it names, its epoch, budgets before it and cost, whether it outlives its
 * epoch, and its answer once known; or, for an automatic top-up refused, the refusal that closed it.
 */
export type TopUpKey = {
  request: string; subscriptionId: string; epoch: number; before: Record<string, string>; cost?: string; keepAfterEpoch?: true; done?: TopUpDone;
  closed?: { code: string; args: string[] };
};

/** A top-up's request as its key names it: the subscription, and the services in order of id. */
export function topUpRequestOf(subscriptionId: string, services: readonly PlannedService[]): string {
  return JSON.stringify({ subscriptionId, services: [...services].sort(byServiceId).map(serviceToWire) });
}

/** A top-up key's record folded into the keys: sent, answered, refused before it went (the key free again), or closed. */
export function applyTopUp(keys: Map<string, TopUpKey>, r: TopUpRecord): void {
  if (r.type === 'sent') {
    const { request, subscriptionId, epoch, before } = r;
    keys.set(r.key, {
      request, subscriptionId, epoch, before,
      ...(r.cost !== undefined ? { cost: r.cost } : {}),
      ...(r.keepAfterEpoch === true ? { keepAfterEpoch: true as const } : {}),
    });
  } else if (r.type === 'refused') {
    keys.delete(r.key);
  } else if (r.type === 'closed') {
    const { request, subscriptionId, epoch, before, code, args } = r;
    keys.set(r.key, { request, subscriptionId, epoch, before, closed: { code, args } });
  } else {
    const kept = keys.get(r.key);
    if (kept) kept.done = { txHash: r.txHash, blockNumber: r.blockNumber, ...(r.cost !== undefined ? { cost: r.cost } : {}) };
  }
}

/** A top-up's answer as its record keeps it. */
export const doneOf = (sent: SubscriptionTopUp): TopUpDone => ({ txHash: sent.hash, blockNumber: sent.blockNumber, cost: sent.cost.toString() });

/** A key's records as a journal rewritten without the ended epochs keeps them: sent, then its answer; or closed. */
export function recordsOf(key: string, k: TopUpKey): TopUpRecord[] {
  const { request, subscriptionId, epoch, before } = k;
  if (k.closed) return [{ type: 'closed', key, request, subscriptionId, epoch, before, ...k.closed }];
  return [
    {
      type: 'sent', key, request, subscriptionId, epoch, before,
      ...(k.cost !== undefined ? { cost: k.cost } : {}),
      ...(k.keepAfterEpoch ? { keepAfterEpoch: true as const } : {}),
    },
    ...(k.done ? [{ type: 'done' as const, key, ...k.done }] : []),
  ];
}

/** The keys of automatic top-ups begin with this: a key a caller sends cannot hold a `/`. */
export const AUTO_TOP_UP_KEY = 'auto/';

/**
 * An automatic top-up's key: the subscription's value before it. A top-up whose outcome is not known keeps its key
 * sent, so none goes after it until the value moves, by that top-up landing or by another.
 */
export function autoTopUpKey(subscriptionId: string, budgets: readonly { value: bigint }[]): string {
  return `${AUTO_TOP_UP_KEY}${subscriptionId.toLowerCase()}/${budgets.reduce((v, b) => v + b.value, 0n)}`;
}

/**
 * The automatic top-ups of a subscription from the buyer's top-up keys, in the order sent: what each service had
 * added, one not known to have gone counted and one refused not, and what it held before the first.
 */
export function autoTopUpsOf(keys: ReadonlyMap<string, TopUpKey>, subscriptionId: string): AutoTopUps {
  const id = subscriptionId.toLowerCase();
  const added = new Map<string, bigint>();
  const before = new Map<string, bigint>();
  for (const [key, k] of keys) {
    if (!key.startsWith(AUTO_TOP_UP_KEY) || k.subscriptionId !== id || k.closed) continue;
    for (const s of servicesOf(k.request)) {
      added.set(s.serviceId, (added.get(s.serviceId) ?? 0n) + BigInt(s.value));
      if (!before.has(s.serviceId)) before.set(s.serviceId, BigInt(k.before[s.serviceId] ?? '0'));
    }
  }
  return { added, before };
}

/** The hash of a transaction that was mined and reverted, from its receipt, which has no revert data to decode. */
export function revertedTxOf(err: unknown): string | undefined {
  const { receipt } = (err ?? {}) as { receipt?: { status?: unknown; hash?: unknown } };
  return receipt?.status === 0 ? String(receipt.hash) : undefined;
}

/** Whether a payment that failed with `err` surely added nothing: refused by the contract, mined and reverted, or never sent. */
export function addedNothing(err: unknown): boolean {
  return enrichEvmError(err) !== null || revertedTxOf(err) !== undefined || isSurelyNotSent(err);
}

/** The key of a top-up whose caller gave none. */
export const ownTopUpKey = (): string => `call/${randomUUID()}`;

/** The key of a plan's addition of `services` to a subscription. While it is kept, no other addition has its services. */
export function planTopUpKey(subscriptionId: string, services: readonly PlannedService[]): string {
  return `plan/${subscriptionId.toLowerCase()}/${services[0]!.serviceId.toLowerCase()}`;
}

/** A top-up whose outcome is not known, as it was sent: its key, how many services it pays for, and what it costs, where its record says. */
export interface OpenTopUp {
  key: string;
  services: number;
  cost?: bigint;
}

/** What a plan adds to a subscription now, and the top-ups with services of the plan that it waits for. */
export interface PlanAddition {
  add: PlannedService[];
  open: OpenTopUp[];
}

/**
 * What a plan adds of the services a subscription is `missing`. One that a top-up kept for the subscription names, whoever
 * sent it, is not added: it went, though the budgets read do not show it yet, or it may have gone, and that top-up is `open`.
 */
export function planAdditionOf(keys: ReadonlyMap<string, TopUpKey>, subscriptionId: string, missing: readonly PlannedService[]): PlanAddition {
  // By service: the first top-up whose outcome is not known, one object for all its services; `null` when each one went.
  const named = new Map<string, OpenTopUp | null>();
  for (const [key, k] of keys) {
    if (k.subscriptionId !== subscriptionId.toLowerCase() || k.closed) continue;
    const services = servicesOf(k.request);
    const open = k.done ? null : { key, services: services.length, ...(k.cost !== undefined ? { cost: BigInt(k.cost) } : {}) };
    for (const { serviceId } of services) if (!named.get(serviceId.toLowerCase())) named.set(serviceId.toLowerCase(), open);
  }
  const open = new Set(missing.flatMap((s) => named.get(s.serviceId) ?? []));
  return { add: missing.filter((s) => !named.has(s.serviceId)), open: [...open] };
}

/** An alert for each of the open top-ups `keys` that no alert has `told` yet. */
export function openTopUpAlerts(told: Set<string>, epoch: number, keys: readonly string[]): { epoch: number; code: string; message: string }[] {
  const untold = keys.filter((key) => !told.has(key));
  for (const key of untold) told.add(key);
  return untold.map((key) => ({
    epoch, code: 'TopUpOutcomeUnknown',
    message: `it is not known yet whether the payment for the services the plan adds to epoch ${epoch} went through, ` +
      `and it is not sent again: TopUpOutcomeUnknown(${key})`,
  }));
}

/** A request's services, as `topUpRequestOf` wrote them. */
function servicesOf(request: string): PlannedServiceWire[] {
  return (JSON.parse(request) as { services: PlannedServiceWire[] }).services;
}

const byServiceId = (a: { serviceId: string }, b: { serviceId: string }) => (BigInt(a.serviceId) < BigInt(b.serviceId) ? -1 : 1);
