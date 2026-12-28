// SPDX-License-Identifier: Apache-2.0
/**
 * A registration whose outcome this node does not know: its transaction was sent, or may have been,
 * and the answer was lost, late or a refusal that leaves it open.
 *
 * Registering with another nonce while the first transaction can still be mined costs the owner
 * twice. So the graph stays pending until the chain shows either the registration or, at a finalized
 * block, that the wallet has used the nonce and the graph's name is still not registered. Until then
 * the same transaction is sent again, which can't cost twice: the chain takes one per nonce. It
 * registers the graph as it was at the first try, so it is only sent while that is still wanted.
 */
import { shortRpcText, type BeforeRegistrationBroadcast, type ChainAdapter, type ContextGraphStorageEntry, type SentContextGraphRegistrationCall } from '@origintrail-official/dkg-chain';
import { runBoundedOperation } from './bounded-operation.js';
import { EVM_PUBLISH_CURATED, EVM_PUBLISH_OPEN, LOCAL_ACCESS_CURATED } from './dkg-agent-constants.js';
import { agentsMissingFrom, ContextGraphNameTakenError, findOwnContextGraphRegistration, listAgents, type ContextGraphNameClaim, type NameLookupChain } from './context-graph-registered-name.js';
import { ContextGraphRegistrationPendingError, type SentRegistrationRecord } from './local-context-graph-registration-status.js';

type OpenRegistrationChain = NameLookupChain
  & Pick<ChainAdapter, 'chainId' | 'readFinalizedRegistryPastNonce' | 'resendContextGraphRegistration'>;

export interface OpenContextGraphRegistration {
  /** The registration on chain, when it is this owner's. */
  readonly own: ContextGraphStorageEntry | null;
  /** The transaction is not on chain and can't be mined any more. */
  readonly neverMined: boolean;
  /** Why sending it again did not get it mined. */
  readonly notMined?: unknown;
  /** What it says differently from now, when it is not sent again for that. */
  readonly outdated?: string;
}

/** What a call to register names itself. */
type NamedRegistrationOptions = Partial<Pick<SentContextGraphRegistrationCall, 'accessPolicy' | 'publishPolicy' | 'publishAuthorityAccountId' | 'publishers'>> & {
  strictEoaCuratorMatch?: boolean;
  /** The one key that a registration with `strictEoaCuratorMatch` lists when it names none (registrationPublishers). */
  strictPublisher?: string;
};

/** The answer to a call with `strictEoaCuratorMatch` when another wallet than the curator's would own the graph on chain. */
export class StrictEoaCuratorMatchError extends Error {}

/** Without a publishing account, the wallet that sends the registration owns the graph on chain. A first send and a repeat ask here. */
export function requireStrictEoaCuratorMatch(contextGraphId: string, curator: string, publishAuthority: string | undefined): void {
  if (publishAuthority === undefined || curator.toLowerCase() === publishAuthority.toLowerCase()) return;
  throw new StrictEoaCuratorMatchError(
    `Context graph "${contextGraphId}" cannot be registered as curated by local curator ${curator} because ` +
    `the configured chain signer is ${publishAuthority} and strictEoaCuratorMatch was requested. ` +
    'Either retry with strictEoaCuratorMatch=false to auto-promote the chain signer as on-chain owner, ' +
    `or register from an agent whose address matches ${publishAuthority}.`,
  );
}

/** The number of a graph that was found on chain and isn't used yet, and whether no transaction of this node is open any more. */
export type UnusedRegistrations = Map<string, Pick<ContextGraphNameTakenError, 'nothingOpen'> & { readonly number: string }>;

/** The lookup when no earlier transaction of this node can be mined any more. */
async function findOwnWithNothingOpen(chain: NameLookupChain, claim: ContextGraphNameClaim): Promise<ContextGraphStorageEntry | null> {
  try {
    return await findOwnContextGraphRegistration(chain, claim);
  } catch (error) {
    if (error instanceof ContextGraphNameTakenError) error.nothingOpen = true;
    throw error;
  }
}

/** The answer when the name of a pending graph is on chain and not used. What is known of it is kept for the next calls. */
export function unusedWhilePending(error: ContextGraphNameTakenError, unused: UnusedRegistrations): ContextGraphNameTakenError {
  const { contextGraphId, different } = error;
  const before = unused.get(contextGraphId);
  if (different === undefined) {
    unused.delete(contextGraphId);
  } else {
    if (before?.number === different.number && before.nothingOpen) error.nothingOpen = true;
    unused.set(contextGraphId, { number: different.number, nothingOpen: error.nothingOpen });
  }
  return error.whilePending();
}

/** Look the name up, in a registry that is as new as the block at which the nonce was used. */
export async function lookUpOpenContextGraphRegistration(
  chain: OpenRegistrationChain,
  claim: ContextGraphNameClaim,
  sent: SentRegistrationRecord | undefined,
): Promise<OpenContextGraphRegistration> {
  const registry = sent === undefined ? null : await readRegistryPast(chain, sent, claim.timeoutMs);
  if (registry === null) return { own: await findOwnContextGraphRegistration(chain, claim), neverMined: false };
  const own = await findOwnWithNothingOpen(chain, { ...claim, newestContextGraphId: registry.newestContextGraphId });
  return { own, neverMined: own === null };
}

/**
 * Send the registration that `open` did not find again, and look it up once it is mined. Whatever
 * the send answers, the graph stays pending unless the registration is found: a refusal of this send
 * says nothing about the first one. The policy, name and members to compare with are read right
 * before each send, because metadata can arrive while the chain is asked or the wallet is busy.
 * `requireOwner` runs then, too, for a curated graph without a publishing account; what it refuses is thrown.
 */
export async function sendOpenContextGraphRegistrationAgain(
  chain: OpenRegistrationChain,
  claimNow: () => Promise<ContextGraphNameClaim>,
  sent: SentRegistrationRecord | undefined,
  open: OpenContextGraphRegistration,
  named: NamedRegistrationOptions,
  requireOwner: () => Promise<void>,
  beforeBroadcast: BeforeRegistrationBroadcast,
  whileRegistering: <T>(step: () => Promise<T>) => Promise<T>,
): Promise<OpenContextGraphRegistration> {
  if (open.own !== null || open.neverMined || sent === undefined || sent.chainId !== chain.chainId
    || typeof chain.resendContextGraphRegistration !== 'function') return open;
  let outdated = '';
  let refused: StrictEoaCuratorMatchError | undefined;
  const requireCurrent = async (call: SentContextGraphRegistrationCall | undefined): Promise<void> => {
    outdated = await outdatedIn(call, await claimNow(), named);
    if (outdated !== '') throw new Error('the graph has changed since');
    if (call?.publishPolicy !== EVM_PUBLISH_CURATED || call.publishAuthorityAccountId !== 0n) return;
    await requireOwner().catch((error: unknown) => {
      if (error instanceof StrictEoaCuratorMatchError) refused = error;
      throw error;
    });
  };
  const mined = await whileRegistering(() => chain.resendContextGraphRegistration!(sent, beforeBroadcast, requireCurrent)
    .then((newestContextGraphId) => ({ newestContextGraphId }), (notMined: unknown) => ({ notMined })));
  if ('notMined' in mined && refused !== undefined) throw refused;
  // Mined counts first: the comparison can also have stopped a version with higher fees, after the send of a lower one.
  if ('notMined' in mined) return outdated === '' ? { ...open, ...mined } : { ...open, outdated };
  return { own: await findOwnWithNothingOpen(chain, { ...await claimNow(), ...mined }), neverMined: false };
}

/**
 * What the transaction says differently from the graph on this node and from the call, one sentence
 * each, or an empty text. Its participants get the content of a private graph, and a public one
 * stays public, so nothing but what is wanted now may come on chain. Members can't be changed on this
 * node meanwhile, but the call can name other policies, and metadata of another node can arrive.
 */
async function outdatedIn(call: SentContextGraphRegistrationCall | undefined, claim: ContextGraphNameClaim, named: NamedRegistrationOptions): Promise<string> {
  if (call === undefined) return ' What it registers can\'t be read.';
  const access = (policy: number) => (policy === LOCAL_ACCESS_CURATED ? 'private' : 'public');
  let differs = call.nameHash.toLowerCase() === claim.nameHash ? '' : ' It registers another name.';
  if (call.accessPolicy !== claim.accessPolicy) {
    differs += ` It registers a ${access(call.accessPolicy)} graph, and the graph on this node is ${access(claim.accessPolicy)} now.`;
  } else if (claim.accessPolicy === LOCAL_ACCESS_CURATED) {
    const members = await claim.localMembers();
    differs += listAgents('Only in that transaction', agentsMissingFrom(members, call.participantAgents))
      + listAgents('Only on this node', agentsMissingFrom(call.participantAgents, members));
  }
  for (const option of ['accessPolicy', 'publishPolicy'] as const) {
    const wanted = named[option];
    if (wanted != null && String(wanted) !== String(call[option])) differs += ` It has ${option} ${call[option]}, and this call asks for ${wanted}.`;
  }
  // As in a first registration, a publish policy that is left out goes with the access policy, and an account that is left out is none.
  const usual = claim.accessPolicy === LOCAL_ACCESS_CURATED ? EVM_PUBLISH_CURATED : EVM_PUBLISH_OPEN;
  if (named.publishPolicy == null && call.publishPolicy !== usual) {
    differs += ` It has publishPolicy ${call.publishPolicy}, and this call names none, which means ${usual}.`;
  }
  const [has, wants] = [call.publishAuthorityAccountId, named.publishAuthorityAccountId ?? 0n];
  if (String(has) !== String(wants)) {
    differs += ` It has ${has === 0n ? 'no pcaAccountId' : `pcaAccountId ${has}`} (--pca-account-id on the command line), and this call ` +
      `${named.publishAuthorityAccountId == null ? 'names none' : `asks for ${wants}`}.`;
  }
  // A publisher list that the call names has to be the one the transaction registers. A call that names none takes it,
  // unless it asks for strictEoaCuratorMatch: then a transaction with a list may list only the registering agent.
  const strict = !named.strictEoaCuratorMatch || call.publishers === undefined ? undefined
    : named.strictPublisher === undefined ? [] : [named.strictPublisher];
  const wanted = named.publishers ?? strict;
  if (wanted != null && call.publishers === undefined) {
    if (wanted.length > 0) differs += ' It registers no publisher list, and this call names one.';
  } else if (wanted != null && call.publishers !== undefined) {
    differs += listAgents('Publishers only in that transaction', agentsMissingFrom(wanted, call.publishers))
      + listAgents('Publishers only in this call', agentsMissingFrom(call.publishers, wanted));
  }
  return differs;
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
): ContextGraphRegistrationPendingError {
  const pending = `Context graph "${contextGraphId}" has a pending registration outcome`;
  if (open === undefined || open.own !== null) {
    return new ContextGraphRegistrationPendingError(`${pending}, and the check of it did not finish now. Try again in a moment.`, true);
  }
  if (sent === undefined) {
    return new ContextGraphRegistrationPendingError(
      `${pending}: a registration was sent before, or may have been, and it is not on chain. This node has no record of ` +
      'its transaction and can\'t tell whether it may still be mined, so it sends no second one. Registering again checks ' +
      'the chain. If the transactions of the node\'s wallet show that it was never mined, create the graph under another id.', false,
    );
  }
  const { notMined, outdated } = open;
  const transaction = `transaction ${sent.txHash} of wallet ${sent.from} with nonce ${sent.nonce} on ${sent.chainId}`;
  if (outdated !== undefined) {
    return new ContextGraphRegistrationPendingError(
      `${pending}: ${transaction} is not known to be mined. It registers the graph as it was then, so it is not sent again, ` +
      `but it may still be mined.${outdated} To settle this now, make any other transaction with wallet ${sent.from}, for example ` +
      `send 0 to itself (with nonce ${sent.nonce}, if you can choose it), wait until its block is final, which takes from a few ` +
      'minutes to half an hour, and register again. The graph is then registered with the members and policies it has at that ' +
      'time. If only the policies in this call are different, you can also register again with those of that transaction.', false,
    );
  }
  const reason = notMined === undefined ? '' : ` Sending it again did not get it mined now: ${shortRpcText(notMined instanceof Error ? notMined.message : String(notMined)).replace(/\.$/u, '')}.`;
  return new ContextGraphRegistrationPendingError(
    `${pending}: ${transaction} is not known to be mined, and it may still be.${reason} Registering again checks the chain and sends the same transaction again, which ` +
    'can\'t cost twice. If another transaction has used that nonce, the node sends a new registration once its block is ' +
    'final, which takes from a few minutes to half an hour.', true,
  );
}
