// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 publisher lists, agent side: read a registered graph's list, and
 * add keys to it or remove keys from it. On ContextGraphs 10.1.0 a curated
 * graph binds a Knowledge Asset only when its author is on this list.
 *
 * Only the graph's curator on this node may change the list, as only it may
 * change the roster. The chain sends the change with the node wallet that owns
 * the graph, because the contract takes it from the owner only.
 */
import {
  hasContextGraphPublisherListAdmin,
  InvalidContextGraphPublishersError,
  MAX_CONTEXT_GRAPH_PUBLISHERS,
  normalizeContextGraphPublishers,
  type ContextGraphPublisherListAdmin,
  type ContextGraphPublisherListChange,
} from '@origintrail-official/dkg-chain';
import { DKGAgentBase } from './dkg-agent-base.js';
import type { DKGAgent } from './dkg-agent.js';

/** The network keeps no publisher lists: its ContextGraphs predates 10.1.0, or the chain adapter cannot reach them. */
export const PUBLISHER_LISTS_UNSUPPORTED = 'CONTEXT_GRAPH_PUBLISHER_LISTS_UNSUPPORTED';

export interface ContextGraphPublisherListView {
  contextGraphId: string;
  onChainId: string;
  /** Who may author Knowledge Assets in the graph while it is curated. */
  publishers: string[];
}

export interface ContextGraphPublisherListChangeResult extends ContextGraphPublisherListView {
  /**
   * The keys this change added or removed, going by the list read before it.
   * Empty when that read showed every key already in (add) or out (remove).
   * The change is sent either way, because the read can lag the chain.
   */
  changed: string[];
  /** The transaction. */
  txHash: string;
}

function publisherListsUnsupported(): Error {
  return Object.assign(
    new Error("This network's ContextGraphs is older than 10.1.0 and keeps no publisher lists to read or change."),
    { code: PUBLISHER_LISTS_UNSUPPORTED },
  );
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export class PublisherListAgentMethods extends DKGAgentBase {
  /** The graph's publisher list as the author check uses it. */
  async getContextGraphPublishers(this: DKGAgent, contextGraphId: string): Promise<ContextGraphPublisherListView> {
    const { chain, onChainId } = await this.publisherListTarget(contextGraphId);
    return { contextGraphId, onChainId: onChainId.toString(), publishers: await readList(chain, onChainId) };
  }

  /**
   * Add `publishers` to the graph's list, or remove them from it, in one
   * transaction. Only the graph's curator on this node may ask; a node wallet
   * must own the graph. Every key is sent, including one the list read shows
   * already in (add) or out (remove): that read can lag the chain, and the
   * contract skips such keys itself. Removing every key freezes a curated
   * graph: nobody can publish into it.
   */
  async changeContextGraphPublishers(
    this: DKGAgent,
    contextGraphId: string,
    change: ContextGraphPublisherListChange,
    publishers: unknown,
    callerAgentAddress?: string,
  ): Promise<ContextGraphPublisherListChangeResult> {
    const requested = normalizeContextGraphPublishers(publishers);
    if (requested.length === 0) {
      throw new InvalidContextGraphPublishersError('publishers must name at least one address.');
    }
    await this.assertContextGraphOwner(contextGraphId, callerAgentAddress, 'change its publisher list');
    const { chain, onChainId } = await this.publisherListTarget(contextGraphId);
    const current = await readList(chain, onChainId);
    const isListed = (key: string) => current.some((listed) => sameAddress(listed, key));
    const changed = requested.filter((key) => isListed(key) === (change === 'remove'));
    if (change === 'add' && current.length + changed.length > MAX_CONTEXT_GRAPH_PUBLISHERS) {
      throw new InvalidContextGraphPublishersError(
        `A graph lists at most ${MAX_CONTEXT_GRAPH_PUBLISHERS} publishers: this one lists ${current.length}, ` +
          `and the change would add ${changed.length}.`,
      );
    }
    const view = { contextGraphId, onChainId: onChainId.toString() };
    // Not only the keys the read says would change: a read can miss a change it has not seen yet,
    // and a removal dropped on its word would leave that author able to publish.
    const tx = await chain.changeContextGraphPublishers(onChainId, change, requested);
    if (!tx.success) {
      throw new Error(`Changing the publisher list of context graph "${contextGraphId}" failed: transaction ${tx.hash} reverted.`);
    }
    // The list after this change, from the list read before it: a read now
    // could reach an endpoint that has not seen the transaction's block yet.
    // The chain may order the same keys differently after a removal.
    const after = change === 'add'
      ? [...current, ...changed]
      : current.filter((listed) => !changed.some((key) => sameAddress(key, listed)));
    return { ...view, publishers: after, changed, txHash: tx.hash };
  }

  /** The chain capability and the graph's on-chain id, or the error that says which one is missing. */
  async publisherListTarget(
    this: DKGAgent,
    contextGraphId: string,
  ): Promise<{ chain: ContextGraphPublisherListAdmin; onChainId: bigint }> {
    const chain = this.chain;
    if (!hasContextGraphPublisherListAdmin(chain)) throw publisherListsUnsupported();
    const onChainId = await this.getContextGraphOnChainId(contextGraphId);
    if (!onChainId) {
      throw Object.assign(
        new Error(`Context graph "${contextGraphId}" is not registered on-chain, so it has no publisher list.`),
        { code: 'CG_NOT_REGISTERED' },
      );
    }
    return { chain, onChainId: BigInt(onChainId) };
  }
}

async function readList(chain: ContextGraphPublisherListAdmin, onChainId: bigint): Promise<string[]> {
  const publishers = await chain.getContextGraphPublishers(onChainId);
  if (publishers === undefined) throw publisherListsUnsupported();
  return publishers;
}
