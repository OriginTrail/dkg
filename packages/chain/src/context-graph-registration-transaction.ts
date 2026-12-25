// SPDX-License-Identifier: Apache-2.0

/**
 * Can the transaction of a registration still be mined?
 *
 * A registration can be refused because its nonce was used meanwhile, or dropped by every endpoint.
 * That an endpoint doesn't know the transaction proves nothing: another one may still hold it. Its
 * nonce does. Once a finalized block has a higher count for the wallet, that nonce is used for good,
 * and the transaction, sped up or not, is in the chain up to that block or never will be. If it is,
 * the registry of that block has the graph's name.
 */

import type { ChainReadOptions } from './chain-adapter.js';
import { markTransactionNotSubmitted } from './transaction-submission.js';

/** A signed registration, before it is sent. */
export interface SentContextGraphRegistration {
  readonly txHash: string;
  /** The wallet that signed it, and the nonce it used. */
  readonly from: string;
  readonly nonce: number;
}

/** Awaited between the signature and the send. If it fails, nothing is sent. */
export type BeforeRegistrationBroadcast = (signed: SentContextGraphRegistration) => Promise<void>;

export interface ContextGraphNameLookupOptions extends ChainReadOptions {
  /** The lookup has no answer while the endpoints know fewer Context Graphs than this. */
  newestContextGraphId?: bigint;
}

export interface ContextGraphRegistrationTransactionReader {
  /**
   * The newest Context Graph at a finalized block at which the wallet has used `nonce`, or `null`
   * while more than half of the configured endpoints don't show such a block. A name that is not
   * among the graphs up to that one was not registered with `nonce` and can't be any more.
   */
  readFinalizedRegistryPastNonce?(
    sent: Pick<SentContextGraphRegistration, 'from' | 'nonce'>,
    options?: ChainReadOptions,
  ): Promise<{ readonly newestContextGraphId: bigint } | null>;
}

/** Run the hook of a signed transaction. Its failure is marked: the transaction was not sent. */
export async function runBeforeBroadcast(
  hook: BeforeRegistrationBroadcast | undefined,
  signed: { readonly txHash: string; readonly from: string; readonly nonce?: number },
): Promise<void> {
  const { txHash, from, nonce } = signed;
  if (hook === undefined || nonce === undefined) return;
  try {
    await hook({ txHash, from, nonce });
  } catch (error) {
    throw markTransactionNotSubmitted(error);
  }
}
