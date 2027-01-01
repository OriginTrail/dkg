// SPDX-License-Identifier: Apache-2.0
import { DKG_ONTOLOGY, escapeSparqlLiteral, sparqlIri } from '@origintrail-official/dkg-core';
import { parseRdfLiteralTerm } from '@origintrail-official/dkg-rdf-utils';
import type { Quad, QueryOptions, TripleStore } from '@origintrail-official/dkg-storage';
import { withoutAgentProfileUpdates } from './agent-profile-updates.js';
import { earliestRegistrationQuad, isAgentRegistrationTime, planRegistrationWrites } from './agent-registration-time.js';
import { AGENT_REGISTRY_GRAPH } from './profile.js';

const PAGE = 1024;
const predicate = DKG_ONTOLOGY.PROV_AT_TIME;

type Probe = { phase: 'probe'; subject: string; previous?: string; after?: string };
type Cursor = { phase: 'scan'; after?: string; anchor?: Quad } | Probe | { phase: 'finished' };

type Page =
  | { kind: 'complete'; groups: Map<string, Quad[]>; next: Cursor }
  | { kind: 'oversized'; subject: string; rows: Quad[] };

function classifyPage(bindings: readonly { s?: string; o?: string }[]): Page {
  const boundary = bindings[PAGE]?.s;
  const oversized = boundary !== undefined && boundary === bindings[0]?.s;
  const groups = new Map<string, Quad[]>();
  let last: string | undefined;
  for (const { s: subject, o: object } of bindings) {
    if (!subject || !object) throw new Error('Incomplete registration time binding');
    if (!oversized && subject === boundary) break;
    last = subject;
    const quad = { graph: AGENT_REGISTRY_GRAPH, subject, predicate, object };
    if (!isAgentRegistrationTime(quad)) continue;
    const rows = groups.get(subject) ?? [];
    rows.push(quad);
    groups.set(subject, rows);
  }
  if (oversized && groups.size) return { kind: 'oversized', subject: boundary, rows: groups.get(boundary)! };
  const next: Cursor = boundary === undefined ? { phase: 'finished' } : { phase: 'scan', after: last };
  return { kind: 'complete', groups, next };
}

/**
 * Retire old heartbeat times even for agents that never sync again. One
 * bounded page per maintenance tick. The cursor is only an optimization.
 * A restart scans again and an interrupted write is safe to repeat.
 */
export class RegistrationTimeCleanup {
  private cursor: Cursor = { phase: 'scan' };

  // An entire page may contain unusable times. Seek distinct lexical
  // values until a usable one can anchor the normal reduction. Sorting
  // lexical values also groups literals that differ only in datatype.
  private async findSurvivor(store: TripleStore, options: QueryOptions, now: number, cursor: Probe): Promise<number> {
    const { subject, after } = cursor;
    const seek = after === undefined ? '' : `FILTER(STR(?v) > "${escapeSparqlLiteral(after)}")`;
    const result = await store.query(`
      SELECT DISTINCT (STR(?v) AS ?o) WHERE {
        GRAPH ${sparqlIri(AGENT_REGISTRY_GRAPH)} { ${sparqlIri(subject)} ${sparqlIri(predicate)} ?v }
        FILTER(isLiteral(?v))
        ${seek}
      } ORDER BY STR(?v) LIMIT ${PAGE}
    `, options);
    if (result.type !== 'bindings') throw new Error('Expected timestamp bindings');
    const values = result.bindings.map(({ o }) => {
      const value = o && parseRdfLiteralTerm(o)?.value;
      if (value == null || !o) throw new Error('Missing timestamp');
      return value;
    });
    const anchor = earliestRegistrationQuad(subject, values, now);
    if (anchor) {
      // Start at this subject again, including its malformed values.
      this.cursor = { phase: 'scan', after: cursor.previous, anchor };
    } else if (values.length < PAGE) {
      this.cursor = { phase: 'scan', after: subject };
    } else {
      const last = values.at(-1)!;
      if (last === after) throw new Error('No timestamp progress');
      this.cursor = { ...cursor, after: last };
    }
    return 0;
  }

  async step(store: TripleStore, now = Date.now()): Promise<number> {
    if (this.cursor.phase === 'finished') return 0;
    return withoutAgentProfileUpdates(store, async () => {
      const cursor = this.cursor;
      if (cursor.phase === 'finished') return 0;
      const options: QueryOptions = { priority: 'background', source: 'agent.agentProfile.cleanupRegistrationTimes' };
      if (cursor.phase === 'probe') return this.findSurvivor(store, options, now, cursor);
      // Sort by subject only. Never cross a split group until it fits, or
      // until a page of that subject alone has been reduced.
      const seek = cursor.after === undefined ? '' : `FILTER(STR(?s) > "${escapeSparqlLiteral(cursor.after)}")`;
      const answer = await store.query(`
        SELECT ?s ?o WHERE {
          GRAPH ${sparqlIri(AGENT_REGISTRY_GRAPH)} { ?s ${sparqlIri(predicate)} ?o }
          FILTER(isIRI(?s) && STRSTARTS(STR(?s), "did:dkg:agent:") &&
            STRENDS(STR(?s), "/.well-known/genid/registration") && !isBlank(?o))
          ${seek}
        } ORDER BY STR(?s) LIMIT ${PAGE + 1}
      `, options);
      if (answer.type !== 'bindings') throw new Error('Expected registration time bindings');
      const page = classifyPage(answer.bindings);
      const insert: Quad[] = [];
      const remove: Quad[] = [];
      let next: Cursor;
      if (page.kind === 'oversized') {
        const { subject, rows } = page;
        const previous = cursor.anchor?.subject === subject ? [cursor.anchor] : [];
        const plan = planRegistrationWrites(subject, rows, previous, now);
        if (!plan) {
          this.cursor = { phase: 'probe', subject, previous: cursor.after };
          return 0;
        }
        if (plan.needsInsert) insert.push(plan.kept);
        remove.push(...plan.remove);
        next = { phase: 'scan', after: cursor.after, anchor: plan.kept };
      } else {
        for (const [subject, rows] of page.groups) {
          const plan = planRegistrationWrites(subject, rows, [], now);
          if (!plan) continue;
          if (plan.needsInsert) insert.push(plan.kept);
          remove.push(...plan.remove);
        }
        next = page.next;
      }
      // Insert the canonical survivor first. Exact deletes can then be
      // retried after any partial failure without losing the earliest value.
      if (insert.length) await store.insert(insert, options);
      if (remove.length) await store.delete(remove, options);
      this.cursor = next;
      return remove.length;
    });
  }
}
