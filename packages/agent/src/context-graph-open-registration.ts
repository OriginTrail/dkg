// SPDX-License-Identifier: Apache-2.0
/**
 * A registration whose outcome this node does not know: its transaction was sent, or may have been,
 * and the answer was lost, late or a refusal that leaves it open.
 *
 * Registering with another nonce while the first transaction can still be mined costs the owner
 * twice. So the graph stays pending until the chain shows either the registration or, at a finalized
 * block, that the wallet has used the nonce and the graph's name is still not registered. Until then
 * the same transaction is sent again, which can't cost twice: the chain takes one per nonce.
 */
import { hostOnlyRpcText, type BeforeRegistrationBroadcast, type ChainAdapter, type ContextGraphStorageEntry } from '@origintrail-official/dkg-chain';
import { runBoundedOperation } from './bounded-operation.js';
import { findOwnContextGraphRegistration, type ContextGraphNameClaim, type NameLookupChain } from './context-graph-registered-name.js';
import type { SentRegistrationRecord } from './local-context-graph-registration-status.js';

type OpenRegistrationChain = NameLookupChain
  & Pick<ChainAdapter, 'chainId' | 'readFinalizedRegistryPastNonce' | 'resendContextGraphRegistration'>;

export interface OpenContextGraphRegistration {
  /** The registration on chain, when it is this owner's. */
  readonly own: ContextGraphStorageEntry | null;
  /** The transaction is not on chain and can't be mined any more. */
  readonly neverMined: boolean;
  /** Why sending it again did not get it mined. */
  readonly notMined?: unknown;
}

/** Look the name up, in a registry that is as new as the block at which the nonce was used. */
export async function lookUpOpenContextGraphRegistration(
  chain: OpenRegistrationChain,
  claim: ContextGraphNameClaim,
  sent: SentRegistrationRecord | undefined,
): Promise<OpenContextGraphRegistration> {
  const registry = sent === undefined ? null : await readRegistryPast(chain, sent, claim.timeoutMs);
  if (registry === null) return { own: await findOwnContextGraphRegistration(chain, claim), neverMined: false };
  const own = await findOwnContextGraphRegistration(chain, { ...claim, newestContextGraphId: registry.newestContextGraphId });
  return { own, neverMined: own === null };
}

/**
 * Send the registration that `open` did not find again, and look it up once it is mined. Whatever
 * the send answers, the graph stays pending unless the registration is found: a refusal of this send
 * says nothing about the first one.
 */
export async function sendOpenContextGraphRegistrationAgain(
  chain: OpenRegistrationChain,
  claim: ContextGraphNameClaim,
  sent: SentRegistrationRecord | undefined,
  open: OpenContextGraphRegistration,
  beforeBroadcast: BeforeRegistrationBroadcast,
  whileRegistering: <T>(step: () => Promise<T>) => Promise<T>,
): Promise<OpenContextGraphRegistration> {
  if (open.own !== null || open.neverMined || sent === undefined || sent.chainId !== chain.chainId
    || typeof chain.resendContextGraphRegistration !== 'function') return open;
  const mined = await whileRegistering(() => chain.resendContextGraphRegistration!(sent, beforeBroadcast)
    .then((newestContextGraphId) => ({ newestContextGraphId }), (notMined: unknown) => ({ notMined })));
  if ('notMined' in mined) return { ...open, ...mined };
  return { own: await findOwnContextGraphRegistration(chain, { ...claim, ...mined }), neverMined: false };
}

/** `null` when it isn't known: the transaction may still be mined then. */
async function readRegistryPast(
  chain: OpenRegistrationChain,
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
  open: OpenContextGraphRegistration | undefined,
): Error {
  const pending = `Context graph "${contextGraphId}" has a pending registration outcome`;
  if (open === undefined || open.own !== null) {
    return new Error(`${pending}, and the check of it did not finish now. Try again in a moment.`);
  }
  if (sent === undefined) {
    return new Error(
      `${pending}: a registration was sent before, or may have been, and it is not on chain. This node has no record of ` +
      'its transaction and can\'t tell whether it may still be mined, so it sends no second one. Registering again checks ' +
      'the chain. If the transactions of the node\'s wallet show that it was never mined, create the graph under another id.',
    );
  }
  const { notMined } = open;
  const reason = notMined === undefined ? '' : ` Sending it again did not get it mined now: ${hostOnlyRpcText(notMined instanceof Error ? notMined.message : String(notMined)).replace(/\.$/u, '')}.`;
  return new Error(
    `${pending}: transaction ${sent.txHash} of wallet ${sent.from} with nonce ${sent.nonce} on ${sent.chainId} is not known ` +
    `to be mined, and it may still be.${reason} Registering again checks the chain and sends the same transaction again, which ` +
    'can\'t cost twice. If another transaction has used that nonce, the node sends a new registration once its block is ' +
    'final, which can take 20 minutes or more.',
    { cause: notMined },
  );
}
