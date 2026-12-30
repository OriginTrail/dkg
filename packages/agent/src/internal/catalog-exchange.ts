// SPDX-License-Identifier: Apache-2.0

import { AsyncLocalStorage } from 'node:async_hooks';
import type { EvmAddressV1 } from '@origintrail-official/dkg-core';

/**
 * How long the transfers of one exchange go by the chain's answer to which of this node's own
 * agents is a member, counted from the moment the node asked.
 */
export const CATALOG_EXCHANGE_OWN_MEMBERSHIP_MS = 5_000;

interface CatalogExchange {
  active: boolean;
  /** The own agent that the chain's latest answer named, by the accepted policy and member list that it was compared with. */
  readonly answers: WeakMap<object, { readonly askedAt: number; readonly member: EvmAddressV1 | undefined }>;
}

const exchanges = new AsyncLocalStorage<CatalogExchange>();

/**
 * Transfers that this node starts and that belong together: fetching one announced catalog with
 * its objects and bundles, sending a peer the catalogs it asked for, announcing one catalog to the
 * peers, or asking the peers for theirs. Once the chain has said which of the node's own agents is
 * a member of the private graph, the transfers that follow go by that answer. The node asks again
 * when it has accepted another policy or member list meanwhile, when the answer is
 * {@link CATALOG_EXCHANGE_OWN_MEMBERSHIP_MS} old, when a later answer named none of its agents, and
 * when it doesn't have the named agent any more.
 * Who the peer is and whether it is a member is checked for every single transfer.
 */
export async function withCatalogExchange<Value>(work: () => Value | Promise<Value>): Promise<Value> {
  const outer = exchanges.getStore();
  const exchange: CatalogExchange = {
    active: true,
    // One inside of another is part of it, also when the outer one ends first.
    answers: outer?.active === true ? outer.answers : new WeakMap(),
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

/** Transfers that ask for themselves, each one, also when they are started inside of an exchange. */
export function outsideCatalogExchange<Value>(work: () => Promise<Value>): Promise<Value> {
  return exchanges.run({ active: false, answers: new WeakMap() }, work);
}

/** This node's agent that a recent answer of the chain in this exchange named, for the accepted state `held`. */
export function ownMemberInExchange(held: object): EvmAddressV1 | undefined {
  const exchange = exchanges.getStore();
  const answer = exchange?.active === true ? exchange.answers.get(held) : undefined;
  if (answer === undefined || performance.now() - answer.askedAt >= CATALOG_EXCHANGE_OWN_MEMBERSHIP_MS) return undefined;
  return answer.member;
}

/**
 * Keep for the rest of this exchange which of this node's agents is a member of `held`, if any, as the
 * chain said when it was asked at `askedAt`. Of two questions that overlapped the later one counts.
 */
export function noteOwnMemberInExchange(held: object, askedAt: number, member: EvmAddressV1 | undefined): void {
  const answers = exchanges.getStore()?.answers;
  const latest = answers?.get(held);
  if (latest === undefined || latest.askedAt <= askedAt) answers?.set(held, { askedAt, member });
}
