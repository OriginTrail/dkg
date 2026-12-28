// SPDX-License-Identifier: Apache-2.0
import { createOperationContext, isWalletNamespaceId, type ContextGraphIdV1, type Logger, type NetworkIdV1 } from '@origintrail-official/dkg-core';
import { isCanonicalAuthoritativeContextGraphId } from './context-graph-binding-state.js';
import { keepsContextGraphId, keptContextGraphOverlap, relatedContextGraphIds, resolveContextGraphOverlaps, usesStoredName } from './context-graph-names.js';
import type { DKGAgent } from './dkg-agent.js';
import type { ContextGraphDiscoveryMetadata, ContextGraphSub, DKGAgentConfig } from './dkg-agent-types.js';
import { resolveRfc64WalletNamespaceOwnerV1 } from './rfc64/unregistered-authority-seed-store-v1.js';
import { loadRfc64UnregisteredReplicaAuthorityV1 } from './rfc64/unregistered-replica-authority-v1.js';

/**
 * Which discovered context graphs a node may take up by itself. The order in which announcements
 * arrive never decides who owns a stored name:
 *
 * - An id that is only a wallet address is not taken up.
 * - An id under a wallet address that is deeper than `<address>/<name>`, or shares stored names with
 *   a graph kept here, is taken up when that wallet registered it or signed its announcement.
 * - Any other id that shares stored names is taken up when it was registered on chain before every
 *   graph it shares them with, and none of those was created here.
 * - No id is taken up under a name that a kept graph already uses for a sub-graph.
 *
 * What is not taken up stays in the catalogue, and is looked at again when it is discovered again.
 */
const heldBack = new WeakMap<object, Map<string, ContextGraphSub | undefined>>();

function heldBackOf(agent: object): Map<string, ContextGraphSub | undefined> {
  let held = heldBack.get(agent);
  if (held === undefined) heldBack.set(agent, held = new Map());
  return held;
}

const isDeeperWalletId = (id: string): boolean =>
  resolveRfc64WalletNamespaceOwnerV1(id) !== null && id.split('/').length > 2;

/** Whether a discovered id needs the rule above before it may be followed. Memory only. */
export function needsFollowCheck(agent: object, contextGraphId: string): boolean {
  return isWalletNamespaceId(contextGraphId) || isDeeperWalletId(contextGraphId)
    || relatedContextGraphIds(agent, contextGraphId).size > 0;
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
}
const stateOf = (agent: object): FollowState => agent as FollowState;

async function announcedByItsWallet(agent: DKGAgent, contextGraphId: string, wallet: string, creator: string | undefined): Promise<boolean> {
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

export async function mayFollowDiscovered(
  agent: DKGAgent, contextGraphId: string, metadata: Pick<ContextGraphDiscoveryMetadata, 'onChainId' | 'creator'>,
): Promise<boolean> {
  if (isWalletNamespaceId(contextGraphId)) return false;
  const overlaps = await resolveContextGraphOverlaps(agent, contextGraphId);
  const wallet = resolveRfc64WalletNamespaceOwnerV1(contextGraphId);
  if (wallet !== null) {
    if ((overlaps.length > 0 || isDeeperWalletId(contextGraphId))
      && !await announcedByItsWallet(agent, contextGraphId, wallet, metadata.creator)) return false;
  } else if (!overlaps.every(({ keptId }) => winsByRegistration(agent, keptId, metadata.onChainId))) {
    return false;
  }
  for (const { keptId, relation } of overlaps) {
    if (relation === 'inside' && await usesStoredName(agent, keptId, contextGraphId)) return false;
  }
  return true;
}

function winsByRegistration(agent: object, keptId: string, onChainId: string | undefined): boolean {
  const { subscribedContextGraphs, localContextGraphProvenance } = stateOf(agent);
  return !localContextGraphProvenance.hasLocalCreate(keptId)
    && registeredBefore(onChainId, subscribedContextGraphs.get(keptId)?.onChainId);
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

/**
 * Whether a graph known by its on-chain name hash may not become `contextGraphId` here, because it
 * would share stored names with a kept graph. Memory only; the discovered name is checked in full
 * when the graph is found by its id.
 */
export function refusesResolvedName(agent: object, contextGraphId: string, onChainId: string | undefined, hostedOnly: boolean): boolean {
  if (keepsContextGraphId(agent, contextGraphId)) return false;
  if (hostedOnly && isWalletNamespaceId(contextGraphId)) return true;
  const overlap = keptContextGraphOverlap(agent, contextGraphId);
  if (overlap === undefined) return false;
  return overlap.relation === 'inside' || resolveRfc64WalletNamespaceOwnerV1(contextGraphId) !== null
    || !winsByRegistration(agent, overlap.keptId, onChainId);
}
