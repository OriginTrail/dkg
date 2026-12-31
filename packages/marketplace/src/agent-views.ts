// SPDX-License-Identifier: Apache-2.0

/**
 * What the node API's agent routes (`/api/marketplace/agent`) read for an agent connected to the node (OT-RFC-27):
 *   - the services on offer, each with its sellers' prices, and what this node's plan and its subscriptions for the
 *     running and the next epoch hold of it;
 *   - what agents may do here: buy within the operator's cap, and what they spent on the running and the next
 *     epoch; call through the node, and what the access key those calls are charged to has left; and what this
 *     epoch's and the next epoch's subscriptions have used and have left of each budget.
 * Amounts are decimal strings of wei with `…Trac` siblings; times are chain seconds.
 */
import { subscriptionIdOf } from '@origintrail-official/dkg-chain';
import { agentPurchasesOf, type AgentSettings } from './agent-purchases.js';
import type { Buyer } from './buyer.js';
import { catalogView, liveOffers } from './catalog.js';
import type { Gateway } from './gateway.js';
import { sourceToWire } from './plan.js';
import { amount, subscriptionsView } from './views.js';

const RESTART = "in the node's config, then restart the node";

/** What agents may spend on `epoch`, and what they spent. */
async function spendingOn(buyer: Buyer, settings: AgentSettings, epoch: number) {
  const spent = await agentPurchasesOf(buyer).spentOn(epoch);
  const left = settings.maxSpendPerEpoch > spent ? settings.maxSpendPerEpoch - spent : 0n;
  return { epoch, ...amount('spent', spent), ...amount('left', left) };
}

/**
 * Whether agents can call through the node, and the access key their calls are charged to: its budget, what its
 * calls cost and hold, and what it has left; for a key whose budget renews with the plan, those of `epoch`, the
 * running one, as the gateway counts them. When they cannot, `refusal` says why and what to change.
 */
async function callsView(gateway: Gateway | undefined, settings: AgentSettings, now: number, epoch: number) {
  if (settings.callKey === null) {
    return {
      enabled: false,
      refusal: `calls through the node are off; the node operator makes an access key (dkg marketplace keys make) and names its id in marketplace.agents.callKey ${RESTART}`,
    };
  }
  const key = gateway ? (await gateway.keys.list(epoch)).find((k) => k.keyId === settings.callKey) : undefined;
  if (!key) return { enabled: false, keyId: settings.callKey, refusal: `no access key ${settings.callKey} on this node; the node operator names one of its keys in marketplace.agents.callKey ${RESTART}` };
  const spent = BigInt(key.spent);
  const reserved = BigInt(key.reserved);
  const budget = BigInt(key.budget);
  const left = budget > spent + reserved ? budget - spent - reserved : 0n;
  const expired = key.expiresAt !== null && now >= key.expiresAt;
  return {
    enabled: !key.revoked && !expired,
    keyId: key.keyId,
    label: key.label,
    ...amount('budget', budget),
    ...amount('spent', spent),
    ...amount('reserved', reserved),
    ...amount('left', left),
    services: key.services,
    expiresAt: key.expiresAt,
    revoked: key.revoked,
    ...(key.revoked || expired ? { refusal: `access key ${key.keyId} was ${key.revoked ? 'revoked' : 'expired'}; the node operator names a live key in marketplace.agents.callKey ${RESTART}` } : {}),
  };
}

/** The model of each service offered in `epochs`, by service id. */
async function modelsOf(gateway: Gateway | undefined, epochs: number[]): Promise<Map<string, string>> {
  const models = new Map<string, string>();
  if (!gateway) return models;
  for (const o of await liveOffers(gateway, epochs)) if (!models.has(o.serviceId)) models.set(o.serviceId, o.model);
  return models;
}

/**
 * What agents may do with the marketplace here (`GET /agent`): buy, within what cap and source, and what they spent
 * on the running and the next epoch; call through the node, and what the calls' key has left; and the running and
 * the next epoch's subscriptions, each budget with what it used, what this node's calls hold, what it has left and
 * its soft ceiling, and the model it is for when a seller offers it.
 */
export async function agentStatusView(buyer: Buyer, gateway: Gateway | undefined, settings: AgentSettings) {
  const times = await buyer.chain.getEpochTimes();
  const epochs = [times.epoch, times.epoch + 1];
  const held = gateway ? (id: string, index: number) => gateway.budgetExposure(id, index) : undefined;
  const [spending, calls, { subscriptions }, models] = await Promise.all([
    Promise.all(epochs.map((e) => spendingOn(buyer, settings, e))),
    callsView(gateway, settings, times.now, times.epoch),
    subscriptionsView(buyer, epochs, held),
    modelsOf(gateway, epochs),
  ]);
  return {
    epoch: times.epoch,
    epochStartsAt: times.startsAt,
    epochEndsAt: times.endsAt,
    now: times.now,
    buying: {
      enabled: settings.buying,
      ...amount('maxSpendPerEpoch', settings.maxSpendPerEpoch),
      source: sourceToWire(settings.source),
      spending,
      ...(settings.buying ? {} : { refusal: `buying by agents is off on this node; the node operator turns it on with marketplace.agents.buying and marketplace.agents.maxSpendPerEpoch (TRAC wei) ${RESTART}` }),
    },
    calls,
    subscriptions: subscriptions.map((s) => ({
      ...s,
      budgets: s.budgets.map((b) => ({ ...b, ...(models.has(b.serviceId.toLowerCase()) ? { model: models.get(b.serviceId.toLowerCase()) } : {}) })),
    })),
  };
}

/**
 * The services on offer this epoch (`GET /agent/services`), those whose model or id contains `match` when it is
 * given: each with its class and unit, its sellers' prices this epoch and the next, and what this node's plan holds
 * of it (renewed by the job, which agents never change) and its subscriptions have left this epoch and hold for the
 * next one.
 */
export async function agentServicesView(buyer: Buyer, gateway: Gateway, settings: AgentSettings, match?: string) {
  const catalog = await catalogView(gateway);
  const nextId = subscriptionIdOf(buyer.buyerWallet, catalog.epoch + 1);
  const [plan, nextBudgets] = await Promise.all([
    buyer.store.readPlan(),
    buyer.chain.subscriptionExists(nextId).then((funded) => (funded ? buyer.chain.getBudgets(nextId) : [])),
  ]);
  const needle = match?.trim().toLowerCase();
  const services = catalog.services
    .filter((s) => !needle || s.label.toLowerCase().includes(needle) || s.serviceId.includes(needle))
    .map((s) => {
      const planned = plan?.services.find((p) => p.serviceId === s.serviceId);
      const next = nextBudgets.find((b) => b.serviceId.toLowerCase() === s.serviceId);
      return {
        serviceId: s.serviceId,
        model: s.label,
        serviceClass: s.serviceClass,
        unit: s.offers[0]?.unit ?? 'token',
        ...amount('priceMin', BigInt(s.priceMin)),
        ...amount('priceMax', BigInt(s.priceMax)),
        sellers: s.offers.map((o) => ({
          seller: o.seller,
          pricePerUnit: o.pricePerUnit,
          pricePerUnitTrac: o.pricePerUnitTrac,
          ...('nextPricePerUnit' in o ? { nextPricePerUnit: o.nextPricePerUnit, nextPricePerUnitTrac: o.nextPricePerUnitTrac } : {}),
          available: o.available,
          ...('maxRequestBytes' in o ? { maxRequestBytes: o.maxRequestBytes } : {}),
          ...('contextTokens' in o ? { contextTokens: o.contextTokens } : {}),
        })),
        plan: planned && plan
          ? { ...amount('value', planned.value), renew: plan.renew, ...(plan.renewUntilEpoch !== undefined ? { renewUntilEpoch: plan.renewUntilEpoch } : {}) }
          : null,
        thisEpoch: s.covered ? { funded: true, ...amount('left', BigInt(s.covered.left)) } : { funded: false },
        nextEpoch: next ? { funded: true, ...amount('value', next.value) } : { funded: false },
      };
    });
  return { epoch: catalog.epoch, fx: catalog.fx, buying: settings.buying, services };
}
