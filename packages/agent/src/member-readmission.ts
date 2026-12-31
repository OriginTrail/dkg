// SPDX-License-Identifier: Apache-2.0

/**
 * The members removed from a context graph, and those of them invited again.
 *
 * A removal is a row in the graph's root `_meta`. Nodes pass it on to each
 * other, so it can come back long after the curator invited the member again.
 * The curator's node therefore states when it removed a member and when it took
 * one back, and the later of the two counts. Only a list from the curator takes
 * a member back. A node keeps that time in a graph of its own, and leaves out
 * what it still receives of the older removal.
 *
 * A removal and its time are two rows, and a node with an earlier version can
 * lose one of them and pass on the other. As long as a node knows of no
 * readmission the removal counts by itself. After one its time decides, and a
 * removal without a usable time counts only on a newer list of the curator. A
 * time without its removal is what an earlier version leaves when it takes the
 * member back. It counts only if the removal can be on another page.
 *
 * An invitation appears in the root `_meta` in one step with the end of the
 * removal. Another node that got both would take the removal for a later one
 * without a time, and keep it.
 *
 * The clocks of two nodes can differ, and one can be set back. A time too far
 * ahead of a node's clock does not count there yet. The curator's node therefore
 * states the present time, and also one right after each time that its removal
 * or invitation follows.
 *
 * The sync stores a graph's metadata only once all of it has arrived. Should the
 * curator's list still come in parts, a removal can be missing on each of them.
 * The list's version comes after these rows, so a page without it takes nobody
 * back. A page that starts with a removal or after them can have the version: a
 * node that knows a readmission leaves it out, so that a later removal without a
 * time is still news on the complete list. In both cases the node asks the
 * curator for that list.
 */

import { ethers } from 'ethers';
import { assertSafeIri, contextGraphDataGraphUri, contextGraphMetaGraphUri, DKG_ONTOLOGY } from '@origintrail-official/dkg-core';
import { tryUpdateWithTouchedGraphs, type Quad, type QueryResult, type TripleStore } from '@origintrail-official/dkg-storage';
import { strip, stripLiteral } from './dkg-agent-utils.js';
import { newestStatedGeneration, RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1 } from './private-roster-version.js';

const REVOKED_AGENT_AT = 'https://dkg.network/ontology#revokedAgentAt';
const READMITTED_AGENT_AT = 'https://dkg.network/ontology#readmittedAgentAt';

/** The root `_meta` predicates about removed members. Their rows admit nobody. */
export const FORMER_MEMBER_PREDICATES: ReadonlySet<string> = new Set([
  DKG_ONTOLOGY.DKG_REVOKED_AGENT, REVOKED_AGENT_AT, READMITTED_AGENT_AT,
]);

/** The readmissions this node made as the curator or took from the curator's list. No row from a peer goes here. */
const READMISSIONS_GRAPH = 'urn:dkg:local:member-readmissions';

/** A time further ahead of this node's clock does not count until the clock comes closer. */
const MAX_CLOCK_LEAD_MS = 5 * 60 * 1_000;
/** What lies a hundred years ahead is no time at all. So there is always room for a later one. */
const MAX_AHEAD_MS = 100 * 365 * 24 * 60 * 60 * 1_000;

/** A time as it is stored, `"<address> <milliseconds>"`: of one member, the later time is also the greater string. */
const timeTerm = (member: string, atMs: number): string => `"${member} ${atMs}"`;
/** The member's lowercased address and the time, if the term is one. */
const readTime = (term: string): { member: string; atMs: number } | undefined => {
  const [, member, at] = /^(0x[0-9a-f]{40}) ([0-9]{13})$/u.exec(stripLiteral(term)) ?? [];
  return member === undefined || Number(at) > Date.now() + MAX_AHEAD_MS ? undefined : { member, atMs: Number(at) };
};

type Row = Pick<Quad, 'predicate' | 'object'>;
/** A row that states a time. */
interface TimedRow<R extends Row = Row> { readonly row: R; readonly atMs: number }

/** The rows about one member: the removals, and the times of removals and readmissions. */
interface MemberRows<R extends Row = Row> {
  readonly removals: R[];
  readonly removedAt: TimedRow<R>[];
  readonly readmittedAt: TimedRow<R>[];
}

const noRows = <R extends Row>(): MemberRows<R> => ({ removals: [], removedAt: [], readmittedAt: [] });
/** The last of these times, or 0. */
const latest = (times: readonly TimedRow[]): number => times.reduce((last, { atMs }) => Math.max(last, atMs), 0);

/** The rows about removed members by the member's lowercased address, and the times that can't be read. */
function rowsByMember<R extends Row>(rows: readonly R[]): { readonly members: Map<string, MemberRows<R>>; readonly unreadable: R[] } {
  const members = new Map<string, MemberRows<R>>();
  const unreadable: R[] = [];
  const rowsAbout = (member: string): MemberRows<R> => {
    const about = members.get(member) ?? noRows<R>();
    members.set(member, about);
    return about;
  };
  for (const row of rows) {
    if (row.predicate === DKG_ONTOLOGY.DKG_REVOKED_AGENT) rowsAbout(stripLiteral(row.object).toLowerCase()).removals.push(row);
    if (row.predicate !== REVOKED_AGENT_AT && row.predicate !== READMITTED_AGENT_AT) continue;
    const time = readTime(row.object);
    if (time === undefined) unreadable.push(row);
    else rowsAbout(time.member)[row.predicate === REVOKED_AGENT_AT ? 'removedAt' : 'readmittedAt'].push({ row, atMs: time.atMs });
  }
  return { members, unreadable };
}

function timeRow(contextGraphId: string, predicate: string, member: string, atMs: number, graph = contextGraphMetaGraphUri(contextGraphId)): Quad {
  return { subject: contextGraphDataGraphUri(contextGraphId), predicate, object: timeTerm(member, atMs), graph };
}

function removalRow(contextGraphId: string, agentAddress: string): Quad {
  return {
    subject: contextGraphDataGraphUri(contextGraphId), predicate: DKG_ONTOLOGY.DKG_REVOKED_AGENT,
    object: `"${agentAddress}"`, graph: contextGraphMetaGraphUri(contextGraphId),
  };
}

const rowsIn = (result: QueryResult): Row[] => result.type !== 'bindings' ? []
  : result.bindings.map((row) => ({ predicate: strip(row['predicate'] ?? ''), object: row['object'] ?? '' }));

/** What this node holds: the removals in the graph's root `_meta`, and the readmissions it knows itself. */
async function heldRows(store: TripleStore, contextGraphId: string): Promise<Row[]> {
  const root = assertSafeIri(contextGraphDataGraphUri(contextGraphId));
  return rowsIn(await store.query(`SELECT ?predicate ?object WHERE {
    { GRAPH <${assertSafeIri(contextGraphMetaGraphUri(contextGraphId))}> { <${root}> ?predicate ?object }
      VALUES ?predicate { <${DKG_ONTOLOGY.DKG_REVOKED_AGENT}> <${REVOKED_AGENT_AT}> <${RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1}> } }
    UNION
    { GRAPH <${READMISSIONS_GRAPH}> { <${root}> ?predicate ?object } VALUES ?predicate { <${READMITTED_AGENT_AT}> } }
  }`, { source: 'agent.contextGraph.formerMembers' }));
}

/** What this node holds about one member: a removal, and every time, whether it counts yet or not. */
async function heldAbout(store: TripleStore, contextGraphId: string, member: string): Promise<MemberRows> {
  const rowsAboutIt = `{ <${assertSafeIri(contextGraphDataGraphUri(contextGraphId))}> ?predicate ?object }
      VALUES ?predicate { ${[...FORMER_MEMBER_PREDICATES].map((predicate) => `<${predicate}>`).join(' ')} }
      FILTER(STRSTARTS(LCASE(STR(?object)), "${member}"))`;
  const rows = rowsIn(await store.query(`SELECT ?predicate ?object WHERE {
    { GRAPH <${assertSafeIri(contextGraphMetaGraphUri(contextGraphId))}> ${rowsAboutIt} }
    UNION
    { GRAPH <${READMISSIONS_GRAPH}> ${rowsAboutIt} }
  }`, { source: 'agent.contextGraph.formerMembers' }));
  return rowsByMember(rows).members.get(member) ?? noRows();
}

/**
 * The times of a removal or an invitation made now, the latest last: the present
 * one, and one right after each earlier one. The clocks of two nodes can differ,
 * so the node that compares them decides which of them count yet. Of the earlier
 * ones within a minute the last is enough.
 */
function timesAfter(earlier: readonly TimedRow[]): number[] {
  const last: number[] = [];
  for (const { atMs } of [...earlier].sort((a, b) => b.atMs - a.atMs)) {
    if (last.length === 0 || last.at(-1)! - atMs > 60_000) last.push(atMs);
  }
  return [...new Set([Date.now(), ...last.map((atMs) => atMs + 1)])].sort((a, b) => a - b);
}

/** A readmission that this node knows can lie ahead, for example after its clock was set back. */
const isAhead = ({ atMs }: TimedRow): boolean => atMs >= Date.now();

/** The rows with which the curator's node removes a member now. */
export async function removalRows(store: TripleStore, contextGraphId: string, agentAddress: string): Promise<Quad[]> {
  const member = ethers.getAddress(agentAddress).toLowerCase();
  const { readmittedAt } = await heldAbout(store, contextGraphId, member);
  return [
    removalRow(contextGraphId, agentAddress),
    ...timesAfter(readmittedAt.filter(isAhead)).map((atMs) => timeRow(contextGraphId, REVOKED_AGENT_AT, member, atMs)),
  ];
}

/** When a member is taken back. */
export interface Readmission {
  /** The time that this node goes by. */
  readonly atMs: number;
  /** The times that it states to the other nodes. */
  readonly statedAtMs: readonly number[];
}

/** The members to take back, by lowercased address. For {@link applyReadmissions}. */
export type Readmissions = ReadonlyMap<string, Readmission>;

/**
 * The readmission with an invitation that the curator makes now. None for an
 * agent without a removal here. With the time right after the removal it counts
 * on the other nodes also while this node's clock is ahead of theirs.
 */
export async function prepareReadmission(store: TripleStore, contextGraphId: string, agentAddress: string): Promise<Readmissions> {
  const member = ethers.getAddress(agentAddress).toLowerCase();
  const { removals, removedAt, readmittedAt } = await heldAbout(store, contextGraphId, member);
  if (removals.length === 0) return new Map();
  const statedAtMs = timesAfter([...removedAt, ...readmittedAt.filter(isAhead)]);
  return new Map([[member, { atMs: statedAtMs.at(-1)!, statedAtMs }]]);
}

/** Who states the rows: the curator with its complete list, a node of the curator with a page, or another node. */
export type FormerMemberSource = 'curator-list' | 'curator-page' | 'other-node';

/** What is left to do once the rows are stored. */
export interface PendingReadmissions {
  /** The curator's readmissions that this node still has to take in. */
  readonly readmitted: Readmissions;
  /** The removals that count, with their time. One without a time is here only when another node states it, with 0. */
  readonly reported: ReadonlyMap<string, number>;
}

/** What a peer's rows about removed members change on this node. */
export interface FormerMembersJudgement {
  /** The rows to leave out for now or for good. An invitation that takes a member back is stored with {@link pending}. */
  readonly outdated: ReadonlySet<Quad>;
  /** The rows to store with the others. */
  readonly added: readonly Quad[];
  /** For {@link settleFormerMembers}, if anything is left to do. */
  readonly pending?: PendingReadmissions;
  /** Whether only the curator's complete list can tell what counts for one of the members. */
  readonly askCurator: boolean;
}

/** What the rows of a page or list can decide, whichever member they are about. */
interface Authority {
  readonly nowMs: number;
  readonly isFromCurator: boolean;
  /** The curator's page lacks the list's version, so rows can be missing, and it takes nobody back. */
  readonly isIncomplete: boolean;
  /** The page starts before the removals. A time without its removal then means that the removal has ended. */
  readonly startsBeforeRemovals: boolean;
  /** It is newer than the list held here, so a removal on it counts without a time. */
  readonly isNewer: boolean;
}

/** What the rows about one member change here: its part of a {@link FormerMembersJudgement}. */
interface MemberPlan {
  readonly outdated: readonly Quad[];
  readonly added: readonly Quad[];
  readonly readmitted?: Readmission;
  readonly reportedAtMs?: number;
  readonly asksCurator: boolean;
}

/**
 * The last time that counts yet. A readmission that this node knows counts in
 * any case. One that lies ahead means that a clock was set back since, so the
 * limit follows it. It also follows each one that the curator states within it.
 */
function clockLimit(held: MemberRows, stated: MemberRows, { nowMs, isFromCurator }: Authority): number {
  let limitMs = Math.max(nowMs, latest(held.readmittedAt)) + MAX_CLOCK_LEAD_MS;
  for (const { atMs } of isFromCurator ? [...stated.readmittedAt].sort((a, b) => a.atMs - b.atMs) : []) {
    if (atMs <= limitMs) limitMs = Math.max(limitMs, atMs + MAX_CLOCK_LEAD_MS);
  }
  return limitMs;
}

/** Decide for one member between the last removal and the last readmission. */
function judgeMember(contextGraphId: string, member: string, held: MemberRows, stated: MemberRows<Quad>, list: Authority): MemberPlan {
  const limitMs = clockLimit(held, stated, list);
  const counts = ({ atMs }: TimedRow): boolean => atMs <= limitMs;
  const [isHeld, isStated] = [held.removals.length > 0, stated.removals.length > 0];
  // The peer's node has ended the removals up to this time, but left their times, as an earlier version does.
  const endedUntil = list.startsBeforeRemovals && !isStated ? latest(stated.removedAt) : 0;
  const statedRemovedAt = latest(stated.removedAt.filter((time) => counts(time) && time.atMs > endedUntil));
  const heldRemovedAt = latest(held.removedAt.filter((time) => counts(time) && (isHeld || time.atMs > endedUntil)));
  const lastRemovedAt = Math.max(heldRemovedAt, statedRemovedAt);
  const [knownAt, invitedAt] = [latest(held.readmittedAt), latest(stated.readmittedAt.filter(counts))];
  const lastReadmittedAt = Math.max(knownAt, invitedAt);
  // A node with an earlier version removes a member without a time, and leaves older times in place. Others lie too far ahead.
  const lacksTime = isStated && (statedRemovedAt === 0 || statedRemovedAt < invitedAt || !stated.removedAt.every(counts));
  // On the curator's newer list the removal counts all the same, so it gets the time of the last readmission.
  const getsTime = lacksTime && list.isNewer && lastRemovedAt < lastReadmittedAt;
  const removedAt = getsTime ? lastReadmittedAt : lastRemovedAt;
  // A readmission that is news here, or whose removal is still here because a run ended early.
  const isOpen = invitedAt > knownAt || (isHeld && lastRemovedAt < invitedAt);
  const isAccepted = isOpen && list.isFromCurator && !list.isIncomplete && !lacksTime;
  const readmittedAt = isAccepted ? lastReadmittedAt : knownAt;
  const isRemoved = removedAt >= readmittedAt;

  const isOutdated = (time: TimedRow): boolean => time.atMs <= endedUntil
    || (list.isFromCurator ? !isRemoved : !counts(time) || time.atMs < readmittedAt);
  // Only the curator's invitations are stored. One that is still open waits for the update that ends the removal.
  const isLeftOut = !list.isFromCurator || isOpen;
  // The time came alone, or the removal was left out with an earlier page.
  const lacksRemoval = isRemoved && readmittedAt > 0 && !isHeld && !isStated;
  return {
    outdated: [
      ...(isRemoved ? [] : stated.removals),
      ...[...stated.removedAt.filter(isOutdated), ...(isLeftOut ? stated.readmittedAt : [])].map(({ row }) => row),
    ],
    added: [
      ...(lacksRemoval ? [removalRow(contextGraphId, ethers.getAddress(member))] : []),
      ...(getsTime ? [timeRow(contextGraphId, REVOKED_AGENT_AT, member, removedAt)] : []),
    ],
    readmitted: isAccepted ? { atMs: readmittedAt, statedAtMs: stated.readmittedAt.map(({ atMs }) => atMs) } : undefined,
    reportedAtMs: isRemoved && (isStated || statedRemovedAt > 0) && (removedAt > 0 || !list.isFromCurator) ? removedAt : undefined,
    asksCurator: list.isIncomplete && (isOpen || (!isRemoved && lacksTime)),
  };
}

/** Compare what a peer's rows say about removed members with what this node knows. Nothing is stored here. */
export async function judgeFormerMembers(
  store: TripleStore, contextGraphId: string, rows: readonly Quad[], source: FormerMemberSource,
): Promise<FormerMembersJudgement> {
  const [root, graph] = [contextGraphDataGraphUri(contextGraphId), contextGraphMetaGraphUri(contextGraphId)];
  const rootRows = rows.filter((row) => row.subject === root && row.graph === graph);
  const { members, unreadable } = rowsByMember(rootRows);
  // Rows come in the order of their predicates, so a page with a time has its removal too if it starts before the removals.
  const startsBeforeRemovals = rootRows.some(({ predicate }) => predicate < DKG_ONTOLOGY.DKG_REVOKED_AGENT);
  const versions = rootRows.filter(({ predicate }) => predicate === RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1);
  const mayLackRemovals = source === 'curator-page' && versions.length > 0 && !startsBeforeRemovals;
  if (members.size === 0 && !mayLackRemovals) return { outdated: new Set(unreadable), added: [], askCurator: false };

  const here = await heldRows(store, contextGraphId);
  const held = rowsByMember(here).members;
  // On a node that knows a readmission, the version then waits for the complete list. On others each removal counts anyway.
  const isEarly = mayLackRemovals && here.some(({ predicate }) => predicate === READMITTED_AGENT_AT);
  const outdated = new Set([...unreadable, ...(isEarly ? versions : [])]);
  let askCurator = isEarly;
  const [heldVersion, statedVersion] = [newestStatedGeneration(here), newestStatedGeneration(rootRows)];
  const isFromCurator = source !== 'other-node';
  const isIncomplete = source === 'curator-page' && statedVersion === undefined;
  const list: Authority = {
    nowMs: Date.now(), isFromCurator, isIncomplete, startsBeforeRemovals,
    isNewer: isFromCurator && !isIncomplete
      && (statedVersion === undefined || heldVersion === undefined || statedVersion > heldVersion),
  };

  const added: Quad[] = [];
  const readmitted = new Map<string, Readmission>();
  const reported = new Map<string, number>();
  for (const [member, stated] of members) {
    const plan = judgeMember(contextGraphId, member, held.get(member) ?? noRows(), stated, list);
    for (const row of plan.outdated) outdated.add(row);
    added.push(...plan.added);
    if (plan.readmitted !== undefined) readmitted.set(member, plan.readmitted);
    if (plan.reportedAtMs !== undefined) reported.set(member, plan.reportedAtMs);
    askCurator ||= plan.asksCurator;
  }
  return { outdated, added, pending: readmitted.size + reported.size > 0 ? { readmitted, reported } : undefined, askCurator };
}

/** Once the rows are stored: take back each member whose readmission this node now knows to be later than the removal. */
export async function settleFormerMembers(
  store: TripleStore, contextGraphId: string, { readmitted, reported }: PendingReadmissions,
): Promise<void> {
  const takenBack = new Map(readmitted);
  if (reported.size > 0) {
    // A readmission that this node learned of while the rows were being stored has not found them.
    const known = rowsByMember(await heldRows(store, contextGraphId)).members;
    for (const [member, removedAt] of reported) {
      const atMs = latest(known.get(member)?.readmittedAt ?? []);
      if (atMs > removedAt) takenBack.set(member, { atMs, statedAtMs: [] });
    }
  }
  await applyReadmissions(store, contextGraphId, takenBack);
}

/**
 * Keep each readmission, then state it and take the member's removal out. One
 * update does both, so nobody gets to see the two side by side, and a later
 * removal stays.
 */
export async function applyReadmissions(store: TripleStore, contextGraphId: string, readmissions: Readmissions): Promise<void> {
  if (readmissions.size === 0) return;
  await store.insert([...readmissions].map(([member, { atMs }]) => timeRow(contextGraphId, READMITTED_AGENT_AT, member, atMs, READMISSIONS_GRAPH)));
  const root = assertSafeIri(contextGraphDataGraphUri(contextGraphId));
  const graph = assertSafeIri(contextGraphMetaGraphUri(contextGraphId));
  for (const [member, { atMs, statedAtMs }] of readmissions) {
    const updated = await tryUpdateWithTouchedGraphs(store, `
      DELETE { GRAPH <${graph}> { <${root}> ?predicate ?row } }
      INSERT { GRAPH <${graph}> { ${statedAtMs.map((stated) => `<${root}> <${READMITTED_AGENT_AT}> ${timeTerm(member, stated)} .`).join(' ')} } }
      WHERE {
        { SELECT (COUNT(?later) AS ?laterRemovals) WHERE {
          GRAPH <${graph}> { <${root}> <${REVOKED_AGENT_AT}> ?later }
          FILTER(STR(?later) >= ${timeTerm(member, atMs)} && STR(?later) <= ${timeTerm(member, Math.max(Date.now(), atMs) + MAX_CLOCK_LEAD_MS)})
        } }
        FILTER(?laterRemovals = 0)
        OPTIONAL {
          GRAPH <${graph}> { <${root}> ?predicate ?row }
          VALUES ?predicate { <${DKG_ONTOLOGY.DKG_REVOKED_AGENT}> <${REVOKED_AGENT_AT}> }
          FILTER(LCASE(STR(?row)) = "${member}" || STRSTARTS(STR(?row), "${member} "))
        }
      }
    `, [graph], { source: 'agent.contextGraph.readmitMember', writtenGraphs: [graph] });
    if (!updated) throw new Error('Taking back a removed member requires atomic SPARQL UPDATE support');
  }
}
