// SPDX-License-Identifier: Apache-2.0

/**
 * The marketplace facade (OT-RFC-27): the chain adapter's marketplace surface,
 * for the daemon's buyer and seller, as the account facade gives the
 * Conviction Account methods; and the peer protocol's transport:
 * `quote` and `serve`, request and response, over the node's messenger.
 * A marketplace message is sent request-owned: it never goes through the
 * durable outbox, since a request that waited would expire anyway.
 */

import { PROTOCOL_MARKETPLACE_QUOTE, PROTOCOL_MARKETPLACE_SERVE, createOperationContext } from '@origintrail-official/dkg-core';
import { marketplaceChainOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { localContextGraphIdMatchesCommittedNameHash } from './context-graph-binding-state.js';
import type { DKGAgent } from './dkg-agent.js';
import { DKGAgentBase } from './dkg-agent-base.js';
import { finalizedPublishPolicyIsFreshV1, readFinalizedContextGraphPolicyV1 } from './dkg-agent-cg-registry.js';
import { ON_CHAIN_PUBLISH_POLICY_CACHE_TTL_MS } from './dkg-agent-constants.js';

export type MarketplaceMessage = 'quote' | 'serve';

/** A handler gets a message's bytes and the sending peer, and returns the answer's bytes. */
export type MarketplaceHandler = (payload: Uint8Array, peerId: string) => Promise<Uint8Array>;

const PROTOCOLS: Record<MarketplaceMessage, string> = {
  quote: PROTOCOL_MARKETPLACE_QUOTE,
  serve: PROTOCOL_MARKETPLACE_SERVE,
};

export class MarketplaceAgentMethods extends DKGAgentBase {
  /** The chain's marketplace, or `null` when the chain has none (no chain configured). */
  marketplaceChain(): MarketplaceChainAdapter | null {
    return marketplaceChainOf(this.chain);
  }

  /**
   * A context graph's access policy and owner now, both from one finalized authority snapshot of the graph this id is
   * registered as: active, and bound to the name the chain committed. Never from the policy cache, whose keys mix slot
   * numbers with local names (a local graph named "42" would take slot 42's entry), nor from local metadata, which can
   * lag a transfer.
   * - `accessPolicy` (0 public, 1 private) never changes on chain: a projection served stale still says it.
   * - `owner`, lowercased, moves on chain: only a projection served fresh says it.
   * `undefined` when the index cannot tell (none, a graph not registered, inactive or bound to another name, an unread
   * projection): a caller deciding what this node may do with the graph fails closed.
   */
  async getContextGraphOnChainAccess(
    this: DKGAgent,
    contextGraphId: string,
    options: { signal?: AbortSignal; maxAgeMs?: number } = {},
  ): Promise<{ accessPolicy: 0 | 1; owner?: string } | undefined> {
    const { signal } = options;
    if (
      this.chain?.contextGraphAuthorityIndexRevisionReader?.readContextGraphAuthorityIndexSnapshots === undefined
      || typeof this.readFinalizedContextGraphAuthoritySnapshotV1 !== 'function'
    ) return undefined;
    // Through its registration, a number too: a local graph named "42" may be bound to another slot than 42.
    const binding = typeof this.resolveContextGraphRegistrationBinding === 'function'
      ? await this.resolveContextGraphRegistrationBinding(contextGraphId, { signal }).catch(() => null)
      : null;
    if (binding?.kind !== 'registered') return undefined;
    const onChainId = binding.onChainId.toString();
    const read = await readFinalizedContextGraphPolicyV1(
      {
        readSnapshot: (id, readOptions) => this.readFinalizedContextGraphAuthoritySnapshotV1(id, { ...readOptions, signal }),
        isWireIdKeyedSubscription: (localId) => this.isWireIdKeyedSubscription(localId),
        warn: (ctx, message) => this.log.warn(ctx, message),
      },
      contextGraphId,
      onChainId,
      BigInt(onChainId),
      createOperationContext('resolve'),
    );
    if (read.kind !== 'policies') return undefined;
    // A name bound to the slot of its own number is still a name, checked against the one the chain committed: only a
    // bare slot reference goes unchecked (the shared read skips the check whenever the two strings are equal).
    if (
      binding.provenance !== 'numeric-id'
      && !localContextGraphIdMatchesCommittedNameHash(contextGraphId, read.nameHash, (localId) => this.isWireIdKeyedSubscription(localId))
    ) return undefined;
    // Ownership moves on chain, as the publish bit does: it is taken only from a projection served fresh.
    const fresh = finalizedPublishPolicyIsFreshV1(read.served, options.maxAgeMs ?? ON_CHAIN_PUBLISH_POLICY_CACHE_TTL_MS);
    return { accessPolicy: read.accessPolicy, ...(fresh ? { owner: read.owner.toLowerCase() } : {}) };
  }

  /**
   * Answer the peer protocol's messages: a seller's handlers, each with the
   * most bytes it takes in. Returns the function that removes them.
   */
  registerMarketplaceHandlers(
    handlers: Record<MarketplaceMessage, MarketplaceHandler>,
    maxWireBytes: Record<MarketplaceMessage, number>,
  ): () => void {
    return this.messenger.registerGroup((Object.keys(PROTOCOLS) as MarketplaceMessage[]).map((kind) => ({
      protocolId: PROTOCOLS[kind],
      handler: handlers[kind],
      options: { maxWireBytes: maxWireBytes[kind] },
    })));
  }

  /**
   * Send one message to a seller and wait for its answer, within `timeoutMs`
   * and reading at most `maxReadBytes`. `messageId` names the request, so a
   * retry of the same request is the same message to both messengers.
   */
  async sendMarketplaceMessage(
    peerId: string,
    kind: MarketplaceMessage,
    payload: Uint8Array,
    opts: { timeoutMs: number; maxReadBytes: number; messageId?: string },
  ): Promise<Uint8Array> {
    const result = await this.messenger.sendRequestOwned(peerId, PROTOCOLS[kind], payload, opts);
    if (!result.delivered) throw new Error(`marketplace ${kind} to ${peerId} was not delivered: ${result.error}`);
    return result.response;
  }
}
