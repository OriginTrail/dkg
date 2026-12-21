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

export interface ContextGraphPublisherListChangeResult {
  contextGraphId: string;
  onChainId: string;
  /** Keys confirmed in this transaction's publisher events. */
  changed: string[];
  txHash: string;
  /** End of the receipt block. Null when no endpoint can serve that block. */
  publishers: string[] | null;
}

function publisherListsUnsupported(): Error {
  return Object.assign(
    new Error("This network's ContextGraphs is older than 10.1.0 and keeps no publisher lists to read or change."),
    { code: PUBLISHER_LISTS_UNSUPPORTED },
  );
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
   * must own the graph. The contract skips keys already in the requested
   * state. Removing every key stops publishing into a curated graph.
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
    // A lagging endpoint can still show 64 keys after a successful removal.
    // The contract applies the cap and skips duplicate changes atomically.
    const tx = await chain.changeContextGraphPublishers(onChainId, change, requested);
    if (!tx.success) {
      throw new Error(`Changing the publisher list of context graph "${contextGraphId}" failed: transaction ${tx.hash} reverted.`);
    }
    // A concurrent transaction can change other entries. Never reconstruct
    // the list from an earlier read, or turn an unavailable receipt block
    // into a failed write that the caller might submit a second time.
    const confirmed = await chain.getContextGraphPublishers(onChainId, tx.blockNumber).catch(() => null);
    return {
      contextGraphId,
      onChainId: onChainId.toString(),
      publishers: confirmed ?? null,
      changed: tx.changed,
      txHash: tx.hash,
    };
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
