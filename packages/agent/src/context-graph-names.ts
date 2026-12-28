// SPDX-License-Identifier: Apache-2.0
import {
  BoundedLruCache, assertSafeIri, contextGraphDataGraphUri, contextGraphSharedMemoryMetaUri, foreignSubGraphOwner, isStoredNameWord, isWalletNamespaceId,
  owningContextGraphId, storedPartStart, validateContextGraphId, validateSubGraphName,
} from '@origintrail-official/dkg-core';
import { hasSubGraphRegistration } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { isCanonicalAuthoritativeContextGraphId } from './context-graph-binding-state.js';
import { isKnownContextGraphUri, isPrivateInOwnMeta } from './context-graph-classification.js';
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
 * - An id gives way to a kept graph around it, and owns nothing here, when it has the form of that
 *   graph's drafts or numbered parts; on a Core also when it is not registered on chain and that
 *   graph is. A Core follows announcements by itself, so an announcement alone never takes a name
 *   from a registration. A graph created here, or that an agent here was approved to join, stays.
 *   What the store holds of a private graph is still read under that graph's own policy only.
 */
interface ContextGraphNameState {
  readonly store: TripleStore;
  readonly subscribedContextGraphs?: ReadonlyMap<string, Pick<ContextGraphSub, 'subscribed' | 'coreHosted' | 'onChainId'>>;
  readonly contextGraphSubscriptionDormancyById?: ReadonlyMap<string, ContextGraphDormancyReason>;
  readonly localContextGraphProvenance?: {
    hasLocalCreate(contextGraphId: string): boolean;
    localCreates?(): Iterable<string>;
  };
  readonly localApprovedAgentByCG?: ReadonlyMap<string, string>;
  readonly config?: { readonly nodeRole?: string };
}

/** The agents and wallets of this node, for the rule on ids that start with a wallet address. */
interface WalletNamespaceAgents {
  readonly chain?: object;
  readonly localAgents: Parameters<typeof localAgentRecord>[0];
  readonly defaultAgentAddress?: string;
  readonly peerId: string;
}

const stateOf = (agent: object): ContextGraphNameState => agent as ContextGraphNameState;

/** Whether this node keeps a context graph with exactly this id. Never reads the store. */
export function keepsContextGraphId(agent: object, contextGraphId: string): boolean {
  return hasContextGraphId(agent, contextGraphId) && !givesWayToOuter(agent, contextGraphId);
}

/** Whether a known id gives way to a kept graph around it (see above). Never reads the store. */
export function givesWayToOuter(agent: object, contextGraphId: string): boolean {
  if (!contextGraphId.includes('/')) return false;
  const state = stateOf(agent);
  const known = hasContextGraphId(agent, contextGraphId) || isRemembered(agent, contextGraphId);
  const givesWayToRegistered = known && state.config?.nodeRole === 'core' && !isRegistered(agent, contextGraphId)
    && !state.localContextGraphProvenance?.hasLocalCreate(contextGraphId) && !state.localApprovedAgentByCG?.has(contextGraphId);
  const part = storedPartStart(contextGraphId);
  if (part < 0 && !givesWayToRegistered) return false;
  for (const outerId of prefixesOf(contextGraphId)) {
    if (outerId === contextGraphId) return false;
    if ((outerId.length <= part
      // The names under a wallet address are that wallet's, whoever registered the address as an id.
      || (givesWayToRegistered && !isWalletNamespaceId(outerId) && isRegistered(agent, outerId)))
      && keepsContextGraphId(agent, outerId)) return true;
  }
  return false;
}

const isRegistered = (agent: object, contextGraphId: string): boolean =>
  isCanonicalAuthoritativeContextGraphId(stateOf(agent).subscribedContextGraphs?.get(contextGraphId)?.onChainId);

function hasContextGraphId(agent: object, contextGraphId: string): boolean {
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
    if (keeps(id) || !isRemembered(agent, id) || givesWayToOuter(agent, id)) continue;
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

/**
 * Whether the store declares a graph whose own policy governs what is stored under its id. An id that
 * gives way has one only as a private graph, by the records of its own that a member receives.
 */
async function keepsOwnPolicy(agent: object, contextGraphId: string): Promise<boolean> {
  if (!givesWayToOuter(agent, contextGraphId)) return isDeclaredInStore(agent, contextGraphId);
  // Asked each time: the records of an id that memory has a row for can still arrive.
  const { store } = stateOf(agent);
  const uri = contextGraphDataGraphUri(contextGraphId);
  return await isKnownContextGraphUri(store, uri) && await isPrivateInOwnMeta(store, uri);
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
    || await keepsOwnPolicy(agent, `${contextGraphId}/${subGraphName}`);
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
  const namesSubGraph = !segments.some(isStoredNameWord);
  // A graph that only the store still declares keeps its own policy.
  if (namesSubGraph && await keepsOwnPolicy(agent, contextGraphId)) return undefined;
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

/** Whether an id that is not kept here lies under one that memory has a row for. Never reads the store. */
export function liesUnderKnownContextGraph(agent: object, contextGraphId: string): boolean {
  if (!contextGraphId.includes('/') || keepsContextGraphId(agent, contextGraphId)) return false;
  for (const id of prefixesOf(contextGraphId)) {
    if (id !== contextGraphId && (keepsContextGraphId(agent, id) || isRemembered(agent, id))) return true;
  }
  return false;
}

/** The context graph here that a new id lies under. One that was left counts while its data are stored. */
export async function resolveOuterContextGraph(agent: object, contextGraphId: string): Promise<string | undefined> {
  if (!liesUnderKnownContextGraph(agent, contextGraphId)) return undefined;
  const owner = owningContextGraphId(contextGraphId, await keepsWithStored(agent, prefixesOf(contextGraphId)));
  return owner === contextGraphId ? undefined : owner;
}

const firstSubGraphName = (outerId: string, storedName: string): string => storedName.slice(outerId.length + 1).split('/')[0];

/**
 * Whether `<outerId>/<name…>` is in use here: as a sub-graph that is registered or has stored graphs,
 * or by the words that the outer graph's own stored names use. `<outerId>/<name>/_meta` alone says
 * nothing: only a context graph with that id writes it. Of an id that was taken up here before, the
 * stored graphs can be its own, so there the records of the shares tell whose they are.
 */
export async function usesStoredName(agent: object, outerId: string, storedName: string): Promise<boolean> {
  const { store } = stateOf(agent);
  if (storedName.slice(outerId.length + 1).split('/').some(isStoredNameWord)) return true;
  const subGraphName = firstSubGraphName(outerId, storedName);
  if (await hasSubGraphRegistration(store, outerId, subGraphName)) return true;
  if (`${outerId}/${subGraphName}` === storedName && hasContextGraphId(agent, storedName)) return holdsSharesOf(store, outerId, subGraphName);
  return await holdsContextGraphGraphs(store, `${outerId}/${subGraphName}`, undefined, { exceptMeta: true });
}

/** Whether shared memory holds a share that names this graph and its sub-graph. */
async function holdsSharesOf(store: TripleStore, contextGraphId: string, subGraphName: string): Promise<boolean> {
  const result = await store.query(`ASK { GRAPH <${assertSafeIri(contextGraphSharedMemoryMetaUri(contextGraphId, subGraphName))}> {
    ?share <http://dkg.io/ontology/contextGraphId> ${JSON.stringify(contextGraphId)} ;
      <http://dkg.io/ontology/subGraphName> ${JSON.stringify(subGraphName)} .
  } }`, { source: 'agent.contextGraphNames.subGraphShares' });
  return result.type === 'boolean' && result.value;
}

/**
 * Whether a new id names a sub-graph that a context graph here already has. Only that stands in its
 * way: beside a graph that uses no such name, or around one, it may be created and followed, and from
 * then on the stored name belongs to the longer id.
 */
export async function namesSubGraphHere(agent: object, contextGraphId: string): Promise<boolean> {
  const outerId = await resolveOuterContextGraph(agent, contextGraphId);
  return outerId !== undefined && await usesStoredName(agent, outerId, contextGraphId);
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

/** Refuse an id that names a sub-graph of a context graph that is here already. */
export async function assertContextGraphNameFree(agent: object, contextGraphId: string): Promise<void> {
  if (await namesSubGraphHere(agent, contextGraphId)) throw new Error(`Context graph "${contextGraphId}" already exists`);
}

/**
 * As {@link assertContextGraphNameFree}, and says what to do to a creator who may know the outer graph.
 * No new id may have the form of a draft or a numbered part, whether or not a graph around it is here.
 */
export async function assertNewContextGraphNameFree(agent: object, contextGraphId: string, caller: string | undefined): Promise<void> {
  if (storedPartStart(contextGraphId) >= 0) {
    throw new Error(`Invalid context graph ID: "${contextGraphId}" has the form of a draft ("assertion/<agent>/<name>") or a numbered part `
      + '("context/<number>") of another context graph. Choose an id without that part, for example with "-" in place of "/"');
  }
  const outerId = await resolveOuterContextGraph(agent, contextGraphId);
  if (outerId === undefined || !await usesStoredName(agent, outerId, contextGraphId)) return;
  const refusal = `Context graph "${contextGraphId}" already exists`;
  if (!isOperatorCall(agent, caller) && resolveRfc64WalletNamespaceOwnerV1(outerId) !== caller?.toLowerCase()) throw new Error(refusal);
  const beside = isWalletNamespaceId(outerId) ? `${contextGraphId}-2` : `${outerId}-${contextGraphId.slice(outerId.length + 1).replaceAll('/', '-')}`;
  throw new Error(`${refusal} as the sub-graph "${firstSubGraphName(outerId, contextGraphId)}" of "${outerId}", which this node has. `
    + `Use that sub-graph, or choose an id beside it, for example "${beside}"`);
}

/** The operator's calls name the default agent, the node itself, or nobody. */
function isOperatorCall(agent: object, caller: string | undefined): boolean {
  const node = agent as WalletNamespaceAgents;
  return caller === undefined || caller === node.peerId || caller.toLowerCase() === node.defaultAgentAddress?.toLowerCase();
}

/** Whether an address is one of the wallets this node pays and administers with. */
function isNodeWallet(agent: object, address: string): boolean {
  const chain = (agent as WalletNamespaceAgents).chain as { getSignerAddresses?(): string[]; getAdminAddress?(): string | undefined } | undefined;
  return [...chain?.getSignerAddresses?.() ?? [], chain?.getAdminAddress?.()].some(own => own?.toLowerCase() === address);
}

/**
 * Whether `caller` may start a context graph with this id. An id that starts with a wallet address
 * is for that wallet's agent, and for the node's operator when that agent is registered here or the
 * address is a wallet of the node. Any other id is for everyone.
 */
export function mayStartContextGraph(agent: object, contextGraphId: string, caller: string | undefined): boolean {
  const node = agent as WalletNamespaceAgents;
  const owner = resolveRfc64WalletNamespaceOwnerV1(contextGraphId);
  if (owner === null || (caller ?? node.defaultAgentAddress)?.toLowerCase() === owner) return true;
  return isOperatorCall(agent, caller) && (localAgentRecord(node.localAgents, owner) !== undefined || isNodeWallet(agent, owner));
}

/** Refuse to create a context graph under the wallet address of somebody else. */
export function assertMayStartContextGraph(agent: object, contextGraphId: string, caller: string | undefined): void {
  if (mayStartContextGraph(agent, contextGraphId, caller)) return;
  const effective = (caller ?? (agent as WalletNamespaceAgents).defaultAgentAddress)?.toLowerCase();
  throw new Error(`Context graph "${contextGraphId}" uses wallet namespace ${resolveRfc64WalletNamespaceOwnerV1(contextGraphId)}, but ${
    effective === undefined ? 'no authenticated EVM caller is available' : `the authenticated caller is ${effective}`
  }. Use the matching agent-scoped token.`);
}
