// SPDX-License-Identifier: Apache-2.0
import {
  BoundedLruCache, contextGraphDataGraphUri, createOperationContext, isWalletNamespaceId,
  type ContextGraphIdV1, type Logger, type NetworkIdV1,
} from '@origintrail-official/dkg-core';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { runBoundedOperation } from './bounded-operation.js';
import { isKnownContextGraphUri } from './context-graph-classification.js';
import { isCanonicalAuthoritativeContextGraphId } from './context-graph-binding-state.js';
import { keepsContextGraphId, liesUnderKnownContextGraph, resolveOuterContextGraph, usesStoredName } from './context-graph-names.js';
import type { DKGAgent } from './dkg-agent.js';
import type { ContextGraphDiscoveryMetadata, ContextGraphSub, DKGAgentConfig } from './dkg-agent-types.js';
import { chainAuthorityReadBudgetsOf } from './chain-authority-read-budgets.js';
import { resolveRfc64WalletNamespaceOwnerV1 } from './rfc64/unregistered-authority-seed-store-v1.js';
import { loadRfc64UnregisteredReplicaAuthorityV1 } from './rfc64/unregistered-replica-authority-v1.js';

/**
 * Which context graphs a node may take up by itself, to follow or to host. An id inside the id of a
 * graph that is here (`<outer>/<name>`) shares a stored name with that graph's sub-graph `<name>`:
 *
 * - It is not taken up while the outer graph uses the name for a sub-graph.
 * - It is taken up at once when it was registered on chain before the outer graph, or the outer graph
 *   is not registered, and when the outer id is only a wallet address, whose names are that wallet's.
 * - It is taken up when the chain names one owner for both: that owner decides about both names.
 * - Otherwise it waits until this node holds the outer graph's declaration, which tells its
 *   sub-graphs, and an id that is not registered does not go beside a registered graph.
 *
 * Two more rules are only for ids that a node would follow:
 *
 * - An id under a wallet address that is deeper than `<address>/<name>`, or is only the address, is
 *   followed when that wallet registered it or signed its announcement.
 * - Inside a graph created here, only an id is followed that the wallet in it announced, or that the
 *   owner of that graph registered.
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
}
const stateOf = (agent: object): FollowState => agent as FollowState;

const MAX_REMEMBERED_ANSWERS = 4_096;
function rememberedBy<T>(answers: WeakMap<object, BoundedLruCache<string, T>>, agent: object): BoundedLruCache<string, T> {
  let remembered = answers.get(agent);
  if (remembered === undefined) answers.set(agent, remembered = new BoundedLruCache(MAX_REMEMBERED_ANSWERS));
  return remembered;
}

const OWNER_RETRY_MS = 60_000;
interface OwnerRead { readonly answer: Promise<string | undefined>; retryAt?: number }
const registrationOwners = new WeakMap<object, BoundedLruCache<string, OwnerRead>>();

/** The wallet that the chain names as the owner of a registration. Asked once; without an answer, again after a pause. */
async function registrationOwner(agent: DKGAgent, onChainId: string | undefined): Promise<string | undefined> {
  const { chain } = stateOf(agent);
  if (!isCanonicalAuthoritativeContextGraphId(onChainId) || typeof chain.getContextGraphLiveAuthority !== 'function') return undefined;
  const reads = rememberedBy(registrationOwners, agent);
  const known = reads.get(onChainId);
  if (known !== undefined && (known.retryAt === undefined || Date.now() < known.retryAt)) return known.answer;
  const read: OwnerRead = {
    answer: runBoundedOperation(async signal => (await chain.getContextGraphLiveAuthority!(BigInt(onChainId), { signal }))?.owner?.toLowerCase(), {
      timeoutMs: chainAuthorityReadBudgetsOf(agent).requestTimeoutMs, label: `the owner of registration ${onChainId}`,
    }),
  };
  reads.set(onChainId, read);
  const askAgainLater = () => { read.retryAt = Date.now() + OWNER_RETRY_MS; };
  void read.answer.then((owner) => { if (owner === undefined) askAgainLater(); }, askAgainLater);
  return read.answer;
}

/** Whether the chain names one owner for both registrations. Without an answer, it does not. */
async function haveOneOwner(agent: DKGAgent, onChainId: string | undefined, other: string | undefined): Promise<boolean> {
  if (!isCanonicalAuthoritativeContextGraphId(onChainId) || !isCanonicalAuthoritativeContextGraphId(other)) return false;
  try {
    const owner = await registrationOwner(agent, onChainId);
    return owner !== undefined && owner === await registrationOwner(agent, other);
  } catch {
    return false;
  }
}

/** Whether the wallet in this id registered the graph on chain or signed its announcement. */
async function isAnnouncedByItsWallet(
  agent: DKGAgent, contextGraphId: string, wallet: string, { creator, onChainId }: Pick<ContextGraphDiscoveryMetadata, 'onChainId' | 'creator'>,
): Promise<boolean> {
  if (creator?.toLowerCase() === wallet || await registrationOwner(agent, onChainId) === wallet) return true;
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

/** `taken`: the outer graph uses the name. `unknown`: its sub-graphs, or its place on chain, do not allow it yet. */
type NameStanding = 'free' | 'taken' | 'unknown';

async function standingInside(agent: DKGAgent, outerId: string, contextGraphId: string, onChainId: string | undefined): Promise<NameStanding> {
  if (await usesStoredName(agent, outerId, contextGraphId)) return 'taken';
  const { subscribedContextGraphs, localContextGraphProvenance } = stateOf(agent);
  const outerOnChainId = subscribedContextGraphs.get(outerId)?.onChainId;
  if (isWalletNamespaceId(outerId) || registeredBefore(onChainId, outerOnChainId)) return 'free';
  if (isCanonicalAuthoritativeContextGraphId(outerOnChainId) && !isCanonicalAuthoritativeContextGraphId(onChainId)) return 'unknown';
  return localContextGraphProvenance.hasLocalCreate(outerId)
    || await isKnownContextGraphUri(agent.store, contextGraphDataGraphUri(outerId))
    || await haveOneOwner(agent, onChainId, outerOnChainId) ? 'free' : 'unknown';
}

export async function mayFollowDiscovered(
  agent: DKGAgent, contextGraphId: string, metadata: Pick<ContextGraphDiscoveryMetadata, 'onChainId' | 'creator'>,
): Promise<boolean> {
  const { subscribedContextGraphs, localContextGraphProvenance } = stateOf(agent);
  const found = { creator: metadata.creator, onChainId: metadata.onChainId ?? subscribedContextGraphs.get(contextGraphId)?.onChainId };
  const wallet = isWalletNamespaceId(contextGraphId) ? contextGraphId.toLowerCase() : resolveRfc64WalletNamespaceOwnerV1(contextGraphId);
  const needsWallet = isWalletNamespaceId(contextGraphId) || isDeeperWalletId(contextGraphId);
  if (needsWallet && !await isAnnouncedByItsWallet(agent, contextGraphId, wallet!, found)) return false;
  const outerId = await resolveOuterContextGraph(agent, contextGraphId);
  if (outerId === undefined) return true;
  // The wallet that announced this id also owns the graph around it.
  if (needsWallet) return !await usesStoredName(agent, outerId, contextGraphId);
  return (wallet !== null || !localContextGraphProvenance.hasLocalCreate(outerId)
    || await haveOneOwner(agent, found.onChainId, subscribedContextGraphs.get(outerId)?.onChainId))
    && await standingInside(agent, outerId, contextGraphId, found.onChainId) === 'free';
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
 * Whether a Core may keep a copy for the sub-graph of a hosted graph whose id is only a wallet
 * address. `<address>/<name>` is also how that wallet names its graphs, so the wallet must have
 * announced the graph, unless it was created or is followed here.
 */
export async function ownsWalletNames(agent: DKGAgent, contextGraphId: string, onChainId: string): Promise<boolean> {
  const { subscribedContextGraphs, localContextGraphProvenance } = stateOf(agent);
  return !isWalletNamespaceId(contextGraphId) || localContextGraphProvenance.hasLocalCreate(contextGraphId)
    || agent.getSubscribedContextGraphs().get(contextGraphId)?.subscribed === true
    || await isAnnouncedByItsWallet(agent, contextGraphId, contextGraphId.toLowerCase(),
      { onChainId: subscribedContextGraphs.get(contextGraphId)?.onChainId ?? onChainId });
}
