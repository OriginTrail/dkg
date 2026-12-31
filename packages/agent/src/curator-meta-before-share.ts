// SPDX-License-Identifier: Apache-2.0

/**
 * When the refresh of a graph's metadata before a share stores the owner's
 * answer (`curator-meta-refresh.ts` does the rest, as for every refresh).
 *
 * The rule: the answer is stored whole, exactly as another refresh stores it,
 * or not at all. Its rows belong together. The version of the member roster,
 * for one, must rise with every change of the members, and a mixture of old
 * and new rows would contradict itself.
 *
 * It is stored only from a node that has shown that it is the owner's
 * (`private-graph-owner-peer.ts`). Otherwise the share goes to the members this
 * node has on its list. An owner's node that can't show it counts as any other.
 *
 * It is stored only when no share can fail because of it that would have gone
 * out without it:
 *  - the graph is defined as this node has it, and isn't registered on the
 *    chain or about to be: a registered graph takes its members from there;
 *  - every member this node has is still listed, or named as removed. An
 *    answer that names no members, or fewer without a removal, isn't a list to
 *    share with;
 *  - this node's own members stay, with the approval this node shares under;
 *  - this node has a usable key for every new member, because a share needs one
 *    for every member on the list. It asks for a missing key in the
 *    background, and the next request finds it;
 *  - the allowed peers leave every member who stays its way to get the share;
 *  - the roster version rises when the members change. The owner writes the
 *    member first and the version a moment later, and an answer from between
 *    the two would have this node refuse the roster.
 * Otherwise nothing changes here, and the other refreshes bring the answer.
 *
 * The refresh has a short limit of its own, because the other refreshes of the
 * graph wait behind it, among them the look-up of an unknown author.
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
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';

import { rememberBounded } from './bounded-map.js';
import { throwIfOperationAborted } from './bounded-operation.js';
import { hasActiveApprovedMemberDelegation } from './context-graph-member-proof.js';
import { DELEGATION_SUBJECT_PREDICATES, memberDelegationPrefix } from './curator-meta-member-list.js';
import { stripLiteral } from './dkg-agent-utils.js';
import { FORMER_MEMBER_PREDICATES } from './member-readmission.js';
import { forgetLogMessages, isNewLogMessage } from './internal/repeated-log-messages.js';
import { showsOwnerPeer, type OwnerPeerHost } from './private-graph-owner-peer.js';
import { RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1 } from './private-roster-version.js';

/** Set by the caller of a refresh before a share. */
export interface CuratorMetaBeforeShare {
  /** Called as the request to the connected owner starts, unless it waited here for most of its time. */
  onReached(): void;
  /** Called with the owner's answer, before anything is written: whether it is stored. */
  onAnswer(isTaken: boolean): void;
}

/**
 * The most time such a refresh spends on reaching the owner and reading its
 * answer. The look-up of an unknown author has 8 s in all
 * (`swm-write-gate-refresh.ts`) and must still get its turn after it.
 */
export const BEFORE_SHARE_REQUEST_LIMIT_MS = 5_000;
const WARNED_MEMBERS_MAX = 1_024;
const REGISTRATION_CLAIMS: readonly string[] = [
  `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`,
  `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainHash`,
];
/** The root rows that decide how a share travels, and under whose authority. */
const DEFINITION_PREDICATES: readonly string[] = [
  DKG_ONTOLOGY.DKG_ACCESS_POLICY,
  DKG_ONTOLOGY.DKG_CREATOR,
  DKG_ONTOLOGY.DKG_CURATOR,
  DKG_ONTOLOGY.DKG_PUBLISH_POLICY,
  DKG_ONTOLOGY.DKG_PUBLISH_AUTHORITY_ACCOUNT_ID,
  DKG_ONTOLOGY.DKG_REGISTRATION_STATUS,
  ...REGISTRATION_CLAIMS,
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

/**
 * What `read` brings from a peer that has shown that it is the owner's node.
 * Undefined, and the reading ends, once the peer has not. Both run at the same
 * time, so that the question costs a share nothing beside a slower answer.
 */
export async function readFromOwnerPeer<T>(
  host: object, contextGraphId: string, peerId: string, ctx: OperationContext,
  read: (signal: AbortSignal) => Promise<T>, signal: AbortSignal | undefined,
): Promise<T | undefined> {
  const end = new AbortController();
  const both = signal === undefined ? end.signal : AbortSignal.any([signal, end.signal]);
  const reading = read(both);
  reading.catch(() => undefined);
  if (await showsOwnerPeer(host as OwnerPeerHost, contextGraphId, peerId, both)) return reading;
  throwIfOperationAborted(signal);
  end.abort(new Error('the peer has not shown that it is a node of the owner'));
  const agent = host as BeforeShareAgent;
  const message = `The list of "${contextGraphId}" stays as it is before a share: the peer ${peerId.slice(-8)} has not shown `
    + 'that it is a node of the graph\'s owner. A node of the owner with an older version can\'t show it';
  if (isNewLogMessage(agent, `list before a share ${contextGraphId}`, message)) agent.log.info(ctx, message);
  return undefined;
}

/** What this needs of the agent, some of which is protected there. */
interface BeforeShareAgent {
  readonly peerId: string;
  readonly store: TripleStore;
  readonly localAgents?: ReadonlyMap<string, unknown>;
  /** The agent whose approval by the owner lets this node share into a graph. */
  readonly localApprovedAgentByCG?: ReadonlyMap<string, string>;
  readonly log: { warn(ctx: OperationContext, message: string): void; info(ctx: OperationContext, message: string): void };
  /** Never throws, and keeps its own pauses between two fetches. */
  ensureAgentsInOnDemandPhonebook?(wallets: readonly string[]): Promise<unknown>;
}

const rowKey = (quad: Quad): string => JSON.stringify([quad.subject, quad.predicate, quad.object]);
const valueOf = (quad: Quad): string => stripLiteral(quad.object).trim();
const agentOf = (quad: Quad): string => valueOf(quad).toLowerCase();
const isSameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...a].every((value) => b.has(value));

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

const warnedMembersByAgent = new WeakMap<object, Map<string, true>>();

/** One warning per graph and member, and the keys asked for in the background. */
function askForKeys(agent: BeforeShareAgent, contextGraphId: string, members: readonly string[], ctx: OperationContext): void {
  let warned = warnedMembersByAgent.get(agent);
  if (warned === undefined) warnedMembersByAgent.set(agent, warned = new Map());
  for (const member of members) {
    const key = `${contextGraphId}\0${member}`;
    if (warned.has(key)) continue;
    rememberBounded(warned, key, true, WARNED_MEMBERS_MAX);
    agent.log.warn(
      ctx,
      `The owner of "${contextGraphId}" lists the new member ${member}, but this node has no usable encryption key `
      + 'for it yet. Shares go to the members this node has on its list until the key is here',
    );
  }
  void agent.ensureAgentsInOnDemandPhonebook?.(members).catch(() => undefined);
}

/**
 * Whether the owner's answer is to be stored: it changes something, and no
 * share fails because of it. Throws when the held rows can't be read.
 * `answer` has the rows that this node would store, and `takenBack` the members
 * whose removal, if this node holds one, ends with an invitation in the answer.
 */
export async function isAnswerTakenBeforeShare(
  host: object, contextGraphId: string, answer: readonly Quad[], takenBack: ReadonlySet<string>, ctx: OperationContext,
): Promise<boolean> {
  const agent = host as BeforeShareAgent;
  const root = contextGraphDataGraphUri(contextGraphId);
  const rootRows = (rows: readonly Quad[], ...predicates: readonly string[]) =>
    rows.filter((quad) => quad.subject === root && predicates.includes(quad.predicate));
  const removedIn = (rows: readonly Quad[]) => new Set(rootRows(rows, DKG_ONTOLOGY.DKG_REVOKED_AGENT).map(agentOf));
  const membersIn = (rows: readonly Quad[]) => {
    const removed = removedIn(rows);
    return new Set(rootRows(rows, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT)
      .map(agentOf).filter((member) => !removed.has(member)));
  };
  const peersIn = (rows: readonly Quad[]) => new Set(rootRows(rows, DKG_ONTOLOGY.DKG_ALLOWED_PEER).map(valueOf));
  const definitionIn = (rows: readonly Quad[]) => new Set(rootRows(rows, ...DEFINITION_PREDICATES)
    .map((quad) => JSON.stringify([quad.predicate, agentOf(quad)])));
  const rosterVersionIn = (rows: readonly Quad[]) => rootRows(rows, RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1)
    .map(valueOf).filter((value) => /^[0-9]+$/u.test(value)).map(BigInt)
    .reduce((newest, version) => (version > newest ? version : newest), 0n);

  const held = await readHeldRows(agent.store, contextGraphId);
  // Every refresh keeps what this node holds about removed members, also what the answer doesn't name.
  const after = [...answer, ...rootRows(held, ...FORMER_MEMBER_PREDICATES)
    .filter((quad) => !takenBack.has(agentOf(quad).slice(0, 42)))];
  const subject = `list before a share ${contextGraphId}`;
  if (takenBack.size === 0 && isSameSet(new Set(after.map(rowKey)), new Set(held.map(rowKey)))) {
    forgetLogMessages(agent, subject);
    return false;
  }

  const leave = (reason: string): false => {
    const message = `The list of "${contextGraphId}" stays as it is before a share: in the owner's answer, ${reason}`;
    if (isNewLogMessage(agent, subject, message)) agent.log.info(ctx, message);
    return false;
  };
  if (!isSameSet(definitionIn(held), definitionIn(answer)) || rootRows(answer, ...REGISTRATION_CLAIMS).length > 0) {
    return leave('the definition of the graph or its registration on the chain is a new one');
  }

  const heldMembers = membersIn(held);
  const members = membersIn(after);
  const removed = removedIn(answer);
  const isLocal = (member: string) => [...agent.localAgents?.keys() ?? []].some((address) => address.toLowerCase() === member);
  for (const member of heldMembers) {
    if (members.has(member)) continue;
    if (!removed.has(member)) return leave(`the member ${member} is missing without a removal`);
    if (isLocal(member)) return leave(`this node's own member ${member} is removed`);
  }
  const approved = agent.localApprovedAgentByCG?.get(contextGraphId);
  if (approved !== undefined && !hasActiveApprovedMemberDelegation(
    contextGraphId, after, { approvedAgentAddress: approved, expectedDelegateePeerId: agent.peerId },
  )) return leave('this node no longer has the approval it shares under');

  const version = rosterVersionIn(answer);
  const heldVersion = rosterVersionIn(held);
  // An owner that writes no versions has none here either.
  if (version < heldVersion || (version === heldVersion && version > 0n && !isSameSet(heldMembers, members))) {
    return leave('the version of the roster has not risen with its members');
  }

  const peers = peersIn(answer);
  const heldPeers = peersIn(held);
  if (peers.size > 0 && !isSameSet(peers, heldPeers)) {
    // A joined node may share only while its own peer is among the allowed ones.
    if (!peers.has(agent.peerId) && (heldPeers.size === 0 || heldPeers.has(agent.peerId))) {
      return leave('the allowed peers leave out this node');
    }
    for (const member of members) {
      if (heldMembers.has(member) && !(await hasUsableKey(agent.store, member, peers))
        && await hasUsableKey(agent.store, member, heldPeers)) {
        return leave(`the allowed peers leave out the member ${member}`);
      }
    }
  }

  const waiting: string[] = [];
  for (const member of members) {
    if (!heldMembers.has(member) && !(await hasUsableKey(agent.store, member, peers))) waiting.push(member);
  }
  if (waiting.length > 0) askForKeys(agent, contextGraphId, waiting, ctx);
  else forgetLogMessages(agent, subject);
  return waiting.length === 0;
}
