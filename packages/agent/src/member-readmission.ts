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
 * Earlier versions pass the two rows with a time on as they are.
 */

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

/** What this node holds: the removals in the graph's root `_meta`, and the readmissions it knows itself. */
async function heldFormerMembers(store: TripleStore, contextGraphId: string): Promise<FormerMembers> {
  const root = assertSafeIri(contextGraphDataGraphUri(contextGraphId));
  const result = await store.query(`SELECT ?predicate ?object WHERE {
    { GRAPH <${assertSafeIri(contextGraphMetaGraphUri(contextGraphId))}> { <${root}> ?predicate ?object }
      VALUES ?predicate { <${DKG_ONTOLOGY.DKG_REVOKED_AGENT}> <${REVOKED_AGENT_AT}> <${RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1}> } }
    UNION
    { GRAPH <${READMISSIONS_GRAPH}> { <${root}> ?predicate ?object } VALUES ?predicate { <${READMITTED_AGENT_AT}> } }
  }`, { source: 'agent.contextGraph.formerMembers' });
  return formerMembersIn(result.type !== 'bindings' ? []
    : result.bindings.map((row) => ({ predicate: strip(row['predicate'] ?? ''), object: row['object'] ?? '' })));
}

/** The rows with which the curator's node removes a member now. */
export async function removalRows(store: TripleStore, contextGraphId: string, agentAddress: string): Promise<Quad[]> {
  const member = agentAddress.toLowerCase();
  const { readmittedAt } = await heldFormerMembers(store, contextGraphId);
  const atMs = Math.max(Date.now(), (readmittedAt.get(member) ?? 0) + 1);
  return [
    { ...timeRow(contextGraphId, DKG_ONTOLOGY.DKG_REVOKED_AGENT, member, atMs), object: `"${agentAddress}"` },
    timeRow(contextGraphId, REVOKED_AGENT_AT, member, atMs),
  ];
}

/** When an invitation the curator makes now takes the agent back. Undefined for an agent without a removal here. */
export async function readmissionTime(store: TripleStore, contextGraphId: string, agentAddress: string): Promise<number | undefined> {
  const member = agentAddress.toLowerCase();
  const { removed, removedAt } = await heldFormerMembers(store, contextGraphId);
  return removed.has(member) ? Math.max(Date.now(), (removedAt.get(member) ?? 0) + 1) : undefined;
}

/** The row with which the curator's node tells the other nodes. */
export function readmissionRow(contextGraphId: string, agentAddress: string, atMs: number): Quad {
  return timeRow(contextGraphId, READMITTED_AGENT_AT, agentAddress.toLowerCase(), atMs);
}

/**
 * Compare what a page or list from a peer says about removed members with what this node knows. The `outdated`
 * rows are left out, the `added` ones stored with the rest, and `readmitted` is for {@link applyReadmissions}.
 */
export async function judgeFormerMembers(store: TripleStore, contextGraphId: string, rows: readonly Quad[], fromCurator: boolean): Promise<{
  readonly outdated: ReadonlySet<Quad>; readonly added: readonly Quad[]; readonly readmitted: ReadonlyMap<string, number>;
}> {
  const outdated = new Set<Quad>();
  const added: Quad[] = [];
  const readmitted = new Map<string, number>();
  const [root, graph] = [contextGraphDataGraphUri(contextGraphId), contextGraphMetaGraphUri(contextGraphId)];
  const rootRows = rows.filter((row) => row.subject === root && row.graph === graph);
  if (!rootRows.some(({ predicate }) => FORMER_MEMBER_PREDICATES.has(predicate))) return { outdated, added, readmitted };

  const stated = formerMembersIn(rootRows);
  const held = await heldFormerMembers(store, contextGraphId);
  const readmittedAt = (member: string): number => held.readmittedAt.get(member) ?? 0;
  const isNewerList = fromCurator
    && (stated.listVersion === undefined || held.listVersion === undefined || stated.listVersion > held.listVersion);
  for (const row of rootRows) {
    if (row.predicate === DKG_ONTOLOGY.DKG_REVOKED_AGENT) {
      const member = memberIn(row.object);
      const removedAt = stated.removedAt.get(member);
      if (readmittedAt(member) === 0) continue;
      if (removedAt === undefined ? !isNewerList : removedAt < readmittedAt(member)) outdated.add(row);
      // Without a time it comes from an older version. The curator's newer list counts, and so it does with this one.
      else if (removedAt === undefined) added.push(timeRow(contextGraphId, REVOKED_AGENT_AT, member, readmittedAt(member)));
    } else if (row.predicate === REVOKED_AGENT_AT) {
      const time = timeIn(row.object);
      if (time === undefined || time.atMs < readmittedAt(time.member)) outdated.add(row);
    } else if (row.predicate === READMITTED_AGENT_AT && !fromCurator) {
      outdated.add(row);
    }
  }
  for (const [member, atMs] of fromCurator ? stated.readmittedAt : []) {
    if (stated.removed.has(member)) continue; // The same list removes the member again.
    if (held.removed.has(member) || atMs > readmittedAt(member)) readmitted.set(member, atMs);
  }
  return { outdated, added, readmitted };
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
