// SPDX-License-Identifier: Apache-2.0
/**
 * A registration whose outcome this node does not know: its transaction was sent, or may have been,
 * and the answer was lost, late or a refusal that leaves it open.
 *
 * Sending another one while the first can still be mined costs the owner twice. So the graph stays
 * pending until the chain shows either the registration or, at a finalized block, that the wallet
 * has used the transaction's nonce and the graph's name is still not registered.
 */
import type { ChainAdapter, ContextGraphStorageEntry } from '@origintrail-official/dkg-chain';
import { runBoundedOperation } from './bounded-operation.js';
import { findOwnContextGraphRegistration, type ContextGraphNameClaim, type NameLookupChain } from './context-graph-registered-name.js';
import type { SentRegistrationRecord } from './local-context-graph-registration-status.js';

export interface OpenContextGraphRegistration {
  /** The registration on chain, when it is this owner's. */
  readonly own: ContextGraphStorageEntry | null;
  /** The transaction is not on chain and can't be mined any more. */
  readonly neverMined: boolean;
}

/** Look the name up, in a registry that is as new as the block at which the nonce was used. */
export async function lookUpOpenContextGraphRegistration(
  chain: NameLookupChain & Pick<ChainAdapter, 'chainId' | 'readFinalizedRegistryPastNonce'>,
  claim: ContextGraphNameClaim,
  sent: SentRegistrationRecord | undefined,
): Promise<OpenContextGraphRegistration> {
  const registry = sent === undefined ? null : await readRegistryPast(chain, sent, claim.timeoutMs);
  if (registry === null) return { own: await findOwnContextGraphRegistration(chain, claim), neverMined: false };
  const own = await findOwnContextGraphRegistration(chain, { ...claim, newestContextGraphId: registry.newestContextGraphId });
  return { own, neverMined: own === null };
}

/** `null` when it isn't known: the transaction may still be mined then. */
async function readRegistryPast(
  chain: NameLookupChain & Pick<ChainAdapter, 'chainId' | 'readFinalizedRegistryPastNonce'>,
  sent: SentRegistrationRecord,
  timeoutMs: number,
): Promise<{ readonly newestContextGraphId: bigint } | null> {
  // Only the lookup of several names can be held to that registry, and a nonce belongs to one chain.
  if (sent.chainId !== chain.chainId || typeof chain.readFinalizedRegistryPastNonce !== 'function'
    || typeof chain.resolveContextGraphIdsByNameHashes !== 'function') return null;
  try {
    return await runBoundedOperation((signal) => chain.readFinalizedRegistryPastNonce!(sent, { signal }), {
      label: 'the read of the finalized nonce', timeoutMs,
    });
  } catch {
    return null;
  }
}

/** Why the graph is still pending, and the way out that there is. */
export function openContextGraphRegistrationError(
  contextGraphId: string,
  sent: SentRegistrationRecord | undefined,
  checkFailed: boolean,
): Error {
  const pending = `Context graph "${contextGraphId}" has a pending registration outcome`;
  if (checkFailed) {
    return new Error(`${pending}, and the check of it did not finish now. Nothing was sent. Try again in a moment.`);
  }
  if (sent === undefined) {
    return new Error(
      `${pending}: a registration was sent before, or may have been, and it is not on chain. This node has no record of ` +
      'its transaction and can\'t tell whether it may still be mined, so it sends no second one. Registering again checks ' +
      'the chain. If the transactions of the node\'s wallet show that it was never mined, create the graph under another id.',
    );
  }
  return new Error(
    `${pending}: transaction ${sent.txHash} of wallet ${sent.from} with nonce ${sent.nonce} on ${sent.chainId} is not known ` +
    'to be mined, and it may still be, so no second one is sent. Registering again checks the chain. The node sends a new ' +
    'registration once another transaction has used that nonce and its block is final, which can take 20 minutes or more. If the ' +
    'transaction was dropped, the next transaction of this wallet uses its nonce.',
  );
}
