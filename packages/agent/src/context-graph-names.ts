// SPDX-License-Identifier: Apache-2.0
import {
  contextGraphDataGraphUri, foreignSubGraphOwner, isWalletNamespaceId, overlappingContextGraph,
  owningContextGraphId, type ContextGraphNameOverlap,
} from '@origintrail-official/dkg-core';
import { hasSubGraphRegistration } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { isKnownContextGraphUri } from './context-graph-classification.js';
import { holdsContextGraphGraphs } from './context-graph-held-graphs.js';
import { isAdmittedContextGraphSubscription } from './context-graph-subscription-policy.js';
import type { ContextGraphDormancyReason } from './context-graph-subscription-dormancy.js';
import type { ContextGraphSub } from './dkg-agent-types.js';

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

/** What an id that lies under a kept context graph names: that graph, and whether a sub-graph of it. */
export interface GoverningContextGraph {
  readonly contextGraphId: string;
  /** False when the id names a partition, a draft or something else that is read through its owner only. */
  readonly namesSubGraph: boolean;
}

/**
 * The kept context graph whose policy governs an id that is not kept itself, or `undefined` when
 * the id stands for itself: it is kept, or lies under no kept context graph.
 */
export async function resolveGoverningContextGraph(
  agent: object, contextGraphId: string,
): Promise<GoverningContextGraph | undefined> {
  if (!contextGraphId.includes('/') || keepsContextGraphId(agent, contextGraphId)) return undefined;
  const owner = owningContextGraphId(contextGraphId, await keepsWithStored(agent, prefixesOf(contextGraphId)));
  if (owner === undefined || owner === contextGraphId) return undefined;
  const segments = contextGraphId.slice(owner.length + 1).split('/');
  return {
    contextGraphId: owner,
    namesSubGraph: segments.every(segment => !segment.startsWith('_') && segment !== 'assertion' && segment !== 'draft'),
  };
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
