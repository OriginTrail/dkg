// SPDX-License-Identifier: Apache-2.0

/**
 * What the refresh of a graph's member list before a share does differently
 * from the other curator refreshes (`curator-meta-refresh.ts`):
 *  - it never makes a share fail that would have gone out without it. So it
 *    takes only this of the answer, and the rest comes with the other
 *    refreshes, as before:
 *     - members who are new to this node's list, with their delegations. A
 *       share needs a key for every member on the list, so one whose key this
 *       node doesn't have is left out. The node asks for the key in the
 *       background, and a later refresh adds the member once the key is here;
 *     - members who are no longer on the owner's list. They leave at once;
 *     - the allowed peers, unless a member who stays on the list would lose
 *       its only way to get the share. The owner's first invitation by peer
 *       does that: it names the owner's and the invited peer alone.
 *    The delegations of the members who stay, the graph's definition and its
 *    registration on the chain are left as they are here. A node that joined
 *    may share only while they fit together, and a registered graph takes its
 *    members from the chain, whose keys this node may not all have;
 *  - what the owner's list says about removed members is kept, so that an older
 *    list row that arrives again with a sync does not bring one back. The
 *    answer comes from the owner itself: a removal stored here that the answer
 *    no longer has goes when the answer lists that agent as a member;
 *  - it writes only when something changed;
 *  - it has a short limit of its own, because the other refreshes of the graph
 *    wait behind it, among them the look-up of an unknown author.
 */

import {
  assertSafeIri,
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  DKG_ONTOLOGY,
  sparqlString,
  type OperationContext,
} from '@origintrail-official/dkg-core';
import { resolveWorkspaceAgentRecipientKeys } from '@origintrail-official/dkg-publisher';
import { deleteByPatternWithoutCount, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';

import { rememberBounded } from './bounded-map.js';
import { DELEGATION_SUBJECT_PREDICATES, isMemberListQuad, memberDelegationPrefix } from './curator-meta-member-list.js';
import { stripLiteral } from './dkg-agent-utils.js';

/** Set by the caller of a refresh before a share. */
export interface CuratorMetaBeforeShare {
  /** Called once the owner is connected, before it is asked. */
  onReached(): void;
  /** Called right before the owner's answer is stored: whether it changes this node's copy. */
  onAnswer(changed: boolean): void;
}

/**
 * The most time such a refresh spends on reaching the owner and reading its
 * answer. The look-up of an unknown author has 8 s in all
 * (`swm-write-gate-refresh.ts`) and must still get its turn after it.
 */
export const BEFORE_SHARE_REQUEST_LIMIT_MS = 5_000;
const WARNED_MEMBERS_MAX = 1_024;
/** Kept also when they are written here after the held rows were read. */
const REGISTRATION_PREDICATES: readonly string[] = [
  `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`,
  `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainHash`,
  DKG_ONTOLOGY.DKG_REGISTRATION_STATUS,
];

/** `request` with a signal that aborts at {@link BEFORE_SHARE_REQUEST_LIMIT_MS}. */
export async function withinBeforeShareLimit<T>(
  request: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  const limit = new AbortController();
  const timer = setTimeout(
    () => limit.abort(new Error(`the owner did not answer within ${BEFORE_SHARE_REQUEST_LIMIT_MS} ms`)),
    BEFORE_SHARE_REQUEST_LIMIT_MS,
  );
  timer.unref?.();
  try {
    return await request(signal === undefined ? limit.signal : AbortSignal.any([signal, limit.signal]));
  } finally {
    clearTimeout(timer);
  }
}

export interface MemberListUpdate {
  /** The member list to store instead of the answer. */
  readonly quads: Quad[];
  /** The root predicates whose rows stay as they are here. */
  readonly keptRootPredicates: readonly string[];
  /** Stored removals that the owner took back. */
  readonly liftedRemovals: readonly Quad[];
  /** New members left out until their key is here. */
  readonly waitingForKey: readonly string[];
  /** Whether the store holds something else than this update leaves. */
  readonly changed: boolean;
}

const rowKey = (quad: Quad): string => JSON.stringify([quad.subject, quad.predicate, quad.object]);
const agentOf = (quad: Quad): string => stripLiteral(quad.object).trim().toLowerCase();

/** The root rows and the delegations this node holds: what a replacement by the owner's answer covers. */
async function readHeldRows(store: TripleStore, contextGraphId: string): Promise<Quad[]> {
  const metaGraph = contextGraphMetaGraphUri(contextGraphId);
  const graph = `<${assertSafeIri(metaGraph)}>`;
  const root = `<${assertSafeIri(contextGraphDataGraphUri(contextGraphId))}>`;
  const anchors = DELEGATION_SUBJECT_PREDICATES.map((predicate) => `<${assertSafeIri(predicate)}>`).join(' ');
  // sparql-scan-allow: R4 -- subject discovery uses indexed predicate anchors in one graph.
  const result = await store.query(`
    SELECT DISTINCT ?s ?p ?o WHERE {
      { GRAPH ${graph} { ${root} ?p ?o } BIND(${root} AS ?s) }
      UNION
      { GRAPH ${graph} {
        VALUES ?anchor { ${anchors} }
        ?s ?anchor ?anchorValue .
        FILTER(STRSTARTS(STR(?s), ${sparqlString(memberDelegationPrefix(contextGraphId))}))
        ?s ?p ?o .
      } }
    }
  `, { source: 'agent.metaRefresh.readHeldProjection' });
  if (result.type !== 'bindings') throw new Error('Reading the held curator projection requires bindings');
  return result.bindings.map((row) => ({ subject: row['s']!, predicate: row['p']!, object: row['o']!, graph: metaGraph }));
}

/**
 * Whether a share could be encrypted for the agent: this node has a usable key,
 * and where the graph allows named peers only, one that such a peer advertises.
 */
async function hasUsableKey(store: TripleStore, agent: string, allowedPeers: ReadonlySet<string>): Promise<boolean> {
  try {
    const recipients = await resolveWorkspaceAgentRecipientKeys(store, agent);
    return recipients.some(({ peerId }) => (
      allowedPeers.size === 0 || (peerId !== undefined && allowedPeers.has(peerId))
    ));
  } catch {
    return false;
  }
}

/**
 * Whether the answer's allowed peers would end the way of a share to a member
 * who stays on the list, or leave out this node, which then may not share.
 */
async function endsRoute(
  agent: { readonly store: TripleStore; readonly peerId: string },
  staying: Iterable<string>,
  heldPeers: ReadonlySet<string>,
  peers: ReadonlySet<string>,
): Promise<boolean> {
  if (peers.size === 0 || [...heldPeers].sort().join() === [...peers].sort().join()) return false;
  if (!peers.has(agent.peerId) && (heldPeers.size === 0 || heldPeers.has(agent.peerId))) return true;
  for (const member of staying) {
    if (!(await hasUsableKey(agent.store, member, peers)) && await hasUsableKey(agent.store, member, heldPeers)) return true;
  }
  return false;
}

/** What to store of the owner's answer. Throws when the held rows can't be read; nothing is stored then. */
export async function planMemberListUpdate(
  agent: { readonly store: TripleStore; readonly peerId: string }, contextGraphId: string, answer: readonly Quad[],
): Promise<MemberListUpdate> {
  const root = contextGraphDataGraphUri(contextGraphId);
  const delegationPrefix = memberDelegationPrefix(contextGraphId);
  const isListed = (quad: Quad) => quad.subject === root
    && (quad.predicate === DKG_ONTOLOGY.DKG_ALLOWED_AGENT || quad.predicate === DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT);
  const isRemoval = (quad: Quad) => quad.subject === root && quad.predicate === DKG_ONTOLOGY.DKG_REVOKED_AGENT;
  const isPeer = (quad: Quad) => quad.subject === root && quad.predicate === DKG_ONTOLOGY.DKG_ALLOWED_PEER;
  const membersOf = (rows: readonly Quad[]): Set<string> => {
    const removed = new Set(rows.filter(isRemoval).map(agentOf));
    return new Set(rows.filter(isListed).map(agentOf).filter((member) => !removed.has(member)));
  };
  const peersOf = (rows: readonly Quad[]) => new Set(rows.filter(isPeer).map((quad) => stripLiteral(quad.object).trim()));
  /** The rows that name one of these members, and their delegations. */
  const rowsOf = (rows: readonly Quad[], members: ReadonlySet<string>) => rows.filter((quad) => (
    (isListed(quad) && members.has(agentOf(quad)))
    || (quad.subject.startsWith(delegationPrefix)
      && members.has(quad.subject.slice(delegationPrefix.length).toLowerCase()))
  ));

  const held = await readHeldRows(agent.store, contextGraphId);
  const heldMembers = membersOf(held);
  const members = membersOf(answer);
  const staying = new Set([...heldMembers].filter((member) => members.has(member)));
  const peerRows = (await endsRoute(agent, staying, peersOf(held), peersOf(answer)) ? held : answer).filter(isPeer);
  const allowedPeers = peersOf(peerRows);

  const added = new Set<string>();
  const waitingForKey: string[] = [];
  for (const member of members) {
    if (heldMembers.has(member)) continue;
    // Without a list no share goes out anyway, and the first one is taken with every member.
    if (heldMembers.size === 0 || await hasUsableKey(agent.store, member, allowedPeers)) added.add(member);
    else waitingForKey.push(member);
  }

  const quads = [...rowsOf(held, staying), ...rowsOf(answer, added), ...peerRows, ...answer.filter(isRemoval)];
  const liftedRemovals = held.filter((quad) => isRemoval(quad) && members.has(agentOf(quad)));
  // The replacement keeps the removals this node holds, also those the answer doesn't name.
  const after = new Set([...quads, ...held.filter(isRemoval)].map(rowKey));
  const heldKeys = new Set(held.filter((quad) => isMemberListQuad(contextGraphId, quad)).map(rowKey));
  return {
    quads,
    keptRootPredicates: [...new Set([
      DKG_ONTOLOGY.DKG_REVOKED_AGENT,
      ...REGISTRATION_PREDICATES,
      ...held.filter((quad) => !isMemberListQuad(contextGraphId, quad)).map(({ predicate }) => predicate),
    ])],
    liftedRemovals,
    waitingForKey,
    changed: liftedRemovals.length > 0
      || after.size !== heldKeys.size
      || [...after].some((key) => !heldKeys.has(key)),
  };
}

export interface MemberListUpdateAgent {
  readonly store: TripleStore;
  readonly contextGraphMetaProjection: { markDirty(contextGraphId: string): void };
  readonly log: { warn(ctx: OperationContext, message: string): void };
  invalidateListContextGraphsCache(): void;
  /** Never throws, and keeps its own pauses between two fetches. */
  ensureAgentsInOnDemandPhonebook?(wallets: readonly string[]): Promise<unknown>;
}

const warnedMembersByAgent = new WeakMap<object, Map<string, true>>();

/** After `update.quads` are stored: the removals the owner took back, and the keys that are missing. */
export async function finishMemberListUpdate(
  agent: MemberListUpdateAgent, contextGraphId: string, update: MemberListUpdate, ctx: OperationContext,
): Promise<void> {
  if (update.liftedRemovals.length > 0) {
    // Last, so that an update that stops halfway leaves the member off the list.
    try {
      for (const { graph, subject, predicate, object } of update.liftedRemovals) {
        await deleteByPatternWithoutCount(agent.store, { graph, subject, predicate, object });
      }
    } finally {
      agent.contextGraphMetaProjection.markDirty(contextGraphId);
      agent.invalidateListContextGraphsCache();
    }
  }
  if (update.waitingForKey.length === 0) return;
  let warned = warnedMembersByAgent.get(agent);
  if (warned === undefined) warnedMembersByAgent.set(agent, warned = new Map());
  for (const member of update.waitingForKey) {
    const key = `${contextGraphId}\0${member}`;
    if (warned.has(key)) continue;
    rememberBounded(warned, key, true, WARNED_MEMBERS_MAX);
    agent.log.warn(
      ctx,
      `The owner of "${contextGraphId}" lists the new member ${member}, but this node has no usable encryption key `
      + 'for it yet. Shares go to the other members until the key is here',
    );
  }
  void agent.ensureAgentsInOnDemandPhonebook?.(update.waitingForKey).catch(() => undefined);
}
