// SPDX-License-Identifier: Apache-2.0
import {
  BoundedLruCache, contextGraphDataGraphUri, foreignSubGraphOwner, isWalletNamespaceId, overlappingContextGraph,
  owningContextGraphId, validateContextGraphId, validateSubGraphName, type ContextGraphNameOverlap,
} from '@origintrail-official/dkg-core';
import { hasSubGraphRegistration } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { isKnownContextGraphUri } from './context-graph-classification.js';
import { holdsContextGraphGraphs } from './context-graph-held-graphs.js';
import { isAdmittedContextGraphSubscription } from './context-graph-subscription-policy.js';
import type { ContextGraphDormancyReason } from './context-graph-subscription-dormancy.js';
import type { ContextGraphSub } from './dkg-agent-types.js';
import { localAgentRecord } from './node-held-author.js';
import { resolveRfc64WalletNamespaceOwnerV1 } from './rfc64/unregistered-authority-seed-store-v1.js';

/**
 * Which context graph owns a stored graph name on this node. The rule is
 * `context-graph-name-owner.ts` in core; this is what the node keeps:
 *
 * - An id is kept while it has an admitted subscription, was created here, or is saved and only
 *   waits to start again. These answers come from memory.
 * - An id that was left, or only seen in a catalogue, owns its names for as long as the store still
 *   holds its declaration. The store is asked only when memory has a row for exactly such an id.
 */
interface ContextGraphNameState {
  readonly store: TripleStore;
  readonly subscribedContextGraphs?: ReadonlyMap<string, Pick<ContextGraphSub, 'subscribed' | 'coreHosted'>>;
  readonly contextGraphSubscriptionDormancyById?: ReadonlyMap<string, ContextGraphDormancyReason>;
  readonly localContextGraphProvenance?: {
    hasLocalCreate(contextGraphId: string): boolean;
    localCreates?(): Iterable<string>;
  };
}

/** The agents of this node, for the rule on ids that start with a wallet address. */
interface WalletNamespaceAgents {
  readonly localAgents: Parameters<typeof localAgentRecord>[0];
  readonly defaultAgentAddress?: string;
  readonly peerId: string;
}

const stateOf = (agent: object): ContextGraphNameState => agent as ContextGraphNameState;

/** Whether this node keeps a context graph with exactly this id. Never reads the store. */
export function keepsContextGraphId(agent: object, contextGraphId: string): boolean {
  const state = stateOf(agent);
  if (isAdmittedContextGraphSubscription(state.subscribedContextGraphs?.get(contextGraphId))) return true;
  if (state.localContextGraphProvenance?.hasLocalCreate(contextGraphId)) return true;
  const dormancy = state.contextGraphSubscriptionDormancyById?.get(contextGraphId);
  return dormancy !== undefined && dormancy !== 'deactivated';
}

const keepsOf = (agent: object) => (id: string): boolean => keepsContextGraphId(agent, id);

/** Whether memory has a row for an id it does not keep: one that was left, or only seen in a catalogue. */
function isRemembered(agent: object, contextGraphId: string): boolean {
  const state = stateOf(agent);
  return state.subscribedContextGraphs?.has(contextGraphId) === true
    || state.contextGraphSubscriptionDormancyById?.has(contextGraphId) === true;
}

/** The kept ids, or with the ids that were left while the store still holds their declaration. */
async function keepsWithStored(agent: object, ids: Iterable<string>): Promise<(id: string) => boolean> {
  const keeps = keepsOf(agent);
  let stored: Set<string> | undefined;
  for (const id of ids) {
    if (keeps(id) || !isRemembered(agent, id)) continue;
    if (await isKnownContextGraphUri(stateOf(agent).store, contextGraphDataGraphUri(id))) (stored ??= new Set()).add(id);
  }
  return stored === undefined ? keeps : id => keeps(id) || stored.has(id);
}

const MAX_UNDECLARED_NAMES = 4_096;
const undeclaredNames = new WeakMap<object, BoundedLruCache<string, true>>();

/**
 * Whether the store declares a context graph with this id. Memory has a row for a graph that this
 * node creates, follows or leaves, so a name that the store did not declare is looked up only once.
 */
async function isDeclaredInStore(agent: object, contextGraphId: string): Promise<boolean> {
  let undeclared = undeclaredNames.get(agent);
  if (undeclared === undefined) undeclaredNames.set(agent, undeclared = new BoundedLruCache(MAX_UNDECLARED_NAMES));
  if (undeclared.get(contextGraphId)) return false;
  if (await isKnownContextGraphUri(stateOf(agent).store, contextGraphDataGraphUri(contextGraphId))) return true;
  undeclared.set(contextGraphId, true);
  return false;
}

function* prefixesOf(name: string): Iterable<string> {
  for (let end = name.indexOf('/'); end >= 0; end = name.indexOf('/', end + 1)) yield name.slice(0, end);
  yield name;
}

/** The other context graph that owns `<contextGraphId>/<subGraphName>`, from memory. */
export function keptForeignSubGraphOwner(
  agent: object, contextGraphId: string, subGraphName: string | null | undefined,
): string | undefined {
  return foreignSubGraphOwner(contextGraphId, subGraphName, keepsOf(agent));
}

/** As {@link keptForeignSubGraphOwner}, and a graph that was left counts while its data are stored. */
export async function resolveForeignSubGraphOwner(
  agent: object, contextGraphId: string, subGraphName: string | null | undefined,
): Promise<string | undefined> {
  if (!subGraphName) return undefined;
  const name = `${contextGraphId}/${subGraphName}`;
  return foreignSubGraphOwner(contextGraphId, subGraphName, await keepsWithStored(agent, [name]));
}

/**
 * Whether `<contextGraphId>/<subGraphName>` is read through its own id only, because it is another
 * context graph here.
 */
export async function readsForeignSubGraph(
  agent: object, contextGraphId: string, subGraphName: string | null | undefined,
): Promise<boolean> {
  // Names that can't be a sub-graph's are refused where the query is checked.
  if (!subGraphName || !validateSubGraphName(subGraphName).valid || !validateContextGraphId(contextGraphId).valid) return false;
  return await resolveForeignSubGraphOwner(agent, contextGraphId, subGraphName) !== undefined
    || await isDeclaredInStore(agent, `${contextGraphId}/${subGraphName}`);
}

/** What an id that lies under a kept context graph names: that graph, and whether a sub-graph of it. */
export interface GoverningContextGraph {
  readonly contextGraphId: string;
  /** False when the id names a partition, a draft or something else that is read through its owner only. */
  readonly namesSubGraph: boolean;
}

/**
 * The kept context graph whose policy governs an id that is not kept itself, or `undefined` when
 * the id stands for itself: it is kept or declared here, or lies under no kept context graph.
 */
export async function resolveGoverningContextGraph(
  agent: object, contextGraphId: string,
): Promise<GoverningContextGraph | undefined> {
  if (!contextGraphId.includes('/') || keepsContextGraphId(agent, contextGraphId)) return undefined;
  const owner = owningContextGraphId(contextGraphId, await keepsWithStored(agent, prefixesOf(contextGraphId)));
  if (owner === undefined || owner === contextGraphId) return undefined;
  const segments = contextGraphId.slice(owner.length + 1).split('/');
  const namesSubGraph = segments.every(segment => !segment.startsWith('_') && segment !== 'assertion' && segment !== 'draft');
  // A graph that only the store still declares keeps its own policy.
  if (namesSubGraph && await isDeclaredInStore(agent, contextGraphId)) return undefined;
  return { contextGraphId: owner, namesSubGraph };
}

function* knownIds(agent: object): Iterable<string> {
  const state = stateOf(agent);
  yield* state.subscribedContextGraphs?.keys() ?? [];
  yield* state.contextGraphSubscriptionDormancyById?.keys() ?? [];
  yield* state.localContextGraphProvenance?.localCreates?.() ?? [];
}

/** The other ids memory has a row for that lie around or inside this one, kept or not. */
export function relatedContextGraphIds(agent: object, contextGraphId: string): ReadonlySet<string> {
  const inside = `${contextGraphId}/`;
  const related = new Set<string>();
  for (const id of knownIds(agent)) {
    if (id.startsWith(inside) || (contextGraphId.startsWith(id) && contextGraphId[id.length] === '/')) related.add(id);
  }
  return related;
}

/** The kept context graph whose stored names a new id would share, from memory. */
export function keptContextGraphOverlap(agent: object, contextGraphId: string): ContextGraphNameOverlap | undefined {
  return overlappingContextGraph(contextGraphId, relatedContextGraphIds(agent, contextGraphId), keepsOf(agent));
}

/** Whether `<contextGraphId>/<name…>` is in use here as a sub-graph: registered, or with stored graphs. */
export async function usesStoredName(agent: object, contextGraphId: string, storedName: string): Promise<boolean> {
  const { store } = stateOf(agent);
  const subGraphName = storedName.slice(contextGraphId.length + 1).split('/')[0];
  return await hasSubGraphRegistration(store, contextGraphId, subGraphName)
    || await holdsContextGraphGraphs(store, `${contextGraphId}/${subGraphName}`);
}

/**
 * The context graphs that stand in the way of a new id, in either direction. A graph that was left
 * counts while its data are stored. A graph whose id is only a wallet address does not stand in the
 * way of that wallet's `<address>/<name>` ids, except for names it already uses for sub-graphs.
 */
export async function resolveContextGraphOverlaps(
  agent: object, contextGraphId: string,
): Promise<ContextGraphNameOverlap[]> {
  const related = relatedContextGraphIds(agent, contextGraphId);
  if (related.size === 0) return [];
  const keeps = await keepsWithStored(agent, [contextGraphId, ...related]);
  const overlaps: ContextGraphNameOverlap[] = [];
  const passed = new Set<string>();
  for (;;) {
    const overlap = overlappingContextGraph(contextGraphId, related, id => !passed.has(id) && keeps(id));
    if (overlap === undefined) return overlaps;
    passed.add(overlap.keptId);
    if (overlap.relation === 'around' || !isWalletNamespaceId(overlap.keptId)
      || await usesStoredName(agent, overlap.keptId, contextGraphId)) overlaps.push(overlap);
  }
}

/** Whether a new id shares stored names with a context graph that is here already. */
export async function overlapsContextGraph(agent: object, contextGraphId: string): Promise<boolean> {
  return (await resolveContextGraphOverlaps(agent, contextGraphId)).length > 0;
}

/**
 * Whether content that arrives for `<contextGraphId>[/<subGraphName>]` would be stored under a name
 * that belongs to another context graph.
 */
export async function namesForeignStorage(
  agent: object, contextGraphId: string, subGraphName: string | null | undefined,
): Promise<boolean> {
  return await resolveGoverningContextGraph(agent, contextGraphId) !== undefined
    || await resolveForeignSubGraphOwner(agent, contextGraphId, subGraphName) !== undefined;
}

/** Refuse to create a context graph whose stored names another one here already has. */
export async function assertContextGraphNameFree(agent: object, contextGraphId: string): Promise<void> {
  if (await overlapsContextGraph(agent, contextGraphId)) {
    throw new Error(`Context graph "${contextGraphId}" already exists`);
  }
}

/**
 * Whether `caller` may start a context graph with this id. An id that starts with a wallet address
 * is for that wallet's agent, and for the node's operator while that agent is registered here. The
 * operator's calls name the default agent, the node itself, or nobody. Any other id is for everyone.
 */
export function mayStartContextGraph(agent: object, contextGraphId: string, caller: string | undefined): boolean {
  const node = agent as WalletNamespaceAgents;
  const owner = resolveRfc64WalletNamespaceOwnerV1(contextGraphId);
  if (owner === null || (caller ?? node.defaultAgentAddress)?.toLowerCase() === owner) return true;
  const isOperator = caller === undefined || caller === node.peerId
    || caller.toLowerCase() === node.defaultAgentAddress?.toLowerCase();
  return isOperator && localAgentRecord(node.localAgents, owner) !== undefined;
}

/** Refuse to create a context graph under the wallet address of somebody else. */
export function assertMayStartContextGraph(agent: object, contextGraphId: string, caller: string | undefined): void {
  if (mayStartContextGraph(agent, contextGraphId, caller)) return;
  const effective = (caller ?? (agent as WalletNamespaceAgents).defaultAgentAddress)?.toLowerCase();
  throw new Error(`Context graph "${contextGraphId}" uses wallet namespace ${resolveRfc64WalletNamespaceOwnerV1(contextGraphId)}, but ${
    effective === undefined ? 'no authenticated EVM caller is available' : `the authenticated caller is ${effective}`
  }. Use the matching agent-scoped token.`);
}
