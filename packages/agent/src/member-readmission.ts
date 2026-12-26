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
 * brings the removal with it.
 *
 * The sync stores a graph's metadata only once all of it has arrived. The list's
 * version comes after these rows. Should a page of the curator lack it although
 * the list has one, the page takes nobody back, and the node asks the curator
 * for its complete list.
 */

import { ethers } from 'ethers';
import { assertSafeIri, contextGraphDataGraphUri, contextGraphMetaGraphUri, DKG_ONTOLOGY } from '@origintrail-official/dkg-core';
import { tryUpdateWithTouchedGraphs, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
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

/** `<address> <milliseconds>`: of one member, the later time is also the greater string. */
function timeRow(contextGraphId: string, predicate: string, member: string, atMs: number, graph = contextGraphMetaGraphUri(contextGraphId)): Quad {
  return { subject: contextGraphDataGraphUri(contextGraphId), predicate, object: `"${member} ${atMs}"`, graph };
}

function timeIn(object: string): { readonly member: string; readonly atMs: number } | undefined {
  const [, member, at] = /^(0x[0-9a-f]{40}) ([0-9]{13})$/u.exec(stripLiteral(object)) ?? [];
  return member === undefined || Number(at) > Date.now() + MAX_CLOCK_LEAD_MS ? undefined : { member, atMs: Number(at) };
}

const memberIn = (object: string): string => stripLiteral(object).toLowerCase();

interface FormerMembers {
  /** The lowercased addresses that have a removal. */
  readonly removed: ReadonlySet<string>;
  /** The latest time stated for each address. */
  readonly removedAt: ReadonlyMap<string, number>;
  readonly readmittedAt: ReadonlyMap<string, number>;
  readonly listVersion: bigint | undefined;
}

function formerMembersIn(rows: readonly Pick<Quad, 'predicate' | 'object'>[]): FormerMembers {
  const removed = new Set<string>();
  const times = { [REVOKED_AGENT_AT]: new Map<string, number>(), [READMITTED_AGENT_AT]: new Map<string, number>() };
  for (const { predicate, object } of rows) {
    if (predicate === DKG_ONTOLOGY.DKG_REVOKED_AGENT) removed.add(memberIn(object));
    if (predicate !== REVOKED_AGENT_AT && predicate !== READMITTED_AGENT_AT) continue;
    const time = timeIn(object);
    if (time !== undefined && time.atMs > (times[predicate].get(time.member) ?? 0)) times[predicate].set(time.member, time.atMs);
  }
  return {
    removed, removedAt: times[REVOKED_AGENT_AT], readmittedAt: times[READMITTED_AGENT_AT],
    listVersion: newestStatedGeneration(rows),
  };
}

/** What this node holds: the removals in the graph's root `_meta`, and the readmissions it knows itself. Of one member, if given. */
async function heldFormerMembers(store: TripleStore, contextGraphId: string, member?: string): Promise<FormerMembers> {
  const root = assertSafeIri(contextGraphDataGraphUri(contextGraphId));
  const result = await store.query(`SELECT ?predicate ?object WHERE {
    { GRAPH <${assertSafeIri(contextGraphMetaGraphUri(contextGraphId))}> { <${root}> ?predicate ?object }
      VALUES ?predicate { <${DKG_ONTOLOGY.DKG_REVOKED_AGENT}> <${REVOKED_AGENT_AT}> <${RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1}> } }
    UNION
    { GRAPH <${READMISSIONS_GRAPH}> { <${root}> ?predicate ?object } VALUES ?predicate { <${READMITTED_AGENT_AT}> } }
    ${member === undefined ? '' : `FILTER(STRSTARTS(LCASE(STR(?object)), "${member}"))`}
  }`, { source: 'agent.contextGraph.formerMembers' });
  return formerMembersIn(result.type !== 'bindings' ? []
    : result.bindings.map((row) => ({ predicate: strip(row['predicate'] ?? ''), object: row['object'] ?? '' })));
}

function removalRow(contextGraphId: string, agentAddress: string): Quad {
  return {
    subject: contextGraphDataGraphUri(contextGraphId), predicate: DKG_ONTOLOGY.DKG_REVOKED_AGENT,
    object: `"${agentAddress}"`, graph: contextGraphMetaGraphUri(contextGraphId),
  };
}

/** The rows with which the curator's node removes a member now. */
export async function removalRows(store: TripleStore, contextGraphId: string, agentAddress: string): Promise<Quad[]> {
  const member = ethers.getAddress(agentAddress).toLowerCase();
  const { readmittedAt } = await heldFormerMembers(store, contextGraphId, member);
  const atMs = Math.max(Date.now(), (readmittedAt.get(member) ?? 0) + 1);
  return [removalRow(contextGraphId, agentAddress), timeRow(contextGraphId, REVOKED_AGENT_AT, member, atMs)];
}

/** When an invitation the curator makes now takes the agent back. Undefined for an agent without a removal here. */
export async function readmissionTime(store: TripleStore, contextGraphId: string, agentAddress: string): Promise<number | undefined> {
  const member = ethers.getAddress(agentAddress).toLowerCase();
  const { removed, removedAt } = await heldFormerMembers(store, contextGraphId, member);
  return removed.has(member) ? Math.max(Date.now(), (removedAt.get(member) ?? 0) + 1) : undefined;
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

/** Compare what a peer's rows say about removed members with what this node knows. Nothing is stored here. */
export async function judgeFormerMembers(
  store: TripleStore, contextGraphId: string, rows: readonly Quad[], source: FormerMemberSource,
): Promise<FormerMembersJudgement> {
  const added: Quad[] = [];
  const readmitted = new Map<string, number>();
  const reported = new Map<string, number>();
  let askCurator = false;
  const [root, graph] = [contextGraphDataGraphUri(contextGraphId), contextGraphMetaGraphUri(contextGraphId)];
  const rootRows = rows.filter((row) => row.subject === root && row.graph === graph);
  if (!rootRows.some(({ predicate }) => FORMER_MEMBER_PREDICATES.has(predicate))) {
    return { outdated: new Set(), added, askCurator };
  }

  const stated = formerMembersIn(rootRows);
  const held = await heldFormerMembers(store, contextGraphId);
  const removedAt = (member: string): number => Math.max(held.removedAt.get(member) ?? 0, stated.removedAt.get(member) ?? 0);
  // Such a page of the curator ended too early, unless the list has no version.
  const lacksVersion = source === 'curator-page' && stated.listVersion === undefined;
  for (const [member, atMs] of source === 'other-node' ? [] : stated.readmittedAt) {
    const isKnown = atMs <= (held.readmittedAt.get(member) ?? 0);
    if (isKnown && (!held.removed.has(member) || removedAt(member) >= atMs)) continue;
    if (lacksVersion && held.listVersion !== undefined) askCurator = true;
    // A removal without a time on the same list is taken for the later of the two.
    else if (!stated.removed.has(member) || stated.removedAt.has(member)) readmitted.set(member, atMs);
  }
  const readmittedAt = (member: string): number => Math.max(held.readmittedAt.get(member) ?? 0, readmitted.get(member) ?? 0);
  const isNewerList = source !== 'other-node' && !lacksVersion
    && (stated.listVersion === undefined || held.listVersion === undefined || stated.listVersion > held.listVersion);

  const outranked = new Set<string>();
  for (const member of new Set([...stated.removed, ...stated.removedAt.keys()])) {
    const readmission = readmittedAt(member);
    if (removedAt(member) >= readmission) {
      // The removal itself may have been left out with an earlier page.
      if (readmission > 0 && !stated.removed.has(member)) added.push(removalRow(contextGraphId, ethers.getAddress(member)));
      if (source === 'other-node' || removedAt(member) > 0) reported.set(member, removedAt(member));
    } else if (isNewerList && !stated.removedAt.has(member)) {
      // Without a time it comes from an older version. The curator's newer list counts, and so it does with this one.
      added.push(timeRow(contextGraphId, REVOKED_AGENT_AT, member, readmission));
    } else {
      outranked.add(member);
      if (lacksVersion && !stated.removedAt.has(member)) askCurator = true;
    }
  }
  const isOutdated = ({ predicate, object }: Quad): boolean => {
    if (predicate === DKG_ONTOLOGY.DKG_REVOKED_AGENT) return outranked.has(memberIn(object));
    if (predicate === READMITTED_AGENT_AT) return source === 'other-node';
    if (predicate !== REVOKED_AGENT_AT) return false;
    const time = timeIn(object);
    return time === undefined || time.atMs < readmittedAt(time.member);
  };
  const pending = readmitted.size + reported.size > 0 ? { readmitted, reported } : undefined;
  return { outdated: new Set(rootRows.filter(isOutdated)), added, pending, askCurator };
}

/** Once the rows are stored: take back each member whose readmission this node now knows to be later than the removal. */
export async function settleFormerMembers(
  store: TripleStore, contextGraphId: string, { readmitted, reported }: PendingReadmissions,
): Promise<void> {
  const takenBack = new Map(readmitted);
  if (reported.size > 0) {
    // A readmission that this node learned of while the rows were being stored has not found them.
    const known = await heldFormerMembers(store, contextGraphId);
    for (const [member, removedAt] of reported) {
      const atMs = known.readmittedAt.get(member) ?? 0;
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
          FILTER(STR(?later) >= "${member} ${atMs}" && STR(?later) <= "${member} ${Date.now() + MAX_CLOCK_LEAD_MS}")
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
