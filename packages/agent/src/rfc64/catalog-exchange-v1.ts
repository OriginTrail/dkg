// SPDX-License-Identifier: Apache-2.0

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * How long the transfers of one exchange go by the chain's answer to which of this node's own
 * agents is a member, counted from the moment the node asked.
 */
export const RFC64_CATALOG_EXCHANGE_OWN_MEMBERSHIP_MS_V1 = 5_000;

interface Rfc64CatalogExchangeV1 {
  active: boolean;
  /** When the chain was asked, by the accepted policy and member list its answer agreed with. */
  readonly askedAt: WeakMap<object, number>;
}

const exchangesV1 = new AsyncLocalStorage<Rfc64CatalogExchangeV1>();

/**
 * Transfers that belong together: fetching one announced catalog with its objects and bundles,
 * sending a peer the catalogs it asked for, announcing one catalog to the peers, or asking the
 * peers for theirs. The node reads from the chain once for all of them which of its own agents is
 * a member of the private graph. It reads again when it has accepted another policy or member list
 * meanwhile, and when the answer is {@link RFC64_CATALOG_EXCHANGE_OWN_MEMBERSHIP_MS_V1} old. Who
 * the peer is and whether it is a member is checked for every single transfer.
 */
export function withRfc64CatalogExchangeV1<Value>(
  work: () => Value | Promise<Value>,
): Promise<Value> {
  if (exchangesV1.getStore()?.active === true) return Promise.resolve(work());
  const exchange: Rfc64CatalogExchangeV1 = { active: true, askedAt: new WeakMap() };
  return exchangesV1.run(exchange, async () => {
    try {
      return await work();
    } finally {
      // What the exchange started may outlive it. From here on that asks for itself.
      exchange.active = false;
    }
  });
}

/** Whether this exchange has a recent answer of the chain for the accepted state `held`. */
export function isOwnMembershipKnownInExchangeV1(held: object): boolean {
  const exchange = exchangesV1.getStore();
  const askedAt = exchange?.active === true ? exchange.askedAt.get(held) : undefined;
  return askedAt !== undefined
    && performance.now() - askedAt < RFC64_CATALOG_EXCHANGE_OWN_MEMBERSHIP_MS_V1;
}

/** Keep for the rest of this exchange that the chain, asked at `askedAt`, agreed with `held`. */
export function noteOwnMembershipInExchangeV1(held: object, askedAt: number): void {
  exchangesV1.getStore()?.askedAt.set(held, askedAt);
}
