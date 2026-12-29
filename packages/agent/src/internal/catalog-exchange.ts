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

interface CatalogTransfer {
  readonly operation: string;
  readonly remotePeerId: string;
}

const exchanges = new AsyncLocalStorage<CatalogExchange>();

/** The same for what a peer sends this node, by accepted state and peer; the last answer comes last. */
const incoming = new WeakMap<object, Map<string, number>>();

/**
 * Transfers that belong together: fetching one announced catalog with its objects and bundles,
 * sending a peer the catalogs it asked for, announcing one catalog to the peers, or asking the
 * peers for theirs. The node reads from the chain once for all of them which of its own agents is
 * a member of the private graph. It reads again when it has accepted another policy or member list
 * meanwhile, and when the answer is {@link CATALOG_EXCHANGE_OWN_MEMBERSHIP_MS} old. Who the peer
 * is and whether it is a member is checked for every single transfer.
 *
 * A peer that fetches a catalog here asks for its parts one after the other. What one peer sends
 * within that time is one exchange as well, without a call of this function.
 */
export function withCatalogExchange<Value>(work: () => Value | Promise<Value>): Promise<Value> {
  if (exchanges.getStore()?.active === true) return Promise.resolve(work());
  const exchange: CatalogExchange = { active: true, askedAt: new WeakMap() };
  return exchanges.run(exchange, async () => {
    try {
      return await work();
    } finally {
      // What the exchange started may outlive it. From here on that asks for itself.
      exchange.active = false;
    }
  });
}

/** Whether the exchange of `transfer` has a recent answer of the chain for the accepted state `held`. */
export function isOwnMembershipKnownInExchange(held: object, transfer: CatalogTransfer): boolean {
  const exchange = exchanges.getStore();
  const askedAt = isIncoming(transfer)
    ? incoming.get(held)?.get(transfer.remotePeerId)
    : exchange?.active === true ? exchange.askedAt.get(held) : undefined;
  return askedAt !== undefined && performance.now() - askedAt < CATALOG_EXCHANGE_OWN_MEMBERSHIP_MS;
}

/** Keep for the rest of the exchange of `transfer` that the chain, asked at `askedAt`, agreed with `held`. */
export function noteOwnMembershipInExchange(held: object, transfer: CatalogTransfer, askedAt: number): void {
  if (!isIncoming(transfer)) {
    exchanges.getStore()?.askedAt.set(held, askedAt);
    return;
  }
  const peers = incoming.get(held) ?? new Map<string, number>();
  for (const [peerId, earlier] of peers) {
    if (askedAt - earlier < CATALOG_EXCHANGE_OWN_MEMBERSHIP_MS) break;
    peers.delete(peerId);
  }
  peers.delete(transfer.remotePeerId);
  incoming.set(held, peers.set(transfer.remotePeerId, askedAt));
}

function isIncoming({ operation }: CatalogTransfer): boolean {
  return operation.endsWith('-inbound');
}
