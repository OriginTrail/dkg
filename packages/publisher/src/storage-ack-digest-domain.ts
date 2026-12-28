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
  constructor(options: ErrorOptions) {
    super('lifecycle contract address unavailable', options);
    this.name = 'LifecycleAddressUnavailableError';
  }
}

/**
 * The contract address a request signs for. It is asked for once, when the
 * digest is built, and the wait ends with the request: it can be on the chain.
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
    throw new LifecycleAddressUnavailableError({ cause });
  }
  // Only an aborted request has none.
  if (address === null) throw signal!.reason;
  return address;
}
