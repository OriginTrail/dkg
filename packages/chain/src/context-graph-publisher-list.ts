// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 publisher lists, chain side (ContextGraphs 10.1.0).
 *
 * A curated context graph binds a Knowledge Asset only when the KA's author is
 * on the graph's publisher list (see context-graph-author-gate.ts). A node
 * names that list when it creates the graph, through
 * `ContextGraphs.createContextGraphWithPublishers`. Facades before 10.1.0 keep
 * no list, and a node creates graphs there with the old call, as before.
 */
import { ethers } from 'ethers';
import type { CreateOnChainContextGraphParams, TxResult } from './chain-adapter.js';

/** `ContextGraphPublisherStorage.MAX_PUBLISHERS`: the most publishers one graph lists. */
export const MAX_CONTEXT_GRAPH_PUBLISHERS = 64;

/**
 * An adapter that can tell whether the deployed ContextGraphs keeps publisher
 * lists. Optional chain capability, like the author gate: an adapter without
 * it creates graphs the old way.
 */
export interface ContextGraphPublisherList {
  /**
   * True from ContextGraphs 10.1.0 on, false before it. Rejects when the chain
   * cannot be read, so a caller never mistakes an RPC outage for an old facade.
   */
  supportsContextGraphPublisherList(): Promise<boolean>;
}

/** Whether `chain` can tell if its ContextGraphs keeps publisher lists. */
export function hasContextGraphPublisherList(chain: unknown): chain is ContextGraphPublisherList {
  return typeof (chain as Partial<ContextGraphPublisherList> | null | undefined)?.supportsContextGraphPublisherList === 'function';
}

/** Which way a change to a graph's publisher list goes. */
export type ContextGraphPublisherListChange = 'add' | 'remove';

/**
 * An adapter that reads a graph's publisher list and changes it with the
 * wallet that owns the graph (`ContextGraphs.addPublishers` and
 * `removePublishers` are owner-only). Optional chain capability.
 */
export interface ContextGraphPublisherListAdmin {
  /**
   * The graph's publisher list as the author check uses it, including the list
   * a graph from before 10.1.0 has until it is written. `undefined` on a
   * facade before 10.1.0. Supply a receipt block to read the list at the
   * end of that block. Rejects when the chain cannot be read.
   */
  getContextGraphPublishers(contextGraphId: bigint, blockNumber?: number): Promise<string[] | undefined>;
  /**
   * Add `publishers` to the list, or remove them from it, in one transaction
   * sent by the node wallet that owns the graph. The chain skips keys already
   * in (add) or already out of (remove) the list. `changed` contains the
   * requested keys whose events appear in the receipt. Throws, before sending,
   * {@link InvalidContextGraphPublishersError} for an empty or invalid list and
   * {@link ContextGraphOwnerNotHeldError} when no node wallet owns the graph.
   */
  changeContextGraphPublishers(
    contextGraphId: bigint,
    change: ContextGraphPublisherListChange,
    publishers: readonly string[],
  ): Promise<TxResult & { changed: string[] }>;
}

/** Whether `chain` can read and change publisher lists. */
export function hasContextGraphPublisherListAdmin(chain: unknown): chain is ContextGraphPublisherListAdmin {
  const candidate = chain as Partial<ContextGraphPublisherListAdmin> | null | undefined;
  return typeof candidate?.getContextGraphPublishers === 'function'
    && typeof candidate.changeContextGraphPublishers === 'function';
}

/**
 * The graph is owned by a wallet this node does not hold, so the node cannot
 * change its publisher list: only the owner can. Raised before anything is
 * sent. The owner can still change the list from its own wallet.
 */
export class ContextGraphOwnerNotHeldError extends Error {
  readonly code = 'CONTEXT_GRAPH_OWNER_NOT_HELD' as const;

  constructor(readonly contextGraphId: bigint, readonly owner: string) {
    super(
      `Context graph ${contextGraphId} is owned by ${owner}, a wallet this node does not hold. ` +
        "Only the graph's owner can change its publisher list.",
    );
    this.name = 'ContextGraphOwnerNotHeldError';
  }
}

/** A publisher list the chain would refuse, or that this network cannot store. Deterministic: retrying it does not help. */
export class InvalidContextGraphPublishersError extends Error {
  readonly code = 'INVALID_CONTEXT_GRAPH_PUBLISHERS' as const;

  constructor(message: string) {
    super(message);
    this.name = 'InvalidContextGraphPublishersError';
  }
}

/**
 * Check a publisher list as the node sends it to `createContextGraphWithPublishers`:
 * an array of EVM addresses, none of them zero, no address twice (in any case),
 * at most {@link MAX_CONTEXT_GRAPH_PUBLISHERS}. Returns the checksummed list in
 * the order given; throws {@link InvalidContextGraphPublishersError} otherwise.
 */
export function normalizeContextGraphPublishers(publishers: unknown): string[] {
  if (!Array.isArray(publishers)) {
    throw new InvalidContextGraphPublishersError('publishers must be an array of EVM addresses.');
  }
  if (publishers.length > MAX_CONTEXT_GRAPH_PUBLISHERS) {
    throw new InvalidContextGraphPublishersError(
      `publishers cannot list more than ${MAX_CONTEXT_GRAPH_PUBLISHERS} addresses (got ${publishers.length}).`,
    );
  }
  const seen = new Set<string>();
  return publishers.map((entry) => {
    if (typeof entry !== 'string' || !ethers.isAddress(entry)) {
      throw new InvalidContextGraphPublishersError(`Invalid EVM address in publishers: "${String(entry)}".`);
    }
    const address = ethers.getAddress(entry);
    if (address === ethers.ZeroAddress) {
      throw new InvalidContextGraphPublishersError('Invalid EVM address in publishers: the zero address cannot publish.');
    }
    if (seen.has(address)) {
      throw new InvalidContextGraphPublishersError(`Duplicate EVM address in publishers: "${address}".`);
    }
    seen.add(address);
    return address;
  });
}

/** The node asked for a publisher list on a network whose ContextGraphs predates 10.1.0. */
export function publisherListUnsupportedError(): InvalidContextGraphPublishersError {
  return new InvalidContextGraphPublishersError(
    "This network's ContextGraphs is older than 10.1.0 and keeps no publisher lists. Register without " +
      'publishers: its curated graphs then authorize publishers as before.',
  );
}

/**
 * The create call for `params`. With `publishers` it is
 * `createContextGraphWithPublishers` (ContextGraphs >= 10.1.0): the PCA id
 * only sponsors the graph, and the curator is always the sender, so
 * `publishAuthority` cannot be given. Without, it is the old seven-argument
 * `createContextGraph`, which 10.1.0 still accepts.
 */
export function contextGraphCreateCall(params: CreateOnChainContextGraphParams): { method: string; args: unknown[] } {
  // OT-RFC-38 / LU-6 Phase B: bytes32(0) opts out of the wire-id commitment;
  // the agent passes keccak256(bytes(cleartextId)) for host-mode auto-subscribe.
  const nameHash = params.nameHash ?? ethers.ZeroHash;
  if (params.publishers === undefined) {
    return {
      method: 'createContextGraph',
      args: [
        params.participantAgents ?? [],
        params.metadataBatchId ?? 0n,
        params.accessPolicy,
        params.publishPolicy,
        params.publishAuthority ?? ethers.ZeroAddress,
        params.publishAuthorityAccountId ?? 0n,
        nameHash,
      ],
    };
  }
  if (params.publishAuthority !== undefined) {
    throw new InvalidContextGraphPublishersError(
      'publishAuthority cannot be combined with publishers: a graph created with a publisher list has its sender as curator.',
    );
  }
  return {
    method: 'createContextGraphWithPublishers',
    args: [{
      participantAgents: params.participantAgents ?? [],
      publishers: normalizeContextGraphPublishers(params.publishers),
      metadataBatchId: params.metadataBatchId ?? 0n,
      accessPolicy: params.accessPolicy,
      publishPolicy: params.publishPolicy,
      sponsorAccountId: params.publishAuthorityAccountId ?? 0n,
      nameHash,
    }],
  };
}
