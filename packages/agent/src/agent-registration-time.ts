// SPDX-License-Identifier: Apache-2.0

/**
 * The time of an agent's registration in this node's `agents` graph.
 *
 * A profile names the activity that registered its agent, under one IRI per
 * agent, and gives it a `prov:atTime`. A registration happened once, but nodes up
 * to 10.2.5 give it the time of every heartbeat, and a sync hands on all the
 * times its sender holds. So the graph keeps one per registration:
 *
 * - It is the earliest usable one of those held and those that come in. That does
 *   not depend on the order they arrive in, on replays, or on who sends them, so
 *   nodes that have seen the same times hold the same one. The latest would move
 *   with every heartbeat of an older node.
 * - Any peer can bring an earlier one, down to {@link AGENT_REGISTRATION_TIME_FLOOR},
 *   before which no node wrote a profile. So the time is one to show, not to rely
 *   on: how current an agent is comes from `dkg:lastSeen`.
 * - A usable time reads as a date and time with a time zone, exact to the
 *   millisecond as every node writes it, whatever the datatype of its literal. It
 *   is not before the floor, and not ahead of this node's clock by more than the
 *   allowance for a `dkg:lastSeen`. Any other is not stored, and one stored earlier
 *   goes once there is a usable one, unless it is a blank node.
 * - It is stored in one spelling, UTC with milliseconds, so that two spellings of
 *   an instant are not two times.
 */

import { DKG_ONTOLOGY, canonicalizeExactStoreDateTime, isSafeIri, sparqlIri } from '@origintrail-official/dkg-core';
import { rdfLiteralBody } from '@origintrail-official/dkg-rdf-utils';
import type { Quad, QueryOptions, TripleStore } from '@origintrail-official/dkg-storage';
import { AGENT_LAST_SEEN_CLOCK_SKEW_MS } from './agent-peer-discovery.js';
import { AGENT_REGISTRY_GRAPH, agentRegistrationUri } from './profile.js';

const AT_TIME = DKG_ONTOLOGY.PROV_AT_TIME;
const REGISTRATION_SUBJECT = /^did:dkg:agent:[^/#?]+\/\.well-known\/genid\/registration$/;
/** Before the first node software that writes these profiles. Nodes agree on a time only while they agree on this. */
export const AGENT_REGISTRATION_TIME_FLOOR = '2026-02-01T00:00:00.000Z';
/** Registrations one read of stored times asks for. */
const REGISTRATIONS_PER_READ = 128;

/** Whether a quad gives the time of an agent's registration in the `agents` graph. */
export function isAgentRegistrationTime(quad: Quad): boolean {
  return quad.graph === AGENT_REGISTRY_GRAPH && quad.predicate === AT_TIME
    && REGISTRATION_SUBJECT.test(quad.subject) && isSafeIri(quad.subject);
}

/** The earliest usable one of `times`, in the one spelling that is stored. */
function earliestUsableTime(times: Iterable<string | undefined>, nowMs: number): string | undefined {
  const latest = new Date(nowMs + AGENT_LAST_SEEN_CLOCK_SKEW_MS).toISOString();
  let earliest: string | undefined;
  for (const time of times) {
    // In this spelling the order of the strings is the order of the instants.
    const utc = time === undefined ? null : canonicalizeExactStoreDateTime(time);
    if (utc === null || utc < AGENT_REGISTRATION_TIME_FLOOR || utc > latest) continue;
    if (earliest === undefined || utc < earliest) earliest = utc;
  }
  return earliest;
}

export function earliestRegistrationQuad(
  subject: string, values: Iterable<string | undefined>, nowMs: number,
): Quad | undefined {
  const earliest = earliestUsableTime(values, nowMs);
  if (earliest === undefined) return undefined;
  return { subject, predicate: AT_TIME, object: `"${earliest}"`, graph: AGENT_REGISTRY_GRAPH };
}

const timeOf = (quad: Quad): string | undefined => rdfLiteralBody(quad.object, { plainQuoted: true });

async function readHeldTimes(store: TripleStore, registrations: readonly string[], options: QueryOptions): Promise<Map<string, Quad[]>> {
  const held = new Map<string, Quad[]>();
  for (let start = 0; start < registrations.length; start += REGISTRATIONS_PER_READ) {
    const values = registrations.slice(start, start + REGISTRATIONS_PER_READ).map(sparqlIri).join(' ');
    const result = await store.query(`
      SELECT ?s ?o WHERE {
        VALUES ?s { ${values} }
        GRAPH ${sparqlIri(AGENT_REGISTRY_GRAPH)} { ?s ${sparqlIri(AT_TIME)} ?o }
      }
    `, { ...options, source: 'agent.agentProfile.readRegistrationTimes' });
    if (result.type !== 'bindings') throw new Error('Agent registration time read returned no bindings');
    for (const { s: subject, o: object } of result.bindings) {
      if (subject === undefined || object === undefined) continue;
      const quad = { subject, predicate: AT_TIME, object, graph: AGENT_REGISTRY_GRAPH };
      const quads = held.get(subject);
      if (quads === undefined) held.set(subject, [quad]);
      else quads.push(quad);
    }
  }
  return held;
}

/**
 * The writes that leave one time for each registration that `updates` names, by
 * subject. Its caller lets no other removal of these times in before it has made
 * them. Only the insert of this node's own profile may come between, and a second
 * time it leaves goes with the next page or profile.
 */
export async function planAgentRegistrationTimes(
  store: TripleStore,
  updates: ReadonlyMap<string, readonly Quad[]>,
  nowMs: number,
  options: QueryOptions,
): Promise<{ readonly insert: readonly Quad[]; readonly remove: readonly Quad[] }> {
  const held = await readHeldTimes(store, [...updates.keys()], options);
  const insert: Quad[] = [];
  const remove: Quad[] = [];
  for (const [subject, update] of updates) {
    const plan = planRegistrationWrites(subject, held.get(subject) ?? [], update, nowMs);
    if (!plan) continue;
    if (plan.needsInsert) insert.push(plan.kept);
    for (const row of plan.remove) remove.push(row);
  }
  return { insert, remove };
}

/** Return the survivor even when it already exists and needs no insertion. */
export function planRegistrationWrites(
  subject: string, held: readonly Quad[], update: readonly Quad[], nowMs: number,
): { kept: Quad; needsInsert: boolean; remove: Quad[] } | undefined {
  const kept = earliestRegistrationQuad(subject, [...held, ...update].map(timeOf), nowMs);
  if (!kept) return undefined;
  // A SPARQL endpoint deletes a blank node as a pattern, which would take the kept time with it.
  const remove = held.filter(quad => quad.object !== kept.object && !quad.object.startsWith('_:'));
  return { kept, needsInsert: !held.some(quad => quad.object === kept.object), remove };
}

/**
 * The time this node's own profile gives the registration of `agent`: when the
 * node saved the agent, or an earlier one the store holds, from another node of
 * the same wallet. A new profile replaces what the store holds, and would drop
 * that one until the next sync brought it back. Now, when neither is usable.
 */
export async function ownAgentRegistrationTime(store: TripleStore, agent: string, savedAt: string | undefined): Promise<string> {
  const registration = agentRegistrationUri(agent);
  const held = await readHeldTimes(store, [registration], {})
    .then((times) => times.get(registration) ?? [])
    // The next profile or sync that can read the store settles it.
    .catch((): Quad[] => []);
  const nowMs = Date.now();
  return earliestUsableTime([savedAt, ...held.map(timeOf)], nowMs) ?? new Date(nowMs).toISOString();
}
