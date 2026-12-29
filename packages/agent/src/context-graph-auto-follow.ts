// SPDX-License-Identifier: Apache-2.0
import {
  BoundedLruCache, contextGraphDataGraphUri, createOperationContext, isWalletNamespaceId,
  type ContextGraphIdV1, type Logger, type NetworkIdV1,
} from '@origintrail-official/dkg-core';
import type { ChainAdapter, ContextGraphLiveAuthority } from '@origintrail-official/dkg-chain';
import { runBoundedOperation } from './bounded-operation.js';
import { isKnownContextGraphUri } from './context-graph-classification.js';
import { isCanonicalAuthoritativeContextGraphId } from './context-graph-binding-state.js';
import { keepsContextGraphId, liesUnderKnownContextGraph, resolveOuterContextGraph, usesStoredName } from './context-graph-names.js';
import type { DKGAgent } from './dkg-agent.js';
import type { ContextGraphDiscoveryMetadata, ContextGraphSub, DKGAgentConfig } from './dkg-agent-types.js';
import { chainAuthorityReadBudgetsOf } from './chain-authority-read-budgets.js';
import { localAgentRecord } from './node-held-author.js';
import { resolveRfc64WalletNamespaceOwnerV1 } from './rfc64/unregistered-authority-seed-store-v1.js';
import { loadRfc64UnregisteredReplicaAuthorityV1 } from './rfc64/unregistered-replica-authority-v1.js';

/**
 * Which context graphs a node may take up by itself, to follow or to host. An id inside the id of a
 * graph that is here (`<outer>/<name>`) shares a stored name with that graph's sub-graph `<name>`:
 *
 * - It is not taken up while the outer graph uses the name.
 * - It is taken up at once when it was registered on chain before the outer graph, or the outer graph
 *   is not registered, and when the outer id is only a wallet address, whose names are that wallet's.
 * - An id that is not registered does not go beside a registered graph.
 * - Otherwise it waits until this node holds the outer graph's declaration, which tells its
 *   sub-graphs. A private graph of which this node is no member never sends it one, and stores
 *   nothing here, so beside such a graph the id is taken up at once.
 *
 * Two more rules are only for ids that a node would follow:
 *
 * - An id under a wallet address that is deeper than `<address>/<name>`, or is only the address, is
 *   followed when that wallet registered its name or signed its announcement. Where the chain does not
 *   tell who registered it, the owner of the registration counts for this alone: a registration can be
 *   handed to a wallet that did not ask for it, so it gives no right to a name of another graph.
 * - Inside a graph created here, or a private one whose records are here, only an id is followed that
 *   the wallet in it announced.
 *
 * What is not taken up stays in the catalogue, and is looked at again when it is discovered again.
 * A person may follow any id that names no sub-graph here (`context-graph-names.ts`).
 */
const heldBack = new WeakMap<object, Map<string, ContextGraphSub | undefined>>();

function heldBackOf(agent: object): Map<string, ContextGraphSub | undefined> {
  let held = heldBack.get(agent);
  if (held === undefined) heldBack.set(agent, held = new Map());
  return held;
}

const isDeeperWalletId = (id: string): boolean =>
  resolveRfc64WalletNamespaceOwnerV1(id) !== null && id.split('/').length > 2;

/** Whether a discovered id needs the rules above before it may be followed. Memory only. */
export function needsFollowCheck(agent: object, contextGraphId: string): boolean {
  return isWalletNamespaceId(contextGraphId) || isDeeperWalletId(contextGraphId)
    || liesUnderKnownContextGraph(agent, contextGraphId);
}

/** Whether this row is as it was when the id was held back: nobody has followed or left it since. */
export function isHeldBack(agent: object, contextGraphId: string, row: ContextGraphSub): boolean {
  const held = heldBackOf(agent);
  if (held.get(contextGraphId) === row) return true;
  held.delete(contextGraphId);
  return false;
}

/** What the rule reads of the agent; part of it is not public there. */
interface FollowState {
  readonly config: Pick<DKGAgentConfig, 'rfc64CatalogDeploymentProfile' | 'networkIdentity'>;
  readonly log: Pick<Logger, 'warn'>;
  readonly subscribedContextGraphs: ReadonlyMap<string, Pick<ContextGraphSub, 'onChainId'>>;
  readonly localContextGraphProvenance: { hasLocalCreate(contextGraphId: string): boolean };
  readonly chain: Pick<ChainAdapter, 'getContextGraphLiveAuthority'>;
  readonly localApprovedAgentByCG: ReadonlyMap<string, string>;
  readonly localAgents: Parameters<typeof localAgentRecord>[0];
}
const stateOf = (agent: object): FollowState => agent as FollowState;

const MAX_REMEMBERED_ANSWERS = 4_096;
function rememberedBy<T>(answers: WeakMap<object, BoundedLruCache<string, T>>, agent: object): BoundedLruCache<string, T> {
  let remembered = answers.get(agent);
  if (remembered === undefined) answers.set(agent, remembered = new BoundedLruCache(MAX_REMEMBERED_ANSWERS));
  return remembered;
}

const AUTHORITY_RETRY_MS = 60_000;
interface AuthorityRead { readonly answer: Promise<ContextGraphLiveAuthority | undefined>; retryAt?: number }
const registrationAuthorities = new WeakMap<object, BoundedLruCache<string, AuthorityRead>>();

/** What the chain says about a registration. Asked once; without an answer, again after a pause. */
async function registrationAuthority(agent: DKGAgent, onChainId: string): Promise<ContextGraphLiveAuthority | undefined> {
  const { chain } = stateOf(agent);
  if (typeof chain.getContextGraphLiveAuthority !== 'function') return undefined;
  const reads = rememberedBy(registrationAuthorities, agent);
  const known = reads.get(onChainId);
  if (known !== undefined && (known.retryAt === undefined || Date.now() < known.retryAt)) return known.answer;
  const read: AuthorityRead = {
    answer: runBoundedOperation(async signal => await chain.getContextGraphLiveAuthority!(BigInt(onChainId), { signal }) ?? undefined, {
      timeoutMs: chainAuthorityReadBudgetsOf(agent).requestTimeoutMs, label: `the authority of registration ${onChainId}`,
    }).catch(() => undefined),
  };
  reads.set(onChainId, read);
  void read.answer.then((authority) => { if (authority === undefined) read.retryAt = Date.now() + AUTHORITY_RETRY_MS; });
  return read.answer;
}

/** Whether the chain says that a graph is private and names no agent of this node, so nothing of it is stored here. */
async function isPrivateToOthers(agent: DKGAgent, contextGraphId: string, onChainId: string | undefined): Promise<boolean> {
  const { localApprovedAgentByCG, localAgents } = stateOf(agent);
  if (!isCanonicalAuthoritativeContextGraphId(onChainId) || localApprovedAgentByCG.has(contextGraphId)) return false;
  const authority = await registrationAuthority(agent, onChainId);
  return authority?.active === true && authority.accessPolicy === 1
    && ![authority.owner, ...authority.participantAgents].some(member => member !== undefined && localAgentRecord(localAgents, member) !== undefined);
}

/** Whether the wallet in this id registered the name on chain, as chain discovery found it, or signed the announcement. */
async function isAnnouncedByItsWallet(agent: DKGAgent, contextGraphId: string, wallet: string, creator?: string): Promise<boolean> {
  if (creator?.toLowerCase() === wallet) return true;
  const { config } = stateOf(agent);
  const networkId = config.rfc64CatalogDeploymentProfile?.networkId ?? config.networkIdentity?.chainId;
  if (networkId === undefined) return false;
  return await loadRfc64UnregisteredReplicaAuthorityV1({
    store: agent.store,
    networkId: networkId as NetworkIdV1,
    contextGraphId: contextGraphId as ContextGraphIdV1,
    seeds: agent.rfc64UnregisteredAuthoritySeedAccessV1(),
  }) !== null;
}

const registeredBefore = (onChainId: string | undefined, other: string | undefined): boolean =>
  isCanonicalAuthoritativeContextGraphId(onChainId)
  && (!isCanonicalAuthoritativeContextGraphId(other) || BigInt(onChainId) < BigInt(other));

/** `taken`: the outer graph uses the name. `waits`: its records are not here. `unregistered`: beside a registered graph. */
type NameStanding = 'free' | 'taken' | 'waits' | 'unregistered';

async function standingInside(agent: DKGAgent, outerId: string, contextGraphId: string, onChainId: string | undefined): Promise<NameStanding> {
  if (await usesStoredName(agent, outerId, contextGraphId)) return 'taken';
  const { subscribedContextGraphs, localContextGraphProvenance } = stateOf(agent);
  const outerOnChainId = subscribedContextGraphs.get(outerId)?.onChainId;
  if (isWalletNamespaceId(outerId) || registeredBefore(onChainId, outerOnChainId)) return 'free';
  if (isCanonicalAuthoritativeContextGraphId(outerOnChainId) && !isCanonicalAuthoritativeContextGraphId(onChainId)) return 'unregistered';
  return localContextGraphProvenance.hasLocalCreate(outerId)
    || await isKnownContextGraphUri(agent.store, contextGraphDataGraphUri(outerId))
    || await isPrivateToOthers(agent, outerId, outerOnChainId) ? 'free' : 'waits';
}

export async function mayFollowDiscovered(
  agent: DKGAgent, contextGraphId: string, metadata: Pick<ContextGraphDiscoveryMetadata, 'onChainId' | 'creator'>,
): Promise<boolean> {
  const { subscribedContextGraphs, localContextGraphProvenance } = stateOf(agent);
  const wallet = isWalletNamespaceId(contextGraphId) ? contextGraphId.toLowerCase() : resolveRfc64WalletNamespaceOwnerV1(contextGraphId);
  const needsWallet = isWalletNamespaceId(contextGraphId) || isDeeperWalletId(contextGraphId);
  const onChainId = metadata.onChainId ?? subscribedContextGraphs.get(contextGraphId)?.onChainId;
  const isAnnounced = async () => wallet !== null && await isAnnouncedByItsWallet(agent, contextGraphId, wallet, metadata.creator);
  const isOwned = async () => metadata.creator === undefined && isCanonicalAuthoritativeContextGraphId(onChainId)
    && (await registrationAuthority(agent, onChainId))?.owner?.toLowerCase() === wallet;
  if (needsWallet && !await isAnnounced() && !await isOwned()) return false;
  const outerId = await resolveOuterContextGraph(agent, contextGraphId);
  if (outerId === undefined) return true;
  const standing = await standingInside(agent, outerId, contextGraphId, onChainId);
  if (standing !== 'free') {
    // The wallet that announced this id also names the graph around it, so its records need not be here.
    return needsWallet && standing === 'waits' && await isAnnounced();
  }
  const isMembersOnly = localContextGraphProvenance.hasLocalCreate(outerId)
    || (await isKnownContextGraphUri(agent.store, contextGraphDataGraphUri(outerId)) && await agent.isPrivateContextGraph(outerId));
  return !isMembersOnly || await isAnnounced();
}

/** Follow a discovered context graph now, or once the rule above has allowed it. */
export function followDiscoveredContextGraph(
  agent: DKGAgent, contextGraphId: string, metadata: ContextGraphDiscoveryMetadata, needsCheck: boolean,
  follow: (options: { persist?: boolean }) => void, options: { persist?: boolean },
): void {
  if (!needsCheck) return follow(options);
  const row = () => agent.getSubscribedContextGraphs().get(contextGraphId);
  const held = heldBackOf(agent);
  const seen = row();
  held.set(contextGraphId, seen);
  void mayFollowDiscovered(agent, contextGraphId, metadata).then((allowed) => {
    // Followed, left or found again meanwhile: that decides, not this answer.
    if (!allowed || held.get(contextGraphId) !== seen || row() !== seen || keepsContextGraphId(agent, contextGraphId)) return;
    held.delete(contextGraphId);
    // The caller has returned and saved what it saw then, so this subscription is saved as usual.
    follow({});
  }).catch((error: unknown) => {
    stateOf(agent).log.warn(createOperationContext('system'),
      `Discovered context graph "${contextGraphId}" could not be checked and is not followed yet: ${error instanceof Error ? error.message : String(error)}`);
  });
}

const NAME_RECHECK_MS = 10 * 60_000;
const standings = new WeakMap<object, BoundedLruCache<string, { readonly standing: NameStanding; readonly at: number }>>();

/**
 * Check in the store whether this node may host `contextGraphId`, or take it for a graph known by
 * its on-chain name hash. An id that lies under no graph here needs no check.
 */
export async function checkResolvedName(agent: DKGAgent, contextGraphId: string, onChainId: string | undefined): Promise<NameStanding> {
  const outerId = await resolveOuterContextGraph(agent, contextGraphId);
  const standing = outerId === undefined ? 'free' : await standingInside(agent, outerId, contextGraphId, onChainId);
  rememberedBy(standings, agent).set(contextGraphId, { standing, at: Date.now() });
  return standing;
}

/** The answer of the last check, for the steps that must not wait. An id that needs a check is refused before it. */
export function refusesResolvedName(agent: object, contextGraphId: string): boolean {
  return liesUnderKnownContextGraph(agent, contextGraphId) && standings.get(agent)?.get(contextGraphId)?.standing !== 'free';
}

/** Whether an id that is refused for its name is to be checked again: the outer graph's records may be here by now. */
export function isNameCheckDue(agent: object, contextGraphId: string): boolean {
  if (!refusesResolvedName(agent, contextGraphId)) return false;
  const last = standings.get(agent)?.get(contextGraphId);
  return last === undefined || Date.now() - last.at >= NAME_RECHECK_MS;
}

/**
 * Whether a Core may keep a copy for the sub-graph of a graph whose id is only a wallet address.
 * `<address>/<name>` is also how that wallet names its graphs, so the graph must have been created
 * here, be followed here, or be announced with that wallet's signature.
 */
export async function ownsWalletNames(agent: DKGAgent, contextGraphId: string): Promise<boolean> {
  return !isWalletNamespaceId(contextGraphId) || stateOf(agent).localContextGraphProvenance.hasLocalCreate(contextGraphId)
    || agent.getSubscribedContextGraphs().get(contextGraphId)?.subscribed === true
    || await isAnnouncedByItsWallet(agent, contextGraphId, contextGraphId.toLowerCase());
}

/**
 * A graph that was followed here and gave way to the registered one around it is registered now.
 * Record that only once its name is free: from then on it owns the name again.
 */
export function recordRegistrationOnceFree(agent: DKGAgent, contextGraphId: string, onChainId: string, record: () => void): void {
  void checkResolvedName(agent, contextGraphId, onChainId).then((standing) => { if (standing === 'free') record(); }).catch((error: unknown) => {
    stateOf(agent).log.warn(createOperationContext('system'),
      `The registration of "${contextGraphId}" could not be checked yet: ${error instanceof Error ? error.message : String(error)}`);
  });
}
