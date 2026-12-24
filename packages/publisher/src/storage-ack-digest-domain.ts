// SPDX-License-Identifier: Apache-2.0

import { resolveWithinAbort } from '@origintrail-official/dkg-core';

/** The chain and the contract a StorageACK handler signs into the prefix of every ACK digest. */
export interface StorageAckDigestDomain {
  /**
   * Numeric EVM chain id (e.g. 31337n for hardhat). Part of the H5 prefix
   * on the V10 ACK digest — without this the signature will not match the
   * publisher's or the on-chain contract's expectation. Fixed for the
   * handler's lifetime: a chain does not change its id.
   */
  chainId: bigint;
  /**
   * Deployed address of `KnowledgeAssetsLifecycle` on the handler's chain.
   * Part of the H5 prefix on the V10 ACK digest: the contract checks the
   * digest against its own address. Without `resolveKav10Address` it is the
   * address every ACK is signed for.
   */
  kav10Address: string;
  /**
   * The address the contract has now. The Hub can replace the contract while
   * the node runs, and an ACK signed for the replaced one never counts, so the
   * handler asks for every request: normal running should answer from memory.
   * It throws when the only address it knows was replaced, or it knows none.
   * The request is then declined as retryable. A failed read alone, with the
   * known address still in force, is not a reason to throw.
   */
  resolveKav10Address?: () => string | Promise<string>;
}

/** There is no contract address to sign for right now. The message is safe to send to the publisher. */
export class LifecycleAddressUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LifecycleAddressUnavailableError';
  }
}

/**
 * The contract address a request that starts now signs for. The wait ends with
 * the request: it can be on the chain, and the check before a graph-scoped
 * signature runs under the asset's write lock.
 */
export async function currentLifecycleAddress(
  domain: StorageAckDigestDomain,
  signal?: AbortSignal,
): Promise<string> {
  if (!domain.resolveKav10Address) return domain.kav10Address;
  let address: string | null;
  try {
    address = await resolveWithinAbort(async () => domain.resolveKav10Address!(), signal);
  } catch (cause) {
    throw new LifecycleAddressUnavailableError('lifecycle contract address unavailable', { cause });
  }
  // Only an aborted request has none.
  if (address === null) throw signal!.reason;
  return address;
}

/**
 * A request keeps the address its digest was built with. Checks, right before
 * the signature, that the contract was not replaced since: the digest is not
 * rebuilt for the new address, the publisher asks again.
 */
export async function assertLifecycleAddressCurrent(
  domain: StorageAckDigestDomain,
  requestAddress: string,
  signal?: AbortSignal,
): Promise<void> {
  const current = await currentLifecycleAddress(domain, signal);
  if (current.toLowerCase() !== requestAddress.toLowerCase()) {
    throw new LifecycleAddressUnavailableError('lifecycle contract address changed during the request');
  }
}
