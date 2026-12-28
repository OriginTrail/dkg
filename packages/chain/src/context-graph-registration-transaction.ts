// SPDX-License-Identifier: Apache-2.0

/**
 * Can the transaction of a registration still be mined?
 *
 * A registration can be refused because its nonce was used meanwhile, or dropped by every endpoint.
 * That an endpoint doesn't know the transaction proves nothing: another one may still hold it. Its
 * nonce does. Once a finalized block has a higher count for the wallet, that nonce is used for good,
 * and the transaction, sped up or not, is in the chain up to that block or never will be. If it is,
 * the registry of that block has the graph's name.
 *
 * Until then the same signed transaction can be sent again, whatever became of it: the chain takes
 * one transaction per nonce, so that registration is paid at most once. A newly prepared one would
 * get its nonce from an endpoint, which counts a transaction that it still holds.
 */

import type { ChainReadOptions, CreateOnChainContextGraphParams, ReplacementBroadcastSignal } from './chain-adapter.js';
import { markTransactionNotSubmitted } from './transaction-submission.js';

/** A signed registration, before it is sent. */
export interface SentContextGraphRegistration {
  readonly txHash: string;
  /** The wallet that signed it, and the nonce it used. */
  readonly from: string;
  readonly nonce: number;
  /** The transaction itself, to send it again. */
  readonly signedTx: string;
}

/** Awaited between the signature and the send. If it fails, nothing is sent. */
export type BeforeRegistrationBroadcast = (signed: SentContextGraphRegistration) => Promise<void>;

/** What a signed registration puts on chain. */
export type SentContextGraphRegistrationCall = Readonly<Required<Pick<CreateOnChainContextGraphParams,
  'nameHash' | 'accessPolicy' | 'publishPolicy' | 'publishAuthorityAccountId' | 'participantAgents'>>
  /** Only in a call of `createContextGraphWithPublishers`. */
  & Pick<CreateOnChainContextGraphParams, 'publishers'>>;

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
  /**
   * Send this registration again and wait until it is mined; the graph's id, if the receipt has it.
   * Only ever sends with the nonce of `sent`. A failure says nothing about the first send: the
   * registration can still be mined, whatever the error is. `beforeBroadcast` gets each version
   * with higher fees before it is sent. `requireCurrent` runs right before each send, when it is the
   * wallet's turn, with what the transaction says, or `undefined` if that can't be read. If it fails,
   * that version is not sent.
   */
  resendContextGraphRegistration?(
    sent: SentContextGraphRegistration,
    beforeBroadcast: BeforeRegistrationBroadcast,
    requireCurrent: (call: SentContextGraphRegistrationCall | undefined) => Promise<void>,
  ): Promise<bigint | undefined>;
}

/** Run the hook of a signed transaction. Its failure is marked: the transaction was not sent. */
export async function runBeforeBroadcast(
  hook: BeforeRegistrationBroadcast | undefined,
  signed: Omit<SentContextGraphRegistration, 'nonce'> & { readonly nonce?: number },
): Promise<void> {
  const { nonce } = signed;
  if (hook === undefined || nonce === undefined) return;
  try {
    await hook({ ...signed, nonce });
  } catch (error) {
    throw markTransactionNotSubmitted(error);
  }
}

/** The same hook for the versions with higher fees that a stuck registration is replaced with. */
export function beforeReplacement(hook: BeforeRegistrationBroadcast | undefined, from: string) {
  return hook && (({ txHash, nonce }: ReplacementBroadcastSignal, signedTx: string) => runBeforeBroadcast(hook, { txHash, from, nonce, signedTx }));
}
