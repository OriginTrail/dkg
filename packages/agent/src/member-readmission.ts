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
 * readmission the removal counts by itself. After one its time decides, and
 * brings the removal with it. A removal without a usable time then counts only
 * on a newer list of the curator.
 *
 * The clocks of two nodes can differ, and one can be set back. A time too far
 * ahead of a node's clock does not count there yet. The curator's node therefore
 * states the present time, and also one right after each time that its removal
 * or invitation follows.
 *
 * The sync stores a graph's metadata only once all of it has arrived. The list's
 * version comes after these rows. Should a page of the curator lack it although
 * the list has one, the page takes nobody back, and the node asks the curator
 * for its complete list.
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
/** The last time that has 13 digits. */
const LAST_MS = 9_999_999_999_999;

type Row = Pick<Quad, 'predicate' | 'object'>;
interface MemberTime { readonly member: string; readonly atMs: number }

/** `<address> <milliseconds>`: of one member, the later time is also the greater string. */
function timeRow(contextGraphId: string, predicate: string, member: string, atMs: number, graph = contextGraphMetaGraphUri(contextGraphId)): Quad {
  return { subject: contextGraphDataGraphUri(contextGraphId), predicate, object: `"${member} ${atMs}"`, graph };
}

function timeIn(object: string): MemberTime | undefined {
  const [, member, at] = /^(0x[0-9a-f]{40}) ([0-9]{13})$/u.exec(stripLiteral(object)) ?? [];
  return member === undefined ? undefined : { member, atMs: Number(at) };
}

const memberIn = (object: string): string => stripLiteral(object).toLowerCase();

/** The times with this predicate, the latest last. */
function timesIn(rows: readonly Row[], predicate: string): MemberTime[] {
  return rows.flatMap((row) => (row.predicate === predicate ? timeIn(row.object) : undefined) ?? []).sort((a, b) => a.atMs - b.atMs);
}

/** The last of these times for each member. */
const lastTimes = (times: readonly MemberTime[]): Map<string, number> => new Map(times.map(({ member, atMs }) => [member, atMs]));

interface FormerMembers {
  /** The lowercased addresses with a removal, and those with a removal's time that does not count yet. */
  readonly removed: ReadonlySet<string>;
  readonly removedAhead: ReadonlySet<string>;
  /** For each address, the latest of its times that count. */
  readonly removedAt: ReadonlyMap<string, number>;
  readonly readmittedAt: ReadonlyMap<string, number>;
  readonly listVersion: bigint | undefined;
}

function formerMembersIn(rows: readonly Row[], counts: (time: MemberTime) => boolean): FormerMembers {
  const removals = timesIn(rows, REVOKED_AGENT_AT);
  return {
    removed: new Set(rows.filter(({ predicate }) => predicate === DKG_ONTOLOGY.DKG_REVOKED_AGENT).map(({ object }) => memberIn(object))),
    removedAhead: new Set(removals.filter((time) => !counts(time)).map(({ member }) => member)),
    removedAt: lastTimes(removals.filter(counts)),
    readmittedAt: lastTimes(timesIn(rows, READMITTED_AGENT_AT).filter(counts)),
    listVersion: newestStatedGeneration(rows),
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
async function heldAbout(store: TripleStore, contextGraphId: string, member: string) {
  const rowsAboutIt = `{ <${assertSafeIri(contextGraphDataGraphUri(contextGraphId))}> ?predicate ?object }
      VALUES ?predicate { ${[...FORMER_MEMBER_PREDICATES].map((predicate) => `<${predicate}>`).join(' ')} }
      FILTER(STRSTARTS(LCASE(STR(?object)), "${member}"))`;
  const rows = rowsIn(await store.query(`SELECT ?predicate ?object WHERE {
    { GRAPH <${assertSafeIri(contextGraphMetaGraphUri(contextGraphId))}> ${rowsAboutIt} }
    UNION
    { GRAPH <${READMISSIONS_GRAPH}> ${rowsAboutIt} }
  }`, { source: 'agent.contextGraph.formerMembers' }));
  return {
    hasRemoval: rows.some(({ predicate }) => predicate === DKG_ONTOLOGY.DKG_REVOKED_AGENT),
    removedAt: timesIn(rows, REVOKED_AGENT_AT).map(({ atMs }) => atMs),
    readmittedAt: timesIn(rows, READMITTED_AGENT_AT).map(({ atMs }) => atMs),
  };
}

function removalRow(contextGraphId: string, agentAddress: string): Quad {
  return {
    subject: contextGraphDataGraphUri(contextGraphId), predicate: DKG_ONTOLOGY.DKG_REVOKED_AGENT,
    object: `"${agentAddress}"`, graph: contextGraphMetaGraphUri(contextGraphId),
  };
}

/**
 * The times of a removal or an invitation made now, the latest last: the present
 * one, and one right after each earlier one. The clocks of two nodes can differ,
 * so the node that compares them decides which of them count yet. Of the earlier
 * ones within a minute the last is enough.
 */
function timesAfter(earlier: readonly number[]): number[] {
  const last: number[] = [];
  for (const atMs of [...earlier].sort((a, b) => b - a)) {
    if (last.length === 0 || last.at(-1)! - atMs > 60_000) last.push(atMs);
  }
  return [...new Set([Date.now(), ...last.map((atMs) => Math.min(atMs + 1, LAST_MS))])].sort((a, b) => a - b);
}

/** A readmission that this node knows can lie ahead, for example after its clock was set back. */
const isAhead = (atMs: number): boolean => atMs >= Date.now();

/** The rows with which the curator's node removes a member now. */
export async function removalRows(store: TripleStore, contextGraphId: string, agentAddress: string): Promise<Quad[]> {
  const member = ethers.getAddress(agentAddress).toLowerCase();
  const { readmittedAt } = await heldAbout(store, contextGraphId, member);
  return [
    removalRow(contextGraphId, agentAddress),
    ...timesAfter(readmittedAt.filter(isAhead)).map((atMs) => timeRow(contextGraphId, REVOKED_AGENT_AT, member, atMs)),
  ];
}

/**
 * The times of an invitation that the curator makes now, the latest last. None
 * for an agent without a removal here. With the one right after the removal it
 * counts on the other nodes also while this node's clock is ahead of theirs.
 */
export async function readmissionTimes(store: TripleStore, contextGraphId: string, agentAddress: string): Promise<readonly number[]> {
  const { hasRemoval, removedAt, readmittedAt } = await heldAbout(store, contextGraphId, ethers.getAddress(agentAddress).toLowerCase());
  return hasRemoval ? timesAfter([...removedAt, ...readmittedAt.filter(isAhead)]) : [];
}

/** The row with which the curator's node tells the other nodes. */
export function readmissionRow(contextGraphId: string, agentAddress: string, atMs: number): Quad {
  return timeRow(contextGraphId, READMITTED_AGENT_AT, agentAddress.toLowerCase(), atMs);
}

/** Who states the rows: the curator with its complete list, a node of the curator with a page, or another node. */
export type FormerMemberSource = 'curator-list' | 'curator-page' | 'other-node';

/** What is left to do once the rows are stored. */
export interface PendingReadmissions {
  /** The curator's readmissions that this node still has to take in, with their time. */
  readonly readmitted: ReadonlyMap<string, number>;
  /** The removals that count, with their time. One without a time is here only when another node states it, with 0. */
  readonly reported: ReadonlyMap<string, number>;
}

/** What a peer's rows about removed members change on this node. */
export interface FormerMembersJudgement {
  /** The rows to leave out. */
  readonly outdated: ReadonlySet<Quad>;
  /** The rows to store with the others. */
  readonly added: readonly Quad[];
  /** For {@link settleFormerMembers}, if anything is left to do. */
  readonly pending?: PendingReadmissions;
  /** Whether only the curator's complete list can tell what counts for one of the members. */
  readonly askCurator: boolean;
}

/** What is known of one member, here or from a peer's rows. A time is 0 if there is none. */
interface MemberFacts {
  readonly hasRemoval: boolean;
  /** A removal has a time that does not count yet. */
  readonly isRemovedAhead: boolean;
  readonly removedAt: number;
  readonly readmittedAt: number;
}

function factsAbout(member: string, { removed, removedAhead, removedAt, readmittedAt }: FormerMembers): MemberFacts {
  return {
    hasRemoval: removed.has(member), isRemovedAhead: removedAhead.has(member),
    removedAt: removedAt.get(member) ?? 0, readmittedAt: readmittedAt.get(member) ?? 0,
  };
}

/** What the rows of a page or list can decide, whichever member they are about. */
interface Authority {
  readonly isFromCurator: boolean;
  /** The curator's page lacks the list's version, so rows can be missing. */
  readonly isIncomplete: boolean;
  /** Its invitations take members back. */
  readonly takesBack: boolean;
  /** It is newer than the list held here, so a removal on it counts without a time. */
  readonly isNewer: boolean;
}

/** Decide for one member between the last removal and the last readmission. */
function judgeMember(held: MemberFacts, stated: MemberFacts, list: Authority) {
  const lastRemovedAt = Math.max(held.removedAt, stated.removedAt);
  const lastReadmittedAt = Math.max(held.readmittedAt, stated.readmittedAt);
  // A node with an earlier version removes a member without a time, and leaves older times in place. Others lie too far ahead.
  const lacksTime = stated.hasRemoval
    && (stated.isRemovedAhead || stated.removedAt === 0 || stated.removedAt < stated.readmittedAt);
  // On the curator's newer list the removal counts all the same, so it gets the time of the last readmission.
  const getsTime = lacksTime && list.isNewer && lastRemovedAt < lastReadmittedAt;
  const removedAt = getsTime ? lastReadmittedAt : lastRemovedAt;
  // A readmission that is news here, or whose removal is still here because a run ended early.
  const isOpen = stated.readmittedAt > held.readmittedAt || (held.hasRemoval && lastRemovedAt < stated.readmittedAt);
  const isAccepted = isOpen && list.takesBack && !lacksTime;
  const readmittedAt = isAccepted ? lastReadmittedAt : held.readmittedAt;
  const isRemoved = removedAt >= readmittedAt;
  return {
    removedAt, readmittedAt, getsTime, isAccepted, isRemoved,
    // The time came alone, or the removal was left out with an earlier page.
    lacksRemoval: isRemoved && readmittedAt > 0 && !held.hasRemoval && !stated.hasRemoval,
    isReported: isRemoved && (stated.hasRemoval || stated.removedAt > 0) && (removedAt > 0 || !list.isFromCurator),
    asksCurator: list.isIncomplete && ((isOpen && !list.takesBack) || (!isRemoved && lacksTime)),
  };
}

/** Compare what a peer's rows say about removed members with what this node knows. Nothing is stored here. */
export async function judgeFormerMembers(
  store: TripleStore, contextGraphId: string, rows: readonly Quad[], source: FormerMemberSource,
): Promise<FormerMembersJudgement> {
  const [root, graph] = [contextGraphDataGraphUri(contextGraphId), contextGraphMetaGraphUri(contextGraphId)];
  const rootRows = rows.filter((row) => row.subject === root && row.graph === graph);
  if (!rootRows.some(({ predicate }) => FORMER_MEMBER_PREDICATES.has(predicate))) {
    return { outdated: new Set(), added: [], askCurator: false };
  }

  const here = await heldRows(store, contextGraphId);
  const isFromCurator = source !== 'other-node';
  // A readmission that this node knows counts in any case. One that lies ahead means that a clock was set back since, so
  // the limit follows it. It also follows each one that the curator states within the limit.
  const known = lastTimes(timesIn(here, READMITTED_AGENT_AT));
  const counts = ({ member, atMs }: MemberTime): boolean => atMs <= Math.max(Date.now(), known.get(member) ?? 0) + MAX_CLOCK_LEAD_MS;
  for (const time of isFromCurator ? timesIn(rootRows, READMITTED_AGENT_AT) : []) {
    if (counts(time)) known.set(time.member, Math.max(time.atMs, known.get(time.member) ?? 0));
  }
  const [held, stated] = [formerMembersIn(here, counts), formerMembersIn(rootRows, counts)];
  const isIncomplete = source === 'curator-page' && stated.listVersion === undefined;
  const list: Authority = {
    isFromCurator, isIncomplete,
    // A list that has no version at all is taken as it is.
    takesBack: isFromCurator && !(isIncomplete && held.listVersion !== undefined),
    isNewer: isFromCurator && !isIncomplete
      && (stated.listVersion === undefined || held.listVersion === undefined || stated.listVersion > held.listVersion),
  };
  const judged = new Map([...stated.removed, ...stated.removedAt.keys(), ...stated.readmittedAt.keys()]
    .map((member) => [member, judgeMember(factsAbout(member, held), factsAbout(member, stated), list)] as const));

  const added: Quad[] = [];
  const readmitted = new Map<string, number>();
  const reported = new Map<string, number>();
  for (const [member, { isAccepted, isReported, lacksRemoval, getsTime, removedAt, readmittedAt }] of judged) {
    if (isAccepted) readmitted.set(member, readmittedAt);
    if (isReported) reported.set(member, removedAt);
    if (lacksRemoval) added.push(removalRow(contextGraphId, ethers.getAddress(member)));
    if (getsTime) added.push(timeRow(contextGraphId, REVOKED_AGENT_AT, member, removedAt));
  }
  const isOutdated = ({ predicate, object }: Quad): boolean => {
    if (predicate === DKG_ONTOLOGY.DKG_REVOKED_AGENT) return !judged.get(memberIn(object))!.isRemoved;
    if (predicate === READMITTED_AGENT_AT) return !isFromCurator;
    if (predicate !== REVOKED_AGENT_AT) return false;
    const time = timeIn(object);
    if (time === undefined) return true;
    const member = judged.get(time.member);
    // The curator's nodes state their next time after all of these, so one that does not count yet is kept as well.
    return isFromCurator ? member?.isRemoved === false : !counts(time) || time.atMs < (member?.readmittedAt ?? 0);
  };
  return {
    outdated: new Set(rootRows.filter(isOutdated)), added,
    pending: readmitted.size + reported.size > 0 ? { readmitted, reported } : undefined,
    askCurator: [...judged.values()].some(({ asksCurator }) => asksCurator),
  };
}

/** Once the rows are stored: take back each member whose readmission this node now knows to be later than the removal. */
export async function settleFormerMembers(
  store: TripleStore, contextGraphId: string, { readmitted, reported }: PendingReadmissions,
): Promise<void> {
  const takenBack = new Map(readmitted);
  if (reported.size > 0) {
    // A readmission that this node learned of while the rows were being stored has not found them.
    const known = lastTimes(timesIn(await heldRows(store, contextGraphId), READMITTED_AGENT_AT));
    for (const [member, removedAt] of reported) {
      const atMs = known.get(member) ?? 0;
      if (atMs > removedAt) takenBack.set(member, atMs);
    }
  }
  await applyReadmissions(store, contextGraphId, takenBack);
}

/** Keep each readmission, then take the member's removal out. One update does it, so a later removal stays. */
export async function applyReadmissions(store: TripleStore, contextGraphId: string, readmitted: ReadonlyMap<string, number>): Promise<void> {
  if (readmitted.size === 0) return;
  await store.insert([...readmitted].map(([member, atMs]) => timeRow(contextGraphId, READMITTED_AGENT_AT, member, atMs, READMISSIONS_GRAPH)));
  const root = assertSafeIri(contextGraphDataGraphUri(contextGraphId));
  const graph = assertSafeIri(contextGraphMetaGraphUri(contextGraphId));
  for (const [member, atMs] of readmitted) {
    const updated = await tryUpdateWithTouchedGraphs(store, `
      DELETE { GRAPH <${graph}> { <${root}> ?predicate ?row } }
      WHERE {
        { SELECT (COUNT(?later) AS ?laterRemovals) WHERE {
          GRAPH <${graph}> { <${root}> <${REVOKED_AGENT_AT}> ?later }
          FILTER(STR(?later) >= "${member} ${atMs}" && STR(?later) <= "${member} ${Math.max(Date.now(), atMs) + MAX_CLOCK_LEAD_MS}")
        } }
        FILTER(?laterRemovals = 0)
        GRAPH <${graph}> { <${root}> ?predicate ?row }
        VALUES ?predicate { <${DKG_ONTOLOGY.DKG_REVOKED_AGENT}> <${REVOKED_AGENT_AT}> }
        FILTER(LCASE(STR(?row)) = "${member}" || STRSTARTS(STR(?row), "${member} "))
      }
    `, [graph], { source: 'agent.contextGraph.readmitMember', writtenGraphs: [graph] });
    if (!updated) throw new Error('Taking back a removed member requires atomic SPARQL UPDATE support');
  }
}
