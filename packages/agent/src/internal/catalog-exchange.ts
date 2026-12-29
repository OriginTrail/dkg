// SPDX-License-Identifier: Apache-2.0

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * How long the transfers of one exchange go by the chain's answer to which of this node's own
 * agents is a member, counted from the moment the node asked.
 */
export const CATALOG_EXCHANGE_OWN_MEMBERSHIP_MS = 5_000;

interface CatalogExchange {
  active: boolean;
  /** When the chain was asked, by the accepted policy and member list its answer agreed with. */
  readonly askedAt: WeakMap<object, number>;
}

const exchanges = new AsyncLocalStorage<CatalogExchange>();

/**
 * Transfers that this node starts and that belong together: fetching one announced catalog with
 * its objects and bundles, sending a peer the catalogs it asked for, announcing one catalog to the
 * peers, or asking the peers for theirs. Once the chain has said which of the node's own agents is
 * a member of the private graph, the transfers that follow go by that answer. The node asks again
 * when it has accepted another policy or member list meanwhile, and when the answer is
 * {@link CATALOG_EXCHANGE_OWN_MEMBERSHIP_MS} old. Who the peer is and whether it is a member is
 * checked for every single transfer.
 */
export async function withCatalogExchange<Value>(work: () => Value | Promise<Value>): Promise<Value> {
  const outer = exchanges.getStore();
  const exchange: CatalogExchange = {
    active: true,
    // One inside of another is part of it, also when the outer one ends first.
    askedAt: outer?.active === true ? outer.askedAt : new WeakMap(),
  };
  return exchanges.run(exchange, async () => {
    try {
      return await work();
    } finally {
      // What the exchange started may outlive it. From here on that asks for itself.
      exchange.active = false;
    }
  });
}

/** Whether this exchange has a recent answer of the chain for the accepted state `held`. */
export function isOwnMembershipKnownInExchange(held: object): boolean {
  const exchange = exchanges.getStore();
  const askedAt = exchange?.active === true ? exchange.askedAt.get(held) : undefined;
  return askedAt !== undefined && performance.now() - askedAt < CATALOG_EXCHANGE_OWN_MEMBERSHIP_MS;
}

/** Keep for the rest of this exchange that the chain, asked at `askedAt`, agreed with `held`. */
export function noteOwnMembershipInExchange(held: object, askedAt: number): void {
  exchanges.getStore()?.askedAt.set(held, askedAt);
}
