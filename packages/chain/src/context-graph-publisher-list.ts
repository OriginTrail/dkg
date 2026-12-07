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
import type { CreateOnChainContextGraphParams } from './chain-adapter.js';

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
